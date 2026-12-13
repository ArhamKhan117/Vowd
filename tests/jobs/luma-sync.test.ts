// The luma_sync worker job against the fake Luma server: which links are due, idempotent
// snapshots, crash safety (expired leases, failed pages keep the old snapshot), 429 blocks that
// pause every event on the key, a key revoked mid-sync, backoff, webhooks and the 90-day purge.
import { describe, expect, it } from "vitest";
import { LUMA_SYNC_BATCH, runLumaSync } from "@/lib/server/jobs/luma-sync";
import { runPurge } from "@/lib/server/jobs/purge";
import { workerJobs } from "@/lib/server/jobs";
import {
  LUMA_AUTO_SYNC_AFTER_END_MS,
  LUMA_LEASE_MS,
  LUMA_SYNC_EVERY_MS,
  connectLuma,
  getLink,
  getLumaConnection,
  linkLumaEvent,
  lumaLiveMatch,
  requestLumaSync,
  syncLumaLink,
} from "@/lib/server/services/luma-sync";
import { seedEvent } from "../helpers/ctx";
import { lumaEnv, lumaRows, type LumaEnv } from "../helpers/luma-env";

const MIN = 60_000;

async function linked(o: Parameters<typeof lumaEnv>[0] = {}, guests = 3): Promise<LumaEnv> {
  const env = lumaEnv(o);
  for (let i = 0; i < guests; i++) env.fake.addGuest(env.lumaEv.id, { email: `guest${i}@example.org`, name: `Guest ${i}` });
  await connectLuma(env.ctx, env.host, env.key, env.opts);
  await linkLumaEvent(env.ctx, env.host, env.ev, env.lumaEv.id, env.opts);
  return env;
}

describe("luma_sync job", () => {
  it("is registered with the worker and does not wait for hold reconciliation", () => {
    const spec = workerJobs({ treasury: null }).find((j) => j.name === "luma_sync");
    expect(spec).toMatchObject({ gated: false });
    expect(spec!.intervalMs).toBeLessThanOrEqual(30_000);
  });

  it("refreshes every 5 minutes while the event is upcoming or live, then stops", async () => {
    const env = await linked();
    expect(lumaRows(env, env.ev.id)).toHaveLength(3);
    let r = await runLumaSync(env.ctx, env.opts);
    expect(r.examined).toBe(0); // just synced by the link

    env.fake.addGuest(env.lumaEv.id, { email: "late@example.org", name: "Late" });
    env.clock.advance(LUMA_SYNC_EVERY_MS);
    r = await runLumaSync(env.ctx, env.opts);
    expect(r).toMatchObject({ examined: 1, changed: 1, errors: 0 });
    expect(lumaRows(env, env.ev.id)).toHaveLength(4);

    // Long after the event: no more automatic reads.
    env.clock.t = env.ev.ends_at + LUMA_AUTO_SYNC_AFTER_END_MS + MIN;
    const calls = env.fake.log.length;
    r = await runLumaSync(env.ctx, env.opts);
    expect(r.examined).toBe(0);
    expect(env.fake.log.length).toBe(calls);

    // Drafts and cancelled events are not synced either.
    const draft = seedEvent(env, env.host, { status: "draft" });
    env.ctx.db
      .prepare("INSERT INTO luma_event_links (event_id, host_id, luma_event_id, luma_event_name, created_at, updated_at) VALUES (?, ?, ?, 'x', 0, 0)")
      .run(draft.id, env.host.id, env.lumaEv.id);
    expect((await runLumaSync(env.ctx, env.opts)).examined).toBe(0);
  });

  it("is idempotent: the same Luma list gives the same snapshot, never duplicates", async () => {
    const env = await linked();
    const first = lumaRows(env, env.ev.id);
    for (let i = 0; i < 3; i++) {
      env.clock.advance(LUMA_SYNC_EVERY_MS);
      await runLumaSync(env.ctx, env.opts);
    }
    expect(lumaRows(env, env.ev.id)).toEqual(first);
    // A guest who cancels on Luma (declined) leaves the snapshot.
    env.fake.guests.get(env.lumaEv.id)![0]!.status = "declined";
    env.clock.advance(LUMA_SYNC_EVERY_MS);
    await runLumaSync(env.ctx, env.opts);
    expect(lumaRows(env, env.ev.id).map((g) => g.email)).toEqual(["guest1@example.org", "guest2@example.org"]);
  });

  it("is crash-safe: a lease left by a crashed sync blocks a second sync until it expires", async () => {
    const env = await linked();
    env.clock.advance(LUMA_SYNC_EVERY_MS);
    // A sync that took the lease and died (process killed) before writing anything.
    env.ctx.db.prepare("UPDATE luma_event_links SET lease_until = ? WHERE event_id = ?").run(env.clock.now() + LUMA_LEASE_MS, env.ev.id);
    expect(await syncLumaLink(env.ctx, env.ev.id, env.opts)).toEqual({ result: "busy" });
    expect((await runLumaSync(env.ctx, env.opts)).examined).toBe(0);
    env.clock.advance(LUMA_LEASE_MS);
    expect(await runLumaSync(env.ctx, env.opts)).toMatchObject({ examined: 1, changed: 1 });
    expect(getLink(env.ctx, env.ev.id)!.lease_until).toBe(0);
  });

  it("keeps the previous snapshot whole when a page fails mid-sync, then backs off", async () => {
    const env = await linked({ maxPageSize: 2 }, 5);
    const before = lumaRows(env, env.ev.id);
    env.fake.addGuest(env.lumaEv.id, { email: "new@example.org" });
    env.clock.advance(LUMA_SYNC_EVERY_MS);
    // Page 1 succeeds, page 2 is a 503.
    let n = 0;
    env.fake.afterRequest((count) => {
      n = count;
    });
    const start = env.fake.log.length;
    const realHandle = env.fake.handle.bind(env.fake);
    env.fake.handle = async (req: Request) => {
      if (new URL(req.url).searchParams.has("pagination_cursor") && n - start >= 2) return new Response("{}", { status: 503 });
      return realHandle(req);
    };
    const r = await runLumaSync(env.ctx, env.opts);
    expect(r).toMatchObject({ examined: 1, changed: 0, errors: 1 });
    expect(lumaRows(env, env.ev.id)).toEqual(before);
    let link = getLink(env.ctx, env.ev.id)!;
    expect(link).toMatchObject({ sync_state: "error", failures: 1, lease_until: 0, next_sync_at: env.clock.now() + MIN });

    // Still failing: 2 min, then 4 min.
    env.clock.advance(MIN);
    await runLumaSync(env.ctx, env.opts);
    link = getLink(env.ctx, env.ev.id)!;
    expect(link).toMatchObject({ failures: 2, next_sync_at: env.clock.now() + 2 * MIN });

    env.fake.handle = realHandle;
    env.clock.advance(2 * MIN);
    expect(await runLumaSync(env.ctx, env.opts)).toMatchObject({ changed: 1 });
    expect(getLink(env.ctx, env.ev.id)).toMatchObject({ sync_state: "ok", failures: 0, last_error: null });
    expect(lumaRows(env, env.ev.id)).toHaveLength(6);
  });

  it("on 429 waits for Retry-After and pauses every event on that key", async () => {
    const env = await linked();
    const ev2 = seedEvent(env, env.host, { title: "Second" });
    const luma2 = env.fake.addEvent(env.cal.id, "Second on Luma", ev2.starts_at, ev2.ends_at);
    await linkLumaEvent(env.ctx, env.host, ev2, luma2.id, env.opts);
    env.clock.advance(LUMA_SYNC_EVERY_MS);
    env.fake.inject("/v1/events/get", 429, { headers: { "retry-after": "60" } });
    const calls = env.fake.log.length;
    const r = await runLumaSync(env.ctx, env.opts);
    expect(r.examined).toBe(2);
    expect(r.errors).toBe(1);
    // One request (the 429); the second event never called Luma.
    expect(env.fake.log.length - calls).toBe(1);
    expect(getLumaConnection(env.ctx, env.host.id)!.blocked_until).toBe(env.clock.now() + 60_000);
    expect((await runLumaSync(env.ctx, env.opts)).examined).toBe(0);
    env.clock.advance(60_000);
    expect(await runLumaSync(env.ctx, env.opts)).toMatchObject({ examined: 2, changed: 2 });
  });

  it("pauses before Luma's per-minute budget runs out", async () => {
    // A 25-a-minute budget. Connect and link used 4 calls (key, event at link time, event and one
    // guest page for the first sync): 21 left, above the reserve of 20.
    const env = await linked({ rateLimitPerMinute: 25 });
    const again = async () => {
      env.ctx.db.prepare("UPDATE luma_event_links SET next_sync_at = 0").run();
      return runLumaSync(env.ctx, env.opts);
    };
    expect(getLumaConnection(env.ctx, env.host.id)!.blocked_until).toBe(0);
    expect(await again()).toMatchObject({ changed: 1 }); // 19 left: pause until Luma's reset
    const blocked = getLumaConnection(env.ctx, env.host.id)!.blocked_until;
    expect(blocked).toBeGreaterThan(env.clock.now());
    expect(blocked).toBeLessThanOrEqual(env.clock.now() + 60_000);
    expect((await again()).examined).toBe(0);
    expect(env.fake.log.every((l) => l.status !== 429)).toBe(true);
  });

  it("stops at once when the key is revoked mid-sync, keeping the last snapshot", async () => {
    const env = await linked({ maxPageSize: 2 }, 5);
    const ev2 = seedEvent(env, env.host, { title: "Second" });
    const luma2 = env.fake.addEvent(env.cal.id, "Second on Luma", ev2.starts_at, ev2.ends_at);
    await linkLumaEvent(env.ctx, env.host, ev2, luma2.id, env.opts);
    const before = lumaRows(env, env.ev.id);
    env.clock.advance(LUMA_SYNC_EVERY_MS);
    const start = env.fake.log.length;
    env.fake.afterRequest((count) => {
      if (count - start === 2) env.fake.revokeKey(env.key); // after the event read and page 1
    });
    const r = await runLumaSync(env.ctx, env.opts);
    expect(r.errors).toBe(1);
    expect(env.fake.log.length - start).toBe(3); // the 401 page; the second event never called
    expect(getLumaConnection(env.ctx, env.host.id)).toMatchObject({ status: "refused" });
    expect(getLink(env.ctx, env.ev.id)).toMatchObject({ sync_state: "error", lease_until: 0 });
    expect(lumaRows(env, env.ev.id)).toEqual(before);
    env.clock.advance(LUMA_SYNC_EVERY_MS);
    expect((await runLumaSync(env.ctx, env.opts)).examined).toBe(0);

    // Reconnecting with a new key resumes every linked event at once.
    const fresh = env.fake.addKey(env.cal.id);
    await connectLuma(env.ctx, env.host, fresh, env.opts);
    expect(await runLumaSync(env.ctx, env.opts)).toMatchObject({ examined: 2, changed: 2 });
  });

  it("discards a sync whose link changed while it ran", async () => {
    const env = await linked();
    env.clock.advance(LUMA_SYNC_EVERY_MS);
    const other = env.fake.addEvent(env.cal.id, "Other", env.ev.starts_at, env.ev.ends_at);
    env.fake.addGuest(other.id, { email: "other@example.org" });
    let relinked = false;
    env.fake.afterRequest(() => {
      if (relinked) return;
      relinked = true;
      // The host re-links while the job is reading the old event.
      env.ctx.db.prepare("UPDATE luma_event_links SET luma_event_id = ?, lease_until = 0 WHERE event_id = ?").run(other.id, env.ev.id);
      env.ctx.db.prepare("DELETE FROM luma_guests WHERE event_id = ?").run(env.ev.id);
    });
    const out = await syncLumaLink(env.ctx, env.ev.id, env.opts);
    expect(out.result).toBe("stale");
    expect(lumaRows(env, env.ev.id)).toEqual([]);
  });

  it("keeps a webhook that arrives while a sync is running", async () => {
    const env = await linked();
    env.clock.advance(LUMA_SYNC_EVERY_MS);
    let fired = false;
    env.fake.afterRequest(() => {
      if (fired) return;
      fired = true;
      // Luma reports a change after the job already read the old state of that page.
      requestLumaSync(env.ctx, env.host.id, env.lumaEv.id);
    });
    expect(await runLumaSync(env.ctx, env.opts)).toMatchObject({ changed: 1 });
    expect(getLink(env.ctx, env.ev.id)!.next_sync_at).toBe(0);
    env.fake.afterRequest(() => undefined);
    expect(await runLumaSync(env.ctx, env.opts)).toMatchObject({ examined: 1, changed: 1 });
    expect(getLink(env.ctx, env.ev.id)!.next_sync_at).toBe(env.clock.now() + LUMA_SYNC_EVERY_MS);
  });

  it("syncs a webhook-queued event on the next pass and caps each pass", async () => {
    const env = await linked();
    env.clock.advance(MIN);
    expect((await runLumaSync(env.ctx, env.opts)).examined).toBe(0);
    expect(requestLumaSync(env.ctx, env.host.id, env.lumaEv.id)).toBe(1);
    expect(requestLumaSync(env.ctx, env.host.id, "evt-not-linked")).toBe(0);
    expect(await runLumaSync(env.ctx, env.opts)).toMatchObject({ examined: 1, changed: 1 });

    for (let i = 0; i < LUMA_SYNC_BATCH + 2; i++) {
      const ev = seedEvent(env, env.host);
      env.ctx.db
        .prepare("INSERT INTO luma_event_links (event_id, host_id, luma_event_id, luma_event_name, created_at, updated_at) VALUES (?, ?, ?, 'x', 0, 0)")
        .run(ev.id, env.host.id, env.lumaEv.id);
    }
    expect((await runLumaSync(env.ctx, env.opts)).examined).toBe(LUMA_SYNC_BATCH);
  });

  it("deletes Luma guest data 90 days after the event, with the purge job", async () => {
    const env = await linked();
    expect(lumaLiveMatch(env.ctx, env.ev).lumaGuests).toBe(3);
    env.clock.t = env.ev.ends_at + 89 * 24 * 60 * MIN;
    await runPurge(env.ctx);
    expect(lumaRows(env, env.ev.id)).toHaveLength(3);
    env.clock.t = env.ev.ends_at + 91 * 24 * 60 * MIN;
    const r = await runPurge(env.ctx);
    expect(r.notes.join(" ")).toContain("Luma rows");
    expect(lumaRows(env, env.ev.id)).toHaveLength(0);
    expect(getLink(env.ctx, env.ev.id)).toBeNull();
  });
});
