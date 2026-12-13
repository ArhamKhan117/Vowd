import { describe, expect, it } from "vitest";
import { workerJobs } from "@/lib/server/jobs";
import { PURGE_INTERVAL_MS, runPurge } from "@/lib/server/jobs/purge";
import { rateLimit } from "@/lib/server/http";
import { HOUR, makeTestEnv, seedEvent, seedHost, seedRsvp } from "../helpers/ctx";

const DAY = 24 * HOUR;

function count(env: ReturnType<typeof makeTestEnv>, table: string): number {
  return (env.ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
}

describe("purge job", () => {
  it("runs every 10 minutes without waiting for reconciliation", () => {
    const job = workerJobs({ treasury: null }).find((j) => j.name === "purge");
    expect(job).toMatchObject({ intervalMs: PURGE_INTERVAL_MS, gated: false });
    expect(PURGE_INTERVAL_MS).toBe(10 * 60_000);
  });

  it("drops finished rate-limit windows, old spent nonces and funnel rows past 90 days", async () => {
    const env = makeTestEnv();
    const rsvp = seedRsvp(env, seedEvent(env, seedHost(env)));
    const t0 = env.clock.now();

    rateLimit(env.ctx, "old:window", 5, HOUR);
    env.ctx.db.prepare("INSERT INTO code_nonces (nonce, rsvp_id, purpose, expires_at, used_at) VALUES ('n-used', ?, 'online_code', ?, ?)").run(rsvp.id, t0 + 5 * 60_000, t0);
    env.ctx.db.prepare("INSERT INTO code_nonces (nonce, rsvp_id, purpose, expires_at) VALUES ('n-expired', ?, 'online_code', ?)").run(rsvp.id, t0 + 5 * 60_000);
    env.ctx.db.prepare("INSERT INTO funnel_events (event_id, session, kind, at) VALUES (NULL, 's_old', 'page_view', ?)").run(t0);

    env.clock.advance(91 * DAY);
    const now = env.clock.now();
    rateLimit(env.ctx, "live:window", 5, HOUR);
    env.ctx.db.prepare("INSERT INTO code_nonces (nonce, rsvp_id, purpose, expires_at) VALUES ('n-live', ?, 'online_code', ?)").run(rsvp.id, now + 5 * 60_000);
    env.ctx.db.prepare("INSERT INTO funnel_events (event_id, session, kind, at) VALUES (NULL, 's_new', 'page_view', ?)").run(now - DAY);

    const report = await runPurge(env.ctx);
    // Four housekeeping rows, plus this guest's personal data: their event ended over 90 days ago.
    expect(report.changed).toBe(5);
    expect(env.ctx.db.prepare("SELECT bucket FROM rate_limits").all()).toEqual([{ bucket: "live:window" }]);
    expect(env.ctx.db.prepare("SELECT nonce FROM code_nonces").all()).toEqual([{ nonce: "n-live" }]);
    expect(env.ctx.db.prepare("SELECT session FROM funnel_events").all()).toEqual([{ session: "s_new" }]);
  });

  it("keeps a rate-limit window until an hour after even the longest window could end", async () => {
    const env = makeTestEnv();
    rateLimit(env.ctx, "login:ip:x", 10, HOUR);
    env.clock.advance(2 * HOUR - 1);
    await runPurge(env.ctx);
    expect(count(env, "rate_limits")).toBe(1);
    env.clock.advance(2);
    await runPurge(env.ctx);
    expect(count(env, "rate_limits")).toBe(0);
  });

  it("keeps spent nonces for a day", async () => {
    const env = makeTestEnv();
    const rsvp = seedRsvp(env, seedEvent(env, seedHost(env)));
    const t0 = env.clock.now();
    env.ctx.db.prepare("INSERT INTO code_nonces (nonce, rsvp_id, purpose, expires_at, used_at) VALUES ('n', ?, 'online_code', ?, ?)").run(rsvp.id, t0 + 60_000, t0);
    env.clock.advance(DAY);
    await runPurge(env.ctx);
    expect(count(env, "code_nonces")).toBe(1);
    env.clock.advance(60_001);
    await runPurge(env.ctx);
    expect(count(env, "code_nonces")).toBe(0);
  });
});

describe("personal data retention", () => {
  it("deletes a guest's name and email 90 days after their last event, keeping recent guests", async () => {
    const { makeTestEnv, seedEvent, seedHost, seedRsvp } = await import("../helpers/ctx");
    const { runPurge, PERSONAL_DATA_KEEP_MS } = await import("@/lib/server/jobs/purge");
    const env = makeTestEnv();
    const host = seedHost(env);
    const old = seedEvent(env, host, { starts_at: env.clock.now() - PERSONAL_DATA_KEEP_MS - 3 * 3_600_000, ends_at: env.clock.now() - PERSONAL_DATA_KEEP_MS - 2 * 3_600_000 });
    const recent = seedEvent(env, host);
    const a = seedRsvp(env, old);
    const b = seedRsvp(env, recent);
    await runPurge(env.ctx);
    const guest = (id: string) => env.ctx.db.prepare("SELECT name, email FROM guests WHERE id = ?").get(id) as { name: string; email: string };
    expect(guest(a.guest_id)).toEqual({ name: "Deleted guest", email: `deleted-${a.guest_id}@invalid` });
    expect(guest(b.guest_id).name).not.toBe("Deleted guest");
    // Tickets stay, anonymously.
    expect(env.ctx.db.prepare("SELECT ticket_id FROM rsvps WHERE id = ?").get(a.id)).toBeTruthy();
  });
});
