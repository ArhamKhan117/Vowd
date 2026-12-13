import { describe, expect, it } from "vitest";
import { codeCheckinMessage } from "@/lib/shared/signing";
import type { EventRow } from "@/lib/server/db/rows";
import { requireRsvp } from "@/lib/server/http";
import { SELF_CODE_FAILURES, currentOnlineCode, issueCodeNonce, judgeVenueCode, submitCode, venueCode } from "@/lib/server/services/codes";
import { listReceipts, verifyLog, type LogEntryBody } from "@/lib/server/services/receipts";
import { buildTicket } from "@/lib/server/services/tickets";
import { HOUR, makeTestEnv, seedEvent, seedHost, type TestEnv } from "../../helpers/ctx";
import { apiRequest, httpError, lockAndHold, makeGuestKeys, rsvpAs, type GuestKeys, type TestGuest } from "./helpers";

type Purpose = "online_code" | "self_code" | "stayed";
const MIN = 60_000;

function liveOnlineEvent(env: TestEnv, over: Partial<EventRow> = {}): EventRow {
  const now = env.clock.now();
  return seedEvent(env, seedHost(env), {
    kind: "online",
    capacity: 20,
    starts_at: now + 10 * MIN,
    ends_at: now + 55 * MIN,
    release_cutoff_at: now - HOUR,
    ...over,
  });
}

async function nonceFor(env: TestEnv, g: TestGuest, purpose: Purpose) {
  const req = apiRequest(`/api/rsvps/${g.rsvpId}/code-nonce`, { body: { purpose }, secret: g.rsvpSecret });
  return issueCodeNonce(env.ctx, req, requireRsvp(env.ctx, req, g.rsvpId));
}

async function enter(
  env: TestEnv,
  g: TestGuest,
  purpose: Purpose,
  code: string,
  opts: { nonce?: string; signWith?: GuestKeys; route?: "code" | "self-checkin" } = {},
) {
  const nonce = opts.nonce ?? (await nonceFor(env, g, purpose)).nonce;
  const signature = await (opts.signWith ?? g.keys).sign(codeCheckinMessage({ ticketId: g.ticketId, code, nonce, purpose }));
  const route = opts.route ?? (purpose === "self_code" ? "self-checkin" : "code");
  const req = apiRequest(`/api/rsvps/${g.rsvpId}/${route}`, { body: { code, nonce, signature, purpose }, secret: g.rsvpSecret });
  return submitCode(env.ctx, req, requireRsvp(env.ctx, req, g.rsvpId), route);
}

function otherCode(...avoid: string[]): string {
  for (let i = 0; ; i++) {
    const c = String(123456 + i).padStart(6, "0");
    if (!avoid.includes(c)) return c;
  }
}

describe("online rotating code", () => {
  it("is 6 digits per 60-second window, stable within a window, from a sealed per-event secret", () => {
    const env = makeTestEnv();
    const ev = liveOnlineEvent(env);
    const a = currentOnlineCode(env.ctx, ev);
    expect(a.code).toMatch(/^\d{6}$/);
    expect(a.rotatesAt - a.windowStartedAt).toBe(60_000);
    expect(currentOnlineCode(env.ctx, ev).code).toBe(a.code);
    const sealed = env.ctx.db.prepare("SELECT code_secret_enc FROM events WHERE id = ?").get(ev.id) as { code_secret_enc: string };
    expect(sealed.code_secret_enc.startsWith("v1.")).toBe(true);
    const codes = new Set<string>();
    for (let i = 0; i < 5; i++) {
      codes.add(currentOnlineCode(env.ctx, ev).code);
      env.clock.advance(60_000);
    }
    expect(codes.size).toBeGreaterThan(1);
    const other = liveOnlineEvent(env);
    expect(currentOnlineCode(env.ctx, other).code === currentOnlineCode(env.ctx, ev).code).toBe(false);
  });

  it("the current code checks the guest in and releases the hold with the guest's signature on the log", async () => {
    const env = makeTestEnv();
    const ev = liveOnlineEvent(env);
    const g = await rsvpAs(env.ctx, ev);
    const { plan, payer } = await lockAndHold(env, ev, g);
    const t = await enter(env, g, "online_code", currentOnlineCode(env.ctx, ev).code);
    expect(t.status).toBe("checked_in");
    expect(t.checkin?.method).toBe("online_code");
    expect(t.hold?.state).toBe("cancelled");
    expect(t.hold?.cancelReason).toBe("check_in");
    expect(env.sim.payerPayment(payer, plan.paymentHash)?.status).toBe("Failed");
    const log = listReceipts(env.ctx, ev.id);
    expect(log).toHaveLength(1);
    const body = JSON.parse(log[0]?.body ?? "{}") as LogEntryBody;
    expect(body).toMatchObject({ method: "online_code", outcome: "released", payment_hash: plan.paymentHash, guest_pubkey: g.keys.spki });
    expect(body.signed_message).toContain(`vowd-checkin:v1:online_code:${g.ticketId}:`);
    expect(verifyLog(env.ctx.log.publicKeyB64u, log).ok).toBe(true);
  });

  it("accepts the previous window's code and refuses one two windows old", async () => {
    const env = makeTestEnv();
    const ev = liveOnlineEvent(env);
    const [b, c] = [await rsvpAs(env.ctx, ev), await rsvpAs(env.ctx, ev)];
    const code = currentOnlineCode(env.ctx, ev).code;
    env.clock.advance(60_000);
    expect((await enter(env, b, "online_code", code)).status).toBe("checked_in");
    env.clock.advance(60_000);
    const old = await httpError(() => enter(env, c, "online_code", code));
    expect(old.status).toBe(400);
    expect(old.code).toBe("wrong_code");
  });

  it("a wrong code is refused and spends the nonce; nonces expire after 5 minutes and cannot be replayed", async () => {
    const env = makeTestEnv();
    const ev = liveOnlineEvent(env);
    const g = await rsvpAs(env.ctx, ev);
    const now = currentOnlineCode(env.ctx, ev).code;
    const { nonce } = await nonceFor(env, g, "online_code");
    const wrong = await httpError(() => enter(env, g, "online_code", otherCode(now), { nonce }));
    expect(wrong.code).toBe("wrong_code");
    const spent = await httpError(() => enter(env, g, "online_code", now, { nonce }));
    expect(spent.code).toBe("bad_nonce");

    const stale = await nonceFor(env, g, "online_code");
    expect(stale.expiresAt).toBe(env.clock.now() + 5 * MIN);
    env.clock.advance(5 * MIN);
    const expired = await httpError(() => enter(env, g, "online_code", currentOnlineCode(env.ctx, ev).code, { nonce: stale.nonce }));
    expect(expired.code).toBe("bad_nonce");

    const fresh = await nonceFor(env, g, "online_code");
    expect((await enter(env, g, "online_code", currentOnlineCode(env.ctx, ev).code, { nonce: fresh.nonce })).status).toBe("checked_in");
    const replay = await httpError(() => enter(env, g, "online_code", currentOnlineCode(env.ctx, ev).code, { nonce: fresh.nonce }));
    expect(replay.code).toBe("bad_nonce");
    // A nonce is bound to its purpose.
    const forStayed = await nonceFor(env, g, "stayed");
    expect((await httpError(() => enter(env, g, "online_code", currentOnlineCode(env.ctx, ev).code, { nonce: forStayed.nonce }))).code).toBe("bad_nonce");
  });

  it("refuses a signature from any other key", async () => {
    const env = makeTestEnv();
    const ev = liveOnlineEvent(env);
    const g = await rsvpAs(env.ctx, ev);
    const err = await httpError(async () => enter(env, g, "online_code", currentOnlineCode(env.ctx, ev).code, { signWith: await makeGuestKeys() }));
    expect(err.status).toBe(400);
    expect(err.code).toBe("bad_signature");
    expect(buildTicket(env.ctx, g.rsvpId).status).toBe("needs_setup");
  });

  it("a second entry is idempotent: one check-in, one log entry, one cancel", async () => {
    const env = makeTestEnv();
    const ev = liveOnlineEvent(env);
    const g = await rsvpAs(env.ctx, ev);
    await lockAndHold(env, ev, g);
    await enter(env, g, "online_code", currentOnlineCode(env.ctx, ev).code);
    const cancels = () => env.sim.calls.filter((c) => c.method === "cancel_invoice").length;
    expect(cancels()).toBe(1);
    const again = await enter(env, g, "online_code", currentOnlineCode(env.ctx, ev).code);
    expect(again.status).toBe("checked_in");
    expect(cancels()).toBe(1);
    expect((env.ctx.db.prepare("SELECT COUNT(*) AS n FROM checkins").get() as { n: number }).n).toBe(1);
    expect(listReceipts(env.ctx, ev.id)).toHaveLength(1);
  });

  it("'stayed' needs a check-in first and a later code, and is logged once", async () => {
    const env = makeTestEnv();
    const ev = liveOnlineEvent(env);
    const g = await rsvpAs(env.ctx, ev);
    await lockAndHold(env, ev, g);
    const notYet = await httpError(() => enter(env, g, "stayed", currentOnlineCode(env.ctx, ev).code));
    expect(notYet.code).toBe("not_checked_in");
    await enter(env, g, "online_code", currentOnlineCode(env.ctx, ev).code);
    const tooSoon = await httpError(() => enter(env, g, "stayed", currentOnlineCode(env.ctx, ev).code));
    expect(tooSoon.code).toBe("too_soon");
    env.clock.advance(35 * MIN);
    const t = await enter(env, g, "stayed", currentOnlineCode(env.ctx, ev).code);
    expect(t.checkin?.stayedAt).toBe(env.clock.now());
    env.clock.advance(MIN);
    await enter(env, g, "stayed", currentOnlineCode(env.ctx, ev).code);
    const log = listReceipts(env.ctx, ev.id);
    expect(log.map((r) => r.outcome)).toEqual(["released", "stayed"]);
    const stayed = JSON.parse(log[1]?.body ?? "{}") as LogEntryBody;
    expect(stayed.method).toBe("online_code");
    expect(stayed.guest_signature).not.toBeNull();
    expect(verifyLog(env.ctx.log.publicKeyB64u, log).ok).toBe(true);
  });

  it("is only for online events, and only from 30 minutes before the start to end plus grace", async () => {
    const env = makeTestEnv();
    const inPerson = liveOnlineEvent(env, { kind: "in_person", place: "Room 1" });
    const g = await rsvpAs(env.ctx, inPerson);
    expect((await httpError(() => enter(env, g, "online_code", "000000"))).code).toBe("not_online");
    const later = liveOnlineEvent(env, { starts_at: env.clock.now() + 2 * HOUR, ends_at: env.clock.now() + 3 * HOUR });
    const h = await rsvpAs(env.ctx, later);
    const early = await httpError(() => enter(env, h, "online_code", currentOnlineCode(env.ctx, later).code));
    expect(early.code).toBe("outside_checkin_window");
    expect(early.extra.opensAt).toBe(later.starts_at - 30 * MIN);
  });
});

describe("venue self check-in", () => {
  it("is refused on every event but the standing judge event, even with the right code", async () => {
    const env = makeTestEnv();
    const now = env.clock.now();
    const ev = seedEvent(env, seedHost(env), {
      kind: "in_person",
      place: "Hall B",
      capacity: 10,
      starts_at: now + 10 * MIN,
      ends_at: now + 2 * HOUR,
      release_cutoff_at: now - HOUR,
    });
    const code = venueCode(env.ctx, ev);
    const g = await rsvpAs(env.ctx, ev);
    for (const route of ["self-checkin", "code"] as const) {
      const err = await httpError(() => enter(env, g, "self_code", code, { route }));
      expect(err.status).toBe(409);
      expect(err.code).toBe("self_checkin_off");
    }
    expect(buildTicket(env.ctx, g.rsvpId).checkin).toBeNull();
  });
});

describe("standing judge event", () => {
  function judgeEvent(env: TestEnv, over: Partial<EventRow> = {}): EventRow {
    const now = env.clock.now();
    // Deliberately outside the usual check-in window: judges try it at any hour.
    return seedEvent(env, seedHost(env), {
      slug: `judge-${Math.random().toString(36).slice(2, 8)}`,
      hold_profile: "judge_sandbox",
      kind: "online",
      capacity: 50,
      starts_at: now + 10 * HOUR,
      ends_at: now + 20 * HOUR,
      release_cutoff_at: now + 9 * HOUR,
      ...over,
    });
  }
  const venueReq = (slug: string) => apiRequest(`/api/events/${slug}/venue-code`);

  it("publishes its venue code; every other event keeps it private (404)", async () => {
    const env = makeTestEnv();
    const judge = judgeEvent(env);
    expect(judgeVenueCode(env.ctx, venueReq(judge.slug), judge.slug)).toEqual({ code: venueCode(env.ctx, judge) });
    const normal = liveOnlineEvent(env);
    expect((await httpError(() => judgeVenueCode(env.ctx, venueReq(normal.slug), normal.slug))).status).toBe(404);
    const closed = judgeEvent(env, { status: "cancelled" });
    expect((await httpError(() => judgeVenueCode(env.ctx, venueReq(closed.slug), closed.slug))).status).toBe(404);
    const draft = judgeEvent(env, { status: "draft" });
    expect((await httpError(() => judgeVenueCode(env.ctx, venueReq(draft.slug), draft.slug))).status).toBe(404);
  });

  it("allows self check-in at any time while published, and releases the hold", async () => {
    const env = makeTestEnv();
    const judge = judgeEvent(env);
    const g = await rsvpAs(env.ctx, judge);
    const { plan, payer } = await lockAndHold(env, judge, g);
    const { code } = judgeVenueCode(env.ctx, venueReq(judge.slug), judge.slug);
    const t = await enter(env, g, "self_code", code);
    expect(t.status).toBe("checked_in");
    expect(t.hold?.state).toBe("cancelled");
    expect(env.sim.payerPayment(payer, plan.paymentHash)?.status).toBe("Failed");
    // The window still applies to the on-screen code, and the venue code still has to match.
    const h = await rsvpAs(env.ctx, judge);
    expect((await httpError(() => enter(env, h, "online_code", currentOnlineCode(env.ctx, judge).code))).code).toBe("outside_checkin_window");
    expect((await httpError(() => enter(env, h, "self_code", otherCode(code)))).code).toBe("wrong_code");
    env.ctx.db.prepare("UPDATE events SET status = 'cancelled' WHERE id = ?").run(judge.id);
    expect((await httpError(() => enter(env, h, "self_code", code))).code).toBe("event_closed");
  });

  it("tells a guest without a seat nothing about the code: right and wrong get the same answer", async () => {
    const env = makeTestEnv();
    const judge = judgeEvent(env, { capacity: 1 });
    await rsvpAs(env.ctx, judge);
    const waiting = await rsvpAs(env.ctx, judge);
    const { code } = judgeVenueCode(env.ctx, venueReq(judge.slug), judge.slug);
    const right = await httpError(() => enter(env, waiting, "self_code", code));
    const wrong = await httpError(() => enter(env, waiting, "self_code", otherCode(code)));
    expect([right.status, right.code]).toEqual([409, "not_admissible"]);
    expect([wrong.status, wrong.code]).toEqual([409, "not_admissible"]);

    // The same holds for the on-screen code of an online event.
    const online = liveOnlineEvent(env, { capacity: 1 });
    await rsvpAs(env.ctx, online);
    const queued = await rsvpAs(env.ctx, online);
    env.clock.advance(15 * MIN);
    const now = currentOnlineCode(env.ctx, online).code;
    expect((await httpError(() => enter(env, queued, "online_code", now))).code).toBe("not_admissible");
    expect((await httpError(() => enter(env, queued, "online_code", otherCode(now)))).code).toBe("not_admissible");
  });

  it("locks the venue code for 10 minutes after 30 wrong codes on the event", async () => {
    const env = makeTestEnv();
    const judge = judgeEvent(env);
    const { code } = judgeVenueCode(env.ctx, venueReq(judge.slug), judge.slug);
    const guessers = [await rsvpAs(env.ctx, judge), await rsvpAs(env.ctx, judge), await rsvpAs(env.ctx, judge)];
    for (let i = 0; i < SELF_CODE_FAILURES; i++) {
      const g = guessers[i % guessers.length]!;
      expect((await httpError(() => enter(env, g, "self_code", otherCode(code, String(i).padStart(6, "0"))))).code).toBe("wrong_code");
      if (i % 10 === 9) env.clock.advance(MIN); // stay inside each guest's own limit
    }
    const late = await rsvpAs(env.ctx, judge);
    const locked = await httpError(() => enter(env, late, "self_code", code));
    expect(locked.status).toBe(429);
    expect(locked.message).toMatch(/Too many wrong codes/);
    env.clock.advance(10 * MIN);
    expect((await enter(env, late, "self_code", code)).status).toBe("checked_in");
  });
});

