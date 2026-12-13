import { describe, expect, it, vi } from "vitest";
import type { Ctx } from "@/lib/server/context";
import type { HostEventDto } from "@/lib/shared/api";
import { recordRelease, requestSettle, startLock } from "@/lib/server/services/holds";
import { listReceipts, verifyLog } from "@/lib/server/services/receipts";
import { suggestBond } from "@/lib/server/services/events";
import { body, heldGuest, holdState, hostEnv, hostRequest, params, rpcCount, rsvpState, seedEvent, seedRsvp, type HostEnv } from "./helpers";
import { HOUR } from "../../helpers/ctx";

const holder = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/server/context", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/server/context")>();
  return { ...mod, getContext: () => holder.ctx as Ctx };
});

const eventsRoute = await import("@/app/api/host/events/route");
const eventRoute = await import("@/app/api/host/events/[id]/route");
const publish = await import("@/app/api/host/events/[id]/publish/route");
const cancel = await import("@/app/api/host/events/[id]/cancel/route");
const move = await import("@/app/api/host/events/[id]/move/route");
const confirm = await import("@/app/api/host/events/[id]/confirm-held/route");
const waive = await import("@/app/api/host/rsvps/[id]/waive/route");
const bond = await import("@/app/api/host/bond-suggestion/route");

function input(env: HostEnv, over: Record<string, unknown> = {}) {
  const now = env.clock.now();
  return {
    title: "Fiber onboarding: Kisumu",
    startsAt: now + 24 * HOUR,
    endsAt: now + 26 * HOUR,
    timezone: "Africa/Nairobi",
    kind: "in_person",
    place: "Lake Basin Mall",
    capacity: 24,
    bondCkb: 100,
    costBasis: "Snacks and room per head",
    releaseCutoffAt: now + 22 * HOUR,
    graceMinutes: 60,
    ...over,
  };
}

async function create(env: HostEnv, over: Record<string, unknown> = {}): Promise<Response> {
  return eventsRoute.POST(hostRequest(env, "/api/host/events", { body: input(env, over) }));
}

function emails(env: HostEnv, kind: string): { to_email: string; text_body: string }[] {
  return env.ctx.db.prepare("SELECT to_email, text_body FROM emails WHERE kind = ?").all(kind) as { to_email: string; text_body: string }[];
}

describe("create, edit and publish", () => {
  it("creates a draft with a slug, the host's receiver and the bond in shannons", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const res = await create(env, { bondCkb: 12.5 });
    expect(res.status).toBe(201);
    const ev = await body<HostEventDto>(res);
    expect(ev.status).toBe("draft");
    expect(ev.slug).toMatch(/^fiber-onboarding-kisumu-[a-z2-9]{6}$/);
    expect(ev.bondShannons).toBe("1250000000");
    expect(ev.receiver).toBe("host");
    expect(ev.receiverLabel).toBe("host_node_demo");
    expect(ev.shareUrl).toBe(`http://localhost:41041/e/${ev.slug}`);
    expect(ev.hubPubkey).toBe(env.sim.hubPubkey);
    expect(ev.commitmentQuestion).toBe("If your plans change, will you release your seat?");

    const fallbackHost = hostEnv({ mode: "fallback", node_pubkey: null, node_rpc_url: null, hub_channel_outpoint: null });
    holder.ctx = fallbackHost.ctx;
    const fb = await body<HostEventDto>(await create(fallbackHost));
    expect(fb.receiver).toBe("hub");
    expect(fb.receiverLabel).toBe("custodial_fallback");
  });

  it("validates the rules in plain words", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const now = env.clock.now();
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ endsAt: now + 24 * HOUR }, /end after it starts/],
      [{ endsAt: now + 49 * HOUR }, /at most 24 hours/],
      [{ capacity: 0 }, /capacity/],
      [{ capacity: 501 }, /capacity/],
      [{ bondCkb: 0.5 }, /bondCkb/],
      [{ bondCkb: 1001 }, /bondCkb/],
      [{ releaseCutoffAt: now + 25 * HOUR }, /free release time/],
      [{ graceMinutes: 241 }, /graceMinutes/],
      [{ graceMinutes: -1 }, /graceMinutes/],
      [{ timezone: "Mars/Olympus" }, /time zone/],
      [{ lumaUrl: "https://evil.example/e/1" }, /lu\.ma/],
      [{ title: "" }, /title/i],
    ];
    for (const [over, msg] of cases) {
      const res = await create(env, over);
      expect(res.status, JSON.stringify(over)).toBe(400);
      expect((await body<{ error: { message: string } }>(res)).error.message).toMatch(msg);
    }
    expect((await create(env, { graceMinutes: 0, bondCkb: 1, capacity: 500, releaseCutoffAt: now + 24 * HOUR })).status).toBe(201);
    expect((await create(env, { lumaUrl: "https://lu.ma/abc123" })).status).toBe(201);
  });

  it("publishes once the receiver is ready, and freezes the time and terms once guests hold seats", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = await body<HostEventDto>(await create(env));
    const patch = await eventRoute.PATCH(hostRequest(env, `/api/host/events/${ev.id}`, { method: "PATCH", body: { title: "Renamed", startsAt: ev.startsAt + HOUR, endsAt: ev.endsAt + HOUR } }), params({ id: ev.id }));
    expect(patch.status).toBe(200);
    expect((await body<HostEventDto>(patch)).title).toBe("Renamed");

    const pub = await publish.POST(hostRequest(env, `/api/host/events/${ev.id}/publish`, { body: {} }), params({ id: ev.id }));
    expect(pub.status).toBe(200);
    expect((await body<HostEventDto>(pub)).status).toBe("published");

    const timeChange = await eventRoute.PATCH(hostRequest(env, `/api/host/events/${ev.id}`, { method: "PATCH", body: { startsAt: ev.startsAt + 2 * HOUR, endsAt: ev.endsAt + 2 * HOUR } }), params({ id: ev.id }));
    expect(timeChange.status).toBe(409);

    const row = env.ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(ev.id) as Parameters<typeof heldGuest>[1];
    await heldGuest(env, row);
    const bondChange = await eventRoute.PATCH(hostRequest(env, `/api/host/events/${ev.id}`, { method: "PATCH", body: { bondCkb: 50 } }), params({ id: ev.id }));
    expect(bondChange.status).toBe(409);
    const shrink = await eventRoute.PATCH(hostRequest(env, `/api/host/events/${ev.id}`, { method: "PATCH", body: { capacity: 0 } }), params({ id: ev.id }));
    expect(shrink.status).toBe(400);
    const okEdit = await eventRoute.PATCH(hostRequest(env, `/api/host/events/${ev.id}`, { method: "PATCH", body: { capacity: 30, place: "Room 2" } }), params({ id: ev.id }));
    expect(okEdit.status).toBe(200);
  });

  it("will not publish without a receiver, or while Vowd's channel to the host's node is still opening", async () => {
    const env = hostEnv({ mode: null, node_pubkey: null, node_rpc_url: null, hub_channel_outpoint: null, hub_channel_id: null });
    holder.ctx = env.ctx;
    const ev = await body<HostEventDto>(await create(env));
    const res = await publish.POST(hostRequest(env, `/api/host/events/${ev.id}/publish`, { body: {} }), params({ id: ev.id }));
    expect(res.status).toBe(409);
    expect((await body<{ error: { code: string } }>(res)).error.code).toBe("no_receiver");

    const waiting = hostEnv({ node_pubkey: "03" + "cd".repeat(32), hub_channel_outpoint: null, hub_channel_id: null });
    holder.ctx = waiting.ctx;
    const ev2 = await body<HostEventDto>(await create(waiting));
    const res2 = await publish.POST(hostRequest(waiting, `/api/host/events/${ev2.id}/publish`, { body: {} }), params({ id: ev2.id }));
    expect((await body<{ error: { code: string; message: string } }>(res2)).error).toMatchObject({
      code: "hub_channel_pending",
      message: expect.stringMatching(/Waiting for Vowd to open a channel to your node/),
    });

    // The real node's channel is found at publish time.
    const found = hostEnv({ hub_channel_outpoint: null, hub_channel_id: null });
    holder.ctx = found.ctx;
    const ev3 = await body<HostEventDto>(await create(found));
    const res3 = await publish.POST(hostRequest(found, `/api/host/events/${ev3.id}/publish`, { body: {} }), params({ id: ev3.id }));
    expect(res3.status).toBe(200);
  });

  it("other hosts cannot see or change the event", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = await body<HostEventDto>(await create(env));
    const { createSession } = await import("@/lib/server/auth/session");
    const { seedHost } = await import("./helpers");
    const other = seedHost(env, { email: "other@example.org" });
    const s = createSession(env.ctx, other.id);
    const asOther: HostEnv = { ...env, host: other, cookie: `vowd_session=${s.token}`, csrf: s.csrfToken };
    expect((await eventRoute.GET(hostRequest(asOther, `/api/host/events/${ev.id}`), params({ id: ev.id }))).status).toBe(404);
    expect((await cancel.POST(hostRequest(asOther, `/api/host/events/${ev.id}/cancel`, { body: {} }), params({ id: ev.id }))).status).toBe(404);
    const list = await body<HostEventDto[]>(await eventsRoute.GET(hostRequest(asOther, "/api/host/events")));
    expect(list).toEqual([]);
  });
});

describe("cancel", () => {
  it("releases every hold (nothing moves), closes RSVPs without holds and emails every guest", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = seedEvent(env, env.host, { capacity: 10, kind: "in_person", place: "Hall" });
    const held = [await heldGuest(env, ev), await heldGuest(env, ev), await heldGuest(env, ev, { online: false })];
    const reserved = seedRsvp(env, ev, { state: "reserved" });
    const waitlisted = seedRsvp(env, ev, { state: "waitlisted", waitlist_position: 1, seat_lease_expires_at: null });
    const balances = held.map((g) => env.sim.payerBalance(g.payer));

    const res = await cancel.POST(hostRequest(env, `/api/host/events/${ev.id}/cancel`, { body: {} }), params({ id: ev.id }));
    expect(res.status).toBe(200);
    expect(await body(res)).toMatchObject({ status: "cancelled", cancelledHolds: 3 });
    for (const g of held) {
      expect(holdState(env, g.holdId)).toBe("cancelled");
      expect(rsvpState(env, g.rsvp.id)).toBe("cancelled");
    }
    expect(rpcCount(env, "cancel_invoice")).toBe(3);
    expect(env.sim.payerBalance(held[0]!.payer)).toBe(balances[0]! + 100n * 100_000_000n);
    expect(env.sim.payerPayment(held[2]!.payer, held[2]!.paymentHash)?.status).toBe("Inflight"); // offline guest gets it on reconnect
    env.sim.setPayerOnline(held[2]!.payer, true);
    expect(env.sim.payerPayment(held[2]!.payer, held[2]!.paymentHash)?.status).toBe("Failed");
    expect(rsvpState(env, reserved.id)).toBe("cancelled");
    expect(rsvpState(env, waitlisted.id)).toBe("cancelled");

    const mail = emails(env, "event_cancelled");
    expect(mail).toHaveLength(5);
    expect(mail.filter((m) => m.text_body.includes("Event cancelled. Your hold was released. Nothing moved."))).toHaveLength(3);

    const log = listReceipts(env.ctx, ev.id);
    expect(log.map((r) => r.outcome)).toEqual(["returned", "returned", "returned"]);
    expect(verifyLog(env.ctx.log.publicKeyB64u, log).ok).toBe(true);

    // Cancelling again is a no-op.
    await cancel.POST(hostRequest(env, `/api/host/events/${ev.id}/cancel`, { body: {} }), params({ id: ev.id }));
    expect(rpcCount(env, "cancel_invoice")).toBe(3);
    expect(emails(env, "event_cancelled")).toHaveLength(5);
  });

  it("leaves a hold whose settle already started to the settle", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = seedEvent(env, env.host, { capacity: 10 });
    const g = await heldGuest(env, ev, { online: false });
    env.sim.faults.set("host", { unreachable: true });
    await requestSettle(env.ctx, g.holdId, "worker");
    expect(holdState(env, g.holdId)).toBe("settle_requested");
    env.sim.faults.delete("host");
    await cancel.POST(hostRequest(env, `/api/host/events/${ev.id}/cancel`, { body: {} }), params({ id: ev.id }));
    expect(holdState(env, g.holdId)).toBe("settle_requested");
    expect(rsvpState(env, g.rsvp.id)).toBe("held");
    expect(rpcCount(env, "cancel_invoice")).toBe(0);
    expect(emails(env, "event_cancelled")).toHaveLength(0);
  });
});

describe("move", () => {
  type Moved = HostEventDto & { moved: { kept: number; rehold: number } };
  const moveTo = (env: HostEnv, id: string, startsAt: number, endsAt: number) =>
    move.POST(hostRequest(env, `/api/host/events/${id}/move`, { body: { startsAt, endsAt } }), params({ id }));
  /** An event far enough out that guests can get 24 hours' notice of a move. */
  const laterEvent = (env: HostEnv, over: Partial<Parameters<typeof seedEvent>[2]> = {}) => {
    const start = env.clock.now() + 40 * HOUR;
    return seedEvent(env, env.host, { capacity: 10, starts_at: start, ends_at: start + 45 * 60_000, release_cutoff_at: start - 2 * HOUR, ...over });
  };
  const eventRow = (env: HostEnv, id: string) =>
    env.ctx.db.prepare("SELECT starts_at, release_cutoff_at FROM events WHERE id = ?").get(id) as { starts_at: number; release_cutoff_at: number };

  it("keeps holds that still cover the new end plus grace and asks the rest to re-hold", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    // Starts 40 h after the lock, 45 min long, 1 h grace: the hold's guard time is about 46 h 15 min after the lock.
    const ev = laterEvent(env);
    const g = await heldGuest(env, ev);
    const hold = env.ctx.db.prepare("SELECT guard_at FROM holds WHERE id = ?").get(g.holdId) as { guard_at: number };

    const small = await moveTo(env, ev.id, ev.starts_at + 2 * HOUR, ev.ends_at + 2 * HOUR);
    expect(small.status).toBe(200);
    const smallBody = await body<Moved>(small);
    expect(smallBody.moved).toEqual({ kept: 1, rehold: 0 });
    expect(smallBody.releaseCutoffAt).toBe(ev.release_cutoff_at + 2 * HOUR); // the cutoff moves with the start
    expect(holdState(env, g.holdId)).toBe("held");
    expect(emails(env, "event_moved")[0]!.text_body).toMatch(/Your seat is kept/);
    expect(emails(env, "event_moved")[0]!.text_body).toMatch(/Release your seat for free before/);

    const bigStart = hold.guard_at - 30 * 60_000; // end plus grace now falls after the guard
    const big = await moveTo(env, ev.id, bigStart, bigStart + 45 * 60_000);
    expect((await body<{ moved: unknown }>(big)).moved).toEqual({ kept: 0, rehold: 1 });
    expect(holdState(env, g.holdId)).toBe("cancelled");
    expect(rsvpState(env, g.rsvp.id)).toBe("reserved"); // seat kept, ready to re-hold
    expect(emails(env, "event_moved")[1]!.text_body).toMatch(/Tap to re-hold your seat/);
    expect(env.sim.payerPayment(g.payer, g.paymentHash)?.status).toBe("Failed");
  });

  it("never moves the free release time earlier or closer than 24 hours once guests hold seats", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const now = env.clock.now();

    // 19 h out with a held guest: the cutoff is 17 h away, so any new start leaves too little notice.
    const soon = seedEvent(env, env.host, { capacity: 10 });
    await heldGuest(env, soon);
    const later = await moveTo(env, soon.id, soon.starts_at + 2 * HOUR, soon.ends_at + 2 * HOUR);
    expect(later.status).toBe(409);
    const err = await body<{ error: { code: string; message: string } }>(later);
    expect(err.error.code).toBe("move_needs_notice");
    expect(err.error.message).toMatch(/at least 24 hours' notice/);
    expect(eventRow(env, soon.id)).toEqual({ starts_at: soon.starts_at, release_cutoff_at: soon.release_cutoff_at });
    expect(emails(env, "event_moved")).toHaveLength(0);
    // Ending later keeps the start and the cutoff, so it needs no notice.
    const longer = await moveTo(env, soon.id, soon.starts_at, soon.ends_at + HOUR);
    expect(longer.status).toBe(200);
    expect((await body<Moved>(longer)).releaseCutoffAt).toBe(soon.release_cutoff_at);
    // Ending earlier could turn a late arrival into a no-show: it needs notice like a new start.
    const shorter = await moveTo(env, soon.id, soon.starts_at, soon.starts_at + 60_000);
    expect(shorter.status).toBe(409);
    expect((await body<{ error: { code: string } }>(shorter)).error.code).toBe("move_needs_notice");
    // Past the cutoff, the email does not offer a free release that is no longer possible.
    const closed = seedEvent(env, env.host, { capacity: 10, release_cutoff_at: now - HOUR });
    const late = await heldGuest(env, closed);
    expect((await moveTo(env, closed.id, closed.starts_at, closed.ends_at + HOUR)).status).toBe(200);
    const lateMail = env.ctx.db.prepare("SELECT text_body FROM emails WHERE kind = 'event_moved' AND to_email = (SELECT email FROM guests WHERE id = ?)").get(late.rsvp.guest_id) as { text_body: string };
    expect(lateMail.text_body).toMatch(/Your seat is kept/);
    expect(lateMail.text_body).not.toMatch(/Release your seat for free/);

    // Earlier, but less than 24 hours away.
    const far = laterEvent(env);
    await heldGuest(env, far);
    expect((await moveTo(env, far.id, now + 20 * HOUR, now + 21 * HOUR)).status).toBe(409);
    // Earlier and 24 hours away, but before the current free release time (38 h from now).
    expect((await moveTo(env, far.id, now + 30 * HOUR, now + 31 * HOUR)).status).toBe(409);
    expect(eventRow(env, far.id).release_cutoff_at).toBe(far.release_cutoff_at);

    // A guest still securing a seat (reserved, no hold yet) counts too.
    const reserved = seedEvent(env, env.host, { capacity: 10 });
    seedRsvp(env, reserved, { state: "reserved" });
    expect((await moveTo(env, reserved.id, reserved.starts_at + 2 * HOUR, reserved.ends_at + 2 * HOUR)).status).toBe(409);

    // With nobody holding a seat, the cutoff simply follows the start.
    const empty = seedEvent(env, env.host, { capacity: 10 });
    seedRsvp(env, empty, { state: "waitlisted", waitlist_position: 1, seat_lease_expires_at: null });
    const free = await moveTo(env, empty.id, empty.starts_at + 2 * HOUR, empty.ends_at + 2 * HOUR);
    expect(free.status).toBe(200);
    expect((await body<Moved>(free)).releaseCutoffAt).toBe(empty.release_cutoff_at + 2 * HOUR);
  });

  it("keeps an earlier move's cutoff and pushes a near cutoff out to 24 hours", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const now = env.clock.now();
    // 60 h out with the free release time 30 h from now: moving to 40 h keeps the cutoff at 30 h.
    const ev = seedEvent(env, env.host, { capacity: 10, starts_at: now + 60 * HOUR, ends_at: now + 61 * HOUR, release_cutoff_at: now + 30 * HOUR });
    await heldGuest(env, ev);
    const earlier = await moveTo(env, ev.id, now + 40 * HOUR, now + 41 * HOUR);
    expect(earlier.status).toBe(200);
    expect((await body<Moved>(earlier)).releaseCutoffAt).toBe(now + 30 * HOUR);

    // 40 h out with the free release time only 10 h away: a 1 h move gives guests a full 24 h.
    const near = laterEvent(env, { release_cutoff_at: now + 10 * HOUR });
    await heldGuest(env, near);
    const res = await moveTo(env, near.id, near.starts_at + HOUR, near.ends_at + HOUR);
    expect(res.status).toBe(200);
    expect((await body<Moved>(res)).releaseCutoffAt).toBe(now + 24 * HOUR);
  });

  it("re-checks a held hold by the time the guard acts on it, not its raw TLC expiry", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = laterEvent(env);
    const g = await heldGuest(env, ev);
    // The guard time can sit before the reported expiry implies (the expiry is clamped to the
    // expected one when it is computed). Here it falls 2 h earlier than the expiry suggests.
    const h = env.ctx.db.prepare("SELECT tlc_expiry, guard_at FROM holds WHERE id = ?").get(g.holdId) as { tlc_expiry: number; guard_at: number };
    expect(h.guard_at).toBe(h.tlc_expiry - 191 * 60_000);
    env.ctx.db.prepare("UPDATE holds SET guard_at = ? WHERE id = ?").run(h.guard_at - 2 * HOUR, g.holdId);
    // New end plus grace lands between the guard time and what the expiry implies.
    const res = await moveTo(env, ev.id, ev.starts_at + 3 * HOUR, ev.ends_at + 3 * HOUR);
    expect(res.status).toBe(200);
    expect((await body<Moved>(res)).moved).toEqual({ kept: 0, rehold: 1 });
    expect(holdState(env, g.holdId)).toBe("cancelled");
    expect(rsvpState(env, g.rsvp.id)).toBe("reserved");
    expect(emails(env, "event_moved")[0]!.text_body).toMatch(/Tap to re-hold your seat/);
  });

  it("cancels an unpaid invoice whose expected guard would fall before the new end plus grace", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = laterEvent(env);
    const rsvp = seedRsvp(env, ev);
    const lock = await startLock(env.ctx, rsvp.id, "system");
    if (!lock.ok || !("plan" in lock)) throw new Error("lock failed");
    expect(holdState(env, lock.plan.holdId)).toBe("invoice_open");
    expect(rsvpState(env, rsvp.id)).toBe("locking");

    // A small move still fits inside the invoice's window: it stays open.
    const small = await moveTo(env, ev.id, ev.starts_at + HOUR, ev.ends_at + HOUR);
    expect((await body<Moved>(small)).moved).toEqual({ kept: 0, rehold: 0 });
    expect(holdState(env, lock.plan.holdId)).toBe("invoice_open");
    expect(emails(env, "event_moved")[0]!.text_body).toMatch(/Your place is kept/);

    const bigStart = lock.plan.expectedGuardAt - 30 * 60_000;
    const big = await moveTo(env, ev.id, bigStart, bigStart + 45 * 60_000);
    expect((await body<Moved>(big)).moved).toEqual({ kept: 0, rehold: 1 });
    const hold = env.ctx.db.prepare("SELECT state, cancel_reason FROM holds WHERE id = ?").get(lock.plan.holdId);
    expect(hold).toEqual({ state: "cancelled", cancel_reason: "event_moved" });
    expect(rsvpState(env, rsvp.id)).toBe("reserved");
    expect(emails(env, "event_moved")[1]!.text_body).toMatch(/Tap to re-hold your seat/);
  });

  it("refuses a move into the past or longer than 24 hours", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = seedEvent(env, env.host);
    const past = await moveTo(env, ev.id, env.clock.now() - HOUR, env.clock.now());
    expect(past.status).toBe(400);
    const long = await moveTo(env, ev.id, ev.starts_at, ev.starts_at + 25 * HOUR);
    expect(long.status).toBe(400);
  });
});

describe("waive and confirm", () => {
  it("waives only a late release whose hold is still in place", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = seedEvent(env, env.host, { capacity: 10 });
    const early = await heldGuest(env, ev);
    const late = await heldGuest(env, ev);
    const stillHeld = await heldGuest(env, ev);

    recordRelease(env.ctx, early.rsvp.id, `guest:${early.rsvp.id}`);
    const w1 = await waive.POST(hostRequest(env, `/api/host/rsvps/${early.rsvp.id}/waive`, { body: {} }), params({ id: early.rsvp.id }));
    expect(w1.status).toBe(409);
    const w2 = await waive.POST(hostRequest(env, `/api/host/rsvps/${stillHeld.rsvp.id}/waive`, { body: {} }), params({ id: stillHeld.rsvp.id }));
    expect(w2.status).toBe(409);

    env.clock.advance(ev.release_cutoff_at - env.clock.now() + 1);
    const rel = recordRelease(env.ctx, late.rsvp.id, `guest:${late.rsvp.id}`);
    expect(rel.ok && rel.late).toBe(true);
    expect(holdState(env, late.holdId)).toBe("held");
    const before = rpcCount(env, "cancel_invoice");
    const w3 = await waive.POST(hostRequest(env, `/api/host/rsvps/${late.rsvp.id}/waive`, { body: {} }), params({ id: late.rsvp.id }));
    expect(w3.status).toBe(200);
    expect(await body(w3)).toEqual({ rsvpId: late.rsvp.id, holdState: "cancelled" });
    expect(rpcCount(env, "cancel_invoice")).toBe(before + 1);
    expect(env.sim.payerPayment(late.payer, late.paymentHash)?.status).toBe("Failed");
    expect(emails(env, "release_confirmation").some((m) => /waived/.test(m.text_body))).toBe(true);
    const { attendeeCsv } = await import("@/lib/server/services/csv");
    expect(attendeeCsv(env.ctx, ev)).toContain(`${late.rsvp.ticket_id},released,${late.paymentHash},,,released (late release waived)`);
    // Waiving twice is refused, not repeated.
    expect((await waive.POST(hostRequest(env, `/api/host/rsvps/${late.rsvp.id}/waive`, { body: {} }), params({ id: late.rsvp.id }))).status).toBe(409);
  });

  it("confirms the event took place only once it has started", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = seedEvent(env, env.host);
    const early = await confirm.POST(hostRequest(env, `/api/host/events/${ev.id}/confirm-held`, { body: {} }), params({ id: ev.id }));
    expect(early.status).toBe(409);
    env.clock.advance(ev.starts_at - env.clock.now() + 60_000);
    const ok = await confirm.POST(hostRequest(env, `/api/host/events/${ev.id}/confirm-held`, { body: {} }), params({ id: ev.id }));
    expect(ok.status).toBe(200);
    expect((await body<HostEventDto>(ok)).hostConfirmedAt).toBe(env.clock.now());
  });
});

describe("bond suggestion", () => {
  it("caps the bond at the cost per head", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    expect(suggestBond(null).bondCkb).toBe(100);
    expect(suggestBond(250).bondCkb).toBe(100);
    expect(suggestBond(12.345)).toMatchObject({ bondCkb: 12.34, suggestedCkb: 12.34, capCkb: 12.345 });
    expect(suggestBond(0.2).bondCkb).toBe(1);
    const res = await bond.GET(hostRequest(env, "/api/host/bond-suggestion?costPerHeadCkb=40"));
    expect(await body(res)).toMatchObject({ bondCkb: 40, note: expect.stringMatching(/cost per head/) });
    expect((await bond.GET(hostRequest(env, "/api/host/bond-suggestion", { cookie: null }))).status).toBe(401);
  });
});

describe("demo host accounts", () => {
  it("are limited to small events so they cannot exhaust the shared demo channel", async () => {
    const { createEvent, DEMO_HOST_LIMITS } = await import("@/lib/server/services/events");
    const { makeTestEnv, seedHost } = await import("../../helpers/ctx");
    const env = makeTestEnv();
    const demo = seedHost(env, { email: "demo-abc@demo.vowd" });
    const now = env.clock.now();
    const base = { title: "Demo", startsAt: now + 5 * 3_600_000, endsAt: now + 6 * 3_600_000, timezone: "UTC", kind: "in_person" as const, place: "Room", releaseCutoffAt: now + 4 * 3_600_000, graceMinutes: 60 };
    expect(() => createEvent(env.ctx, demo, { ...base, capacity: DEMO_HOST_LIMITS.capacity + 1, bondCkb: 100 })).toThrow(/up to 20 seats/);
    expect(() => createEvent(env.ctx, demo, { ...base, capacity: 10, bondCkb: 500 })).toThrow(/up to 100 CKB/);
    expect(createEvent(env.ctx, demo, { ...base, capacity: 20, bondCkb: 100 }).capacity).toBe(20);
  });
});
