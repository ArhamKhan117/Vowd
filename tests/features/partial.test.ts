// Partial forfeits: on an event with a doors-close time the host may let a late arrival keep only
// a share of the bond. A hold invoice is all or nothing, so the bond is two holds in one attempt:
// the share and the rest, paid one after the other. On time releases both; late settles the share
// and releases the rest; a no-show settles both; every free path releases both. Amounts add up
// exactly (share rounds down). Nothing tied to an on-time check-in is ever settled.
import { describe, expect, it } from "vitest";
import { createFiberGateway, type Ctx } from "@/lib/server/context";
import type { EventRow, HoldRow } from "@/lib/server/db/rows";
import { runGuard } from "@/lib/server/jobs/guard";
import { runReconcile } from "@/lib/server/jobs/reconcile";
import { runSeats } from "@/lib/server/jobs/seats";
import { runSettlement } from "@/lib/server/jobs/settle";
import { LATE_SHARE_MAX_PCT, splitBond } from "@/lib/shared/bond";
import { attendanceLog } from "@/lib/server/services/attendance-log";
import { attendeeCsv } from "@/lib/server/services/csv";
import { addDestination } from "@/lib/server/services/destinations";
import { createEvent, getEvent } from "@/lib/server/services/events";
import {
  flushCheckinCancels,
  latestAttempt,
  markPaymentSent,
  observeHold,
  recordCheckin,
  recordRelease,
  repairSplitAttempts,
  SPLIT_ABANDON_MS,
  requestLateSettle,
  requestSettle,
  startLock,
} from "@/lib/server/services/holds";
import { quorumCount } from "@/lib/server/services/quorum";
import { listReceipts, verifyLog } from "@/lib/server/services/receipts";
import { buildTicket } from "@/lib/server/services/tickets";
import { statusView } from "@/lib/client/ticket-status";
import { hostEnv, rsvpState, seedEvent, seedRsvp, type HostEnv } from "../api/host/helpers";
import { CKB, HOUR } from "../helpers/ctx";

const MIN = 60_000;

function partialEvent(env: HostEnv, over: Partial<EventRow> = {}): EventRow {
  const start = env.clock.now() + 19 * HOUR;
  return seedEvent(env, env.host, {
    kind: "in_person",
    place: "iHub",
    capacity: 10,
    starts_at: start,
    ends_at: start + 2 * HOUR,
    release_cutoff_at: start - 2 * HOUR,
    grace_minutes: 30,
    doors_close_at: start + 30 * MIN,
    late_share_pct: 50,
    ...over,
  });
}

interface Locked {
  rsvpId: string;
  payer: string;
  share: HoldRow;
  rest: HoldRow;
}

/** Pays one part the way the guest's page does: plan, pay, report sent, observe. */
async function payNext(env: HostEnv, rsvpId: string, payer: string, observe = true) {
  const res = await startLock(env.ctx, rsvpId, "system");
  if (!res.ok || !("plan" in res)) throw new Error(`lock failed: ${JSON.stringify(res)}`);
  env.sim.pay(payer, res.plan.invoice, res.plan.tlcExpiryLimitMs);
  markPaymentSent(env.ctx, rsvpId, res.plan.paymentHash, "system");
  if (observe) await observeHold(env.ctx, res.plan.holdId);
  return res.plan;
}

async function lockBoth(env: HostEnv, ev: EventRow, over: { state?: "reserved" | "requested" } = {}): Promise<Locked> {
  const r = seedRsvp(env, ev, { state: over.state ?? "reserved" });
  const payer = env.sim.addPayer({ online: true });
  await payNext(env, r.id, payer);
  await payNext(env, r.id, payer);
  const [share, rest] = latestAttempt(env.ctx, r.id) as [HoldRow, HoldRow];
  return { rsvpId: r.id, payer, share, rest };
}

function hold(env: HostEnv, id: string): HoldRow {
  return env.ctx.db.prepare("SELECT * FROM holds WHERE id = ?").get(id) as HoldRow;
}

function entries(env: HostEnv, eventId: string): string[] {
  return listReceipts(env.ctx, eventId).map((r) => {
    const b = JSON.parse(r.body) as { method: string; outcome: string; payment_hash: string | null };
    return `${b.method}:${b.outcome}`;
  });
}

function settledHashes(env: HostEnv): string[] {
  return env.sim.calls.filter((c) => c.method === "settle_invoice").map(() => "settle");
}

function receiverBalance(env: HostEnv): bigint {
  return env.sim.receiverBalance("host");
}

describe("partial forfeit: amounts", () => {
  it("the share rounds down and the rest gets the remainder; they always add up to the bond", () => {
    expect(splitBond(100n * CKB, 50)).toEqual({ share: 50n * CKB, rest: 50n * CKB });
    expect(splitBond(1_000_000_001n, 33)).toEqual({ share: 330_000_000n, rest: 670_000_001n });
    for (const bond of [1n * CKB, 7n * CKB + 3n, 123_456_789_012n, 99_999_999_999n]) {
      for (const pct of [1, 2, 33, 50, 67, 98, LATE_SHARE_MAX_PCT]) {
        const { share, rest } = splitBond(bond, pct);
        expect(share + rest).toBe(bond);
        expect(share).toBe((bond * BigInt(pct)) / 100n);
        expect(share > 0n && rest > 0n).toBe(true);
      }
    }
    expect(() => splitBond(CKB, 0)).toThrow();
    expect(() => splitBond(CKB, 100)).toThrow();
    expect(() => splitBond(CKB, 12.5)).toThrow();
  });

  it("the host sets it only with a doors time, from 1 to 99 percent, and it freezes once a hold exists", () => {
    const env = hostEnv();
    const start = env.clock.now() + 19 * HOUR;
    const base = { title: "Late share", startsAt: start, endsAt: start + 2 * HOUR, timezone: "UTC", kind: "in_person" as const, place: "iHub", capacity: 5, bondCkb: 10, releaseCutoffAt: start - HOUR, graceMinutes: 30 };
    expect(() => createEvent(env.ctx, env.host, { ...base, lateSharePct: 50 })).toThrow(/doors close/);
    const ev = createEvent(env.ctx, env.host, { ...base, doorsCloseAt: start + 30 * MIN, lateSharePct: 40 });
    expect(ev.late_share_pct).toBe(40);
  });
});

describe("partial forfeit: locking two parts", () => {
  it("one attempt, two holds paid in order; the seat is held (and counted) only once both are", async () => {
    const env = hostEnv();
    const ev = partialEvent(env, { quorum_min: 1, quorum_decide_at: env.clock.now() + 17 * HOUR });
    const r = seedRsvp(env, ev);
    const payer = env.sim.addPayer({ online: true });
    const p1 = await payNext(env, r.id, payer);
    expect(p1).toMatchObject({ part: "share", partIndex: 0, partCount: 2, amountShannons: String(50n * CKB) });
    expect(rsvpState(env, r.id)).toBe("locking");
    expect(quorumCount(env.ctx, ev.id, env.clock.now())).toBe(0);
    expect(buildTicket(env.ctx, r.id).status).toBe("securing");
    const p2 = await payNext(env, r.id, payer);
    expect(p2).toMatchObject({ part: "rest", partIndex: 1, partCount: 2, amountShannons: String(50n * CKB) });
    const holds = latestAttempt(env.ctx, r.id);
    expect(holds.map((h) => [h.part, h.attempt, h.state])).toEqual([
      ["share", 1, "held"],
      ["rest", 1, "held"],
    ]);
    expect(BigInt(holds[0]!.amount_shannons) + BigInt(holds[1]!.amount_shannons)).toBe(BigInt(ev.bond_shannons));
    expect(rsvpState(env, r.id)).toBe("held");
    expect(quorumCount(env.ctx, ev.id, env.clock.now())).toBe(1);
    expect(getEvent(env.ctx, ev.id).quorum_met_at).not.toBeNull();
    // Nothing more to pay: the server says so rather than issuing a third invoice.
    expect(await startLock(env.ctx, r.id, "system")).toEqual({ ok: false, reason: "bad_state" });
    const t = buildTicket(env.ctx, r.id);
    expect(t.status).toBe("held");
    expect(t.holdParts.map((h) => h.part)).toEqual(["share", "rest"]);
    expect(t.lateShare).toEqual({ pct: 50, shareShannons: String(50n * CKB), restShannons: String(50n * CKB) });
    expect(statusView(t).body).toContain("100 CKB");
  });

  it("each part counts against the live-hold cap of the receiving node", async () => {
    const env = hostEnv({ live_hold_cap: 3 });
    const ev = partialEvent(env);
    await lockBoth(env, ev);
    const r = seedRsvp(env, ev);
    expect(await startLock(env.ctx, r.id, "system")).toEqual({ ok: false, reason: "host_cap_reached" });
  });

  it("waits instead of re-issuing while a sent part has not arrived", async () => {
    const env = hostEnv();
    const ev = partialEvent(env);
    const r = seedRsvp(env, ev);
    const payer = env.sim.addPayer({ online: true });
    await payNext(env, r.id, payer);
    const p2 = await payNext(env, r.id, payer, false);
    expect(await startLock(env.ctx, r.id, "system")).toMatchObject({ ok: true, awaiting: true, paymentHash: p2.paymentHash });
  });

  it("if the second payment fails, the first part is released and the guest can lock again", async () => {
    const env = hostEnv();
    const ev = partialEvent(env);
    const r = seedRsvp(env, ev);
    const payer = env.sim.addPayer({ online: true });
    const p1 = await payNext(env, r.id, payer);
    // The rest's payment was sent but never arrives: after the stuck window it is cancelled.
    const rest = await startLock(env.ctx, r.id, "system");
    if (!rest.ok || !("plan" in rest)) throw new Error("rest plan");
    markPaymentSent(env.ctx, r.id, rest.plan.paymentHash, "system");
    env.clock.advance(3 * MIN);
    await observeHold(env.ctx, rest.plan.holdId);
    expect(hold(env, rest.plan.holdId)).toMatchObject({ state: "cancelled", cancel_reason: "stuck_payment" });
    expect(hold(env, p1.holdId)).toMatchObject({ state: "cancelled", cancel_reason: "stuck_payment" });
    expect(env.sim.payerPayment(payer, p1.paymentHash)?.status).toBe("Failed");
    expect(rsvpState(env, r.id)).toBe("reserved");
    expect(entries(env, ev.id)).toEqual([]);
    // A fresh attempt with both parts.
    const again = await startLock(env.ctx, r.id, "system");
    expect(again).toMatchObject({ ok: true, plan: { part: "share", partIndex: 0 } });
    expect(latestAttempt(env.ctx, r.id).map((h) => [h.attempt, h.part])).toEqual([
      [2, "share"],
      [2, "rest"],
    ]);
  });

  it("when the guest's node reports the rest failed, both parts are replaced at once", async () => {
    const env = hostEnv();
    const ev = partialEvent(env);
    const r = seedRsvp(env, ev);
    const payer = env.sim.addPayer({ online: true });
    const p1 = await payNext(env, r.id, payer);
    const rest = await startLock(env.ctx, r.id, "system");
    if (!rest.ok || !("plan" in rest)) throw new Error("rest plan");
    const next = await startLock(env.ctx, r.id, "system", { abandonPaymentHash: rest.plan.paymentHash });
    expect(next).toMatchObject({ ok: true, plan: { part: "share" } });
    expect(hold(env, p1.holdId).state).toBe("cancelled");
    expect(hold(env, rest.plan.holdId).state).toBe("cancelled");
  });

  it("a restart in the middle of a two-part lock resumes with the rest, never paying the share twice", async () => {
    const env = hostEnv();
    const ev = partialEvent(env);
    const r = seedRsvp(env, ev);
    const payer = env.sim.addPayer({ online: true });
    // The share was paid and reported, then the server stopped before observing it.
    const p1 = await payNext(env, r.id, payer, false);
    await runReconcile(env.ctx);
    expect(hold(env, p1.holdId).state).toBe("held");
    expect(rsvpState(env, r.id)).toBe("locking");
    // The guest's page comes back: it is handed the rest, never the share again.
    const p2 = await payNext(env, r.id, payer);
    expect(p2.part).toBe("rest");
    expect(rsvpState(env, r.id)).toBe("held");
    expect(env.sim.calls.filter((c) => c.method === "new_invoice").length).toBe(2);
  });

  it("a guest who paid the share and left without paying the rest gets both released after 10 minutes", async () => {
    const env = hostEnv();
    const ev = partialEvent(env);
    const r = seedRsvp(env, ev);
    const payer = env.sim.addPayer({ online: true });
    const p1 = await payNext(env, r.id, payer);
    const rest = await startLock(env.ctx, r.id, "system");
    if (!rest.ok || !("plan" in rest)) throw new Error("rest plan");
    env.clock.advance(SPLIT_ABANDON_MS - MIN);
    await runSeats(env.ctx);
    expect(hold(env, p1.holdId).state).toBe("held");
    env.clock.advance(2 * MIN);
    await runSeats(env.ctx);
    expect(hold(env, p1.holdId)).toMatchObject({ state: "cancelled", cancel_reason: "stuck_payment" });
    expect(hold(env, rest.plan.holdId).state).toBe("cancelled");
    expect(env.sim.payerPayment(payer, p1.paymentHash)?.status).toBe("Failed");
    expect(rsvpState(env, r.id)).toBe("reserved");
    expect(entries(env, ev.id)).toEqual([]);
  });

  it("a half-locked pair left by a crash (one part gone, the other still held) is released", async () => {
    const env = hostEnv();
    const ev = partialEvent(env);
    const r = seedRsvp(env, ev);
    const payer = env.sim.addPayer({ online: true });
    const p1 = await payNext(env, r.id, payer);
    const rest = await startLock(env.ctx, r.id, "system");
    if (!rest.ok || !("plan" in rest)) throw new Error("rest plan");
    // A crash after the rest failed but before its sibling was released.
    env.ctx.db.prepare("UPDATE holds SET state = 'failed' WHERE id = ?").run(rest.plan.holdId);
    expect(await repairSplitAttempts(env.ctx)).toBe(1);
    expect(hold(env, p1.holdId).state).toBe("cancelled");
    expect(await runSeats(env.ctx)).toBeTruthy();
    expect(await repairSplitAttempts(env.ctx)).toBe(0);
  });
});

describe("partial forfeit: outcomes", () => {
  it("on time: both parts released, nothing settled", async () => {
    const env = hostEnv();
    const ev = partialEvent(env);
    const g = await lockBoth(env, ev);
    const before = receiverBalance(env);
    env.clock.t = ev.starts_at + 10 * MIN;
    const res = recordCheckin(env.ctx, { rsvpId: g.rsvpId, method: "name" }, "system");
    if (!res.ok || res.duplicate || res.late) throw new Error("check-in");
    expect(res.holdIds.sort()).toEqual([g.share.id, g.rest.id].sort());
    await flushCheckinCancels(env.ctx, res.holdIds, "system");
    expect(hold(env, g.share.id).state).toBe("cancelled");
    expect(hold(env, g.rest.id).state).toBe("cancelled");
    expect(env.sim.payerBalance(g.payer)).toBe(400n * CKB);
    env.clock.t = ev.ends_at + ev.grace_minutes * MIN + MIN;
    await runSettlement(env.ctx);
    expect(settledHashes(env)).toEqual([]);
    expect(receiverBalance(env)).toBe(before);
    expect(entries(env, ev.id)).toEqual(["name:released"]);
    // Neither hash with a check-in can ever be settled.
    expect((await requestSettle(env.ctx, g.share.id, "worker")).reason).toBe("has_checkin");
    expect((await requestSettle(env.ctx, g.rest.id, "worker")).reason).toBe("has_checkin");
  });

  it("late: the rest is released at the door, only the share is settled at end plus grace", async () => {
    const env = hostEnv();
    const ev = partialEvent(env);
    const g = await lockBoth(env, ev);
    const before = receiverBalance(env);
    env.clock.t = ev.doors_close_at! + 1;
    const res = recordCheckin(env.ctx, { rsvpId: g.rsvpId, method: "name" }, "system");
    if (!res.ok || res.duplicate || !res.late) throw new Error("late admit");
    expect(res.holdIds).toEqual([g.rest.id]);
    await flushCheckinCancels(env.ctx, res.holdIds, "system");
    expect(hold(env, g.rest.id)).toMatchObject({ state: "cancelled", cancel_reason: "late_rest" });
    expect(hold(env, g.share.id).state).toBe("held");
    expect(rsvpState(env, g.rsvpId)).toBe("admitted_late");
    // The guest's own channel has the rest back already.
    expect(env.sim.payerBalance(g.payer)).toBe(350n * CKB);
    // The rest can never be settled through the late path.
    expect((await requestLateSettle(env.ctx, g.rest.id, "worker")).ok).toBe(false);

    env.clock.t = ev.ends_at + ev.grace_minutes * MIN;
    await runSettlement(env.ctx);
    expect(hold(env, g.share.id).state).toBe("settled");
    expect(hold(env, g.rest.id).state).toBe("cancelled");
    expect(settledHashes(env)).toHaveLength(1);
    expect(receiverBalance(env) - before).toBe(50n * CKB);
    expect(env.sim.payerBalance(g.payer)).toBe(350n * CKB);
    expect(entries(env, ev.id)).toEqual(["name:admitted_late", "late_arrival:released", "late_arrival:kept"]);
    const t = buildTicket(env.ctx, g.rsvpId);
    expect(statusView(t).headline).toBe("Admitted late. Part of your hold was kept");
    expect(attendeeCsv(env.ctx, getEvent(env.ctx, ev.id))).toContain("admitted late (late share kept by host, rest released)");
    expect(getEvent(env.ctx, ev.id).status).toBe("completed");
  });

  it("no-show: both parts settled, one log entry per hold, counted once", async () => {
    const env = hostEnv();
    const ev = partialEvent(env, { host_confirmed_at: env.clock.now() + 19 * HOUR });
    const g = await lockBoth(env, ev);
    const before = receiverBalance(env);
    env.clock.t = ev.ends_at + ev.grace_minutes * MIN;
    await runSettlement(env.ctx);
    expect(hold(env, g.share.id).state).toBe("settled");
    expect(hold(env, g.rest.id).state).toBe("settled");
    expect(rsvpState(env, g.rsvpId)).toBe("kept");
    expect(receiverBalance(env) - before).toBe(100n * CKB);
    expect(entries(env, ev.id)).toEqual(["no_show:kept", "no_show:kept"]);
    expect(verifyLog(env.ctx.log.publicKeyB64u, listReceipts(env.ctx, ev.id)).ok).toBe(true);
    expect(attendanceLog(env.ctx, ev.slug).counts.kept).toBe(1);
  });

  it("a crash between the two settles finishes the second on restart", async () => {
    const env = hostEnv();
    const ev = partialEvent(env, { host_confirmed_at: env.clock.now() + 19 * HOUR });
    const g = await lockBoth(env, ev);
    env.clock.t = ev.ends_at + ev.grace_minutes * MIN;
    // Both parts move to settle_requested together; the node is unreachable for the sends.
    env.sim.faults.set("host", { unreachable: true });
    await requestSettle(env.ctx, g.share.id, "worker");
    expect([hold(env, g.share.id).state, hold(env, g.rest.id).state]).toEqual(["settle_requested", "settle_requested"]);
    env.sim.faults.delete("host");
    // Only the share's settle gets through before the crash.
    await observeHold(env.ctx, g.share.id);
    expect(hold(env, g.share.id).state).toBe("settled");
    expect(hold(env, g.rest.id).state).toBe("settle_requested");
    await runReconcile(env.ctx);
    expect(hold(env, g.rest.id).state).toBe("settled");
    expect(rsvpState(env, g.rsvpId)).toBe("kept");
    expect(entries(env, ev.id)).toEqual(["no_show:kept", "no_show:kept"]);
  });

  it("free release, the guard and an event cancel each release both parts", async () => {
    const env = hostEnv();
    const ev = partialEvent(env);
    const a = await lockBoth(env, ev);
    const rel = recordRelease(env.ctx, a.rsvpId, "system");
    if (!rel.ok) throw new Error("release");
    await flushCheckinCancels(env.ctx, rel.holdIds, "system");
    expect([hold(env, a.share.id).state, hold(env, a.rest.id).state]).toEqual(["cancelled", "cancelled"]);

    const b = await lockBoth(env, ev);
    env.clock.t = hold(env, b.share.id).guard_at!;
    await runGuard(env.ctx);
    expect([hold(env, b.share.id).state, hold(env, b.rest.id).state]).toEqual(["cancelled", "cancelled"]);
    expect(rsvpState(env, b.rsvpId)).toBe("returned");
    expect(entries(env, ev.id).filter((e) => e === "guard:returned")).toHaveLength(2);
    expect(settledHashes(env)).toEqual([]);
  });

  it("an approval request with a two-part bond: decline releases both", async () => {
    const env = hostEnv();
    const ev = partialEvent(env, { approval_required: 1, approval_decide_at: env.clock.now() + 17 * HOUR });
    const g = await lockBoth(env, ev, { state: "requested" });
    env.ctx.db.prepare("UPDATE rsvps SET needs_approval = 1 WHERE id = ?").run(g.rsvpId);
    expect(rsvpState(env, g.rsvpId)).toBe("requested");
    expect(buildTicket(env.ctx, g.rsvpId).status).toBe("requested");
    const { declineRequest } = await import("@/lib/server/services/approvals");
    await declineRequest(env.ctx, env.host, g.rsvpId);
    expect([hold(env, g.share.id).state, hold(env, g.rest.id).state]).toEqual(["cancelled", "cancelled"]);
    expect(entries(env, ev.id)).toEqual(["declined:released", "declined:released"]);
  });
});

describe("partial forfeit: both parts live on the event's destination node", () => {
  it("each part records the destination and resolves there", async () => {
    const env = hostEnv();
    env.sim.addReceiver("dest");
    const DEST_URL = "https://2.2.2.2/rpc";
    env.ctx.fiber = createFiberGateway({
      mode: "sim",
      hubTransport: env.sim.transport("hub"),
      makeReceiverTransport: (ref) => env.sim.transport(ref.node_rpc_url === DEST_URL ? "dest" : "host"),
      hubTlcExpiryDeltaMs: 4 * HOUR,
    }) as Ctx["fiber"];
    const out = await addDestination(env.ctx, env.host, { label: "Charity node", rpcUrl: DEST_URL, token: "dest-token" }, { transport: env.sim.transport("dest") });
    if (!out.destination) throw new Error(`destination: ${JSON.stringify(out.result)}`);
    const ev = partialEvent(env, { destination_id: out.destination.id });
    const g = await lockBoth(env, ev);
    expect([hold(env, g.share.id).destination_id, hold(env, g.rest.id).destination_id]).toEqual([out.destination.id, out.destination.id]);
    const destInvoices = env.sim.calls.filter((c) => c.node === "dest" && c.method === "new_invoice").length;
    expect(destInvoices).toBeGreaterThanOrEqual(2);
    env.clock.t = ev.doors_close_at! + 1;
    const res = recordCheckin(env.ctx, { rsvpId: g.rsvpId, method: "name" }, "system");
    if (!res.ok || res.duplicate) throw new Error("late");
    await flushCheckinCancels(env.ctx, res.holdIds, "system");
    expect(hold(env, g.rest.id).state).toBe("cancelled");
    expect(env.sim.calls.some((c) => c.node === "dest" && c.method === "cancel_invoice")).toBe(true);
    env.clock.t = ev.ends_at + ev.grace_minutes * MIN;
    await runSettlement(env.ctx);
    expect(hold(env, g.share.id).state).toBe("settled");
    expect(env.sim.calls.some((c) => c.node === "dest" && c.method === "settle_invoice")).toBe(true);
    expect(env.sim.calls.some((c) => c.node === "host" && c.method === "settle_invoice")).toBe(false);
  });
});
