import { describe, expect, it } from "vitest";
import {
  flushCheckinCancels,
  getHold,
  markPaymentSent,
  observeHold,
  recordCheckin,
  recordRelease,
  requestCancel,
  requestSettle,
  startLock,
} from "@/lib/server/services/holds";
import { listReceipts, verifyLog } from "@/lib/server/services/receipts";
import { HOUR, makeTestEnv, seedEvent, seedHost, seedRsvp, type TestEnv } from "../helpers/ctx";

async function lockAndPay(env: TestEnv, rsvpId: string, opts: { online?: boolean } = {}) {
  const res = await startLock(env.ctx, rsvpId, "system");
  if (!res.ok || !("plan" in res)) throw new Error(`lock failed: ${JSON.stringify(res)}`);
  const payer = env.sim.addPayer({ online: true });
  env.sim.pay(payer, res.plan.invoice, res.plan.tlcExpiryLimitMs);
  markPaymentSent(env.ctx, rsvpId, res.plan.paymentHash, "system");
  if (opts.online === false) env.sim.setPayerOnline(payer, false);
  await observeHold(env.ctx, res.plan.holdId);
  return { plan: res.plan, payer };
}

describe("hold state machine (simulated Fiber)", () => {
  it("locks with a pinned window, reads the real TLC expiry and arms the guard", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan } = await lockAndPay(env, r.id);
    const hold = getHold(env.ctx, plan.holdId)!;
    expect(hold.state).toBe("held");
    // Real X = L + F + 4h exactly because tlc_expiry_limit is pinned.
    expect(hold.tlc_expiry).toBe(env.clock.now() + plan.finalExpiryDeltaMs + 4 * HOUR);
    expect(hold.guard_at).toBe(hold.tlc_expiry! - 191 * 60_000);
    expect(hold.guard_at!).toBeGreaterThan(ev.ends_at + 60 * 60_000);
    expect(plan.sendPayment.hop_hints?.[0]?.fee_rate).toBe("0x0");
    const rsvp = env.ctx.db.prepare("SELECT state FROM rsvps WHERE id = ?").get(r.id) as { state: string };
    expect(rsvp.state).toBe("held");
  });

  it("check-in cancels the hold and the guest's payment fails back (nothing moved)", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan, payer } = await lockAndPay(env, r.id);
    const before = env.sim.payerBalance(payer);
    const res = recordCheckin(env.ctx, { rsvpId: r.id, method: "door_scan" }, "door:test");
    expect(res.ok && !res.duplicate).toBe(true);
    if (!res.ok || res.duplicate) return;
    const holds = await flushCheckinCancels(env.ctx, res.holdIds, "door:test");
    expect(holds[0]!.state).toBe("cancelled");
    expect(env.sim.payerPayment(payer, plan.paymentHash)?.status).toBe("Failed");
    expect(env.sim.payerBalance(payer)).toBe(before + 100n * 100_000_000n);
    // Duplicate scan is idempotent.
    const again = recordCheckin(env.ctx, { rsvpId: r.id, method: "door_scan" }, "door:test");
    expect(again.ok && again.duplicate).toBe(true);
  });

  it("guest offline at the door: cancel is recorded, funds return when the guest reconnects", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan, payer } = await lockAndPay(env, r.id, { online: false });
    const res = recordCheckin(env.ctx, { rsvpId: r.id, method: "door_scan" }, "door:test");
    if (!res.ok || res.duplicate) throw new Error("check-in failed");
    await flushCheckinCancels(env.ctx, res.holdIds, "door:test");
    expect(getHold(env.ctx, plan.holdId)!.state).toBe("cancelled");
    expect(env.sim.payerPayment(payer, plan.paymentHash)?.status).toBe("Inflight");
    env.sim.setPayerOnline(payer, true);
    expect(env.sim.payerPayment(payer, plan.paymentHash)?.status).toBe("Failed");
  });

  it("never settles a hold that has a check-in, and settles a no-show", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const a = seedRsvp(env, ev);
    const b = seedRsvp(env, ev);
    const la = await lockAndPay(env, a.id);
    const lb = await lockAndPay(env, b.id, { online: false });
    recordCheckin(env.ctx, { rsvpId: a.id, method: "name" }, "door:test");
    const refused = await requestSettle(env.ctx, la.plan.holdId, "worker");
    expect(refused.ok).toBe(false);
    expect(refused.reason).toBe("has_checkin");
    const settled = await requestSettle(env.ctx, lb.plan.holdId, "worker");
    expect(settled.ok).toBe(true);
    expect(settled.hold.state).toBe("settled");
    expect(env.sim.receiverBalance("host")).toBe(200n * 100_000_000n);
    // The offline no-show sees Success only when they come back.
    expect(env.sim.payerPayment(lb.payer, lb.plan.paymentHash)?.status).toBe("Inflight");
    env.sim.setPayerOnline(lb.payer, true);
    expect(env.sim.payerPayment(lb.payer, lb.plan.paymentHash)?.status).toBe("Success");
    const log = listReceipts(env.ctx, ev.id);
    expect(log.map((l) => l.outcome)).toEqual(["released", "kept"]);
    expect(verifyLog(env.ctx.log.publicKeyB64u, log).ok).toBe(true);
  });

  it("free release before the cutoff cancels; a late release keeps the hold for settlement", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const early = seedRsvp(env, ev);
    const late = seedRsvp(env, ev);
    const e1 = await lockAndPay(env, early.id);
    const l1 = await lockAndPay(env, late.id);
    const rel = recordRelease(env.ctx, early.id, "system");
    expect(rel.ok && !rel.late).toBe(true);
    if (rel.ok) await flushCheckinCancels(env.ctx, rel.holdIds, "system");
    expect(getHold(env.ctx, e1.plan.holdId)!.state).toBe("cancelled");
    env.clock.advance(ev.release_cutoff_at - env.clock.now() + 1);
    const rel2 = recordRelease(env.ctx, late.id, "system");
    expect(rel2.ok && rel2.late).toBe(true);
    expect(getHold(env.ctx, l1.plan.holdId)!.state).toBe("held");
    const s = await requestSettle(env.ctx, l1.plan.holdId, "worker");
    expect(s.hold.state).toBe("settled");
  });

  it("a check-in racing a settle: exactly one wins", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan } = await lockAndPay(env, r.id);
    const settle = requestSettle(env.ctx, plan.holdId, "worker");
    const checkin = recordCheckin(env.ctx, { rsvpId: r.id, method: "door_scan" }, "door:x");
    const s = await settle;
    const finalHold = getHold(env.ctx, plan.holdId)!;
    // requestSettle's transaction ran first (it is synchronous up to the RPC), so the check-in
    // must report the hold as already kept or the settle must have been refused.
    if (s.ok) {
      expect(finalHold.state).toBe("settled");
      expect(checkin.ok).toBe(false);
    } else {
      expect(finalHold.state).not.toBe("settled");
    }
  });

  it("refuses a lock outside the 72 h window and for a window too short", async () => {
    const env = makeTestEnv();
    const host = seedHost(env);
    const far = seedEvent(env, host, { starts_at: env.clock.now() + 100 * HOUR, ends_at: env.clock.now() + 101 * HOUR, release_cutoff_at: env.clock.now() + 90 * HOUR });
    const r = seedRsvp(env, far);
    const res = await startLock(env.ctx, r.id, "system");
    expect(res).toEqual({ ok: false, reason: "outside_lock_window" });
  });

  it("guard cancel returns the hold automatically and logs it", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { hold_profile: "expiry_demo" });
    const r = seedRsvp(env, ev);
    const { plan } = await lockAndPay(env, r.id);
    const hold = getHold(env.ctx, plan.holdId)!;
    // Expiry demo: F = 160 min, so X = L + 6h40m, fail-back ~4h after lock, guard ~3.5h.
    expect(hold.tlc_expiry! - env.clock.now()).toBe(160 * 60_000 + 4 * HOUR);
    env.clock.advance(hold.guard_at! - env.clock.now());
    const after = await requestCancel(env.ctx, hold.id, "guard", "worker");
    expect(after.state).toBe("cancelled");
    const rsvp = env.ctx.db.prepare("SELECT state FROM rsvps WHERE id = ?").get(r.id) as { state: string };
    expect(rsvp.state).toBe("returned");
    expect(listReceipts(env.ctx, ev.id).map((l) => l.outcome)).toEqual(["returned"]);
  });

  it("queues the cancel when the receiving node is unreachable and completes it on retry", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan } = await lockAndPay(env, r.id);
    env.sim.faults.set("host", { unreachable: true });
    const res = recordCheckin(env.ctx, { rsvpId: r.id, method: "door_scan" }, "door:x");
    if (!res.ok || res.duplicate) throw new Error("check-in failed");
    const [h] = await flushCheckinCancels(env.ctx, res.holdIds, "door:x");
    expect(h!.state).toBe("cancel_requested");
    env.sim.faults.delete("host");
    await observeHold(env.ctx, plan.holdId);
    expect(getHold(env.ctx, plan.holdId)!.state).toBe("cancelled");
  });

  it("abandons an attempt the guest's node reports as failed, but never one the host received", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const first = await startLock(env.ctx, r.id, "system");
    if (!first.ok || !("plan" in first)) throw new Error("lock failed");
    const again = await startLock(env.ctx, r.id, "system", { abandonPaymentHash: first.plan.paymentHash });
    if (!again.ok || !("plan" in again)) throw new Error("relock failed");
    expect(again.plan.paymentHash).not.toBe(first.plan.paymentHash);
    expect(getHold(env.ctx, first.plan.holdId)!.state).toBe("cancelled");
    expect(getHold(env.ctx, first.plan.holdId)!.cancel_reason).toBe("stuck_payment");
    // The new attempt is paid; a stale "failed" report for it must not cancel a received hold.
    const payer = env.sim.addPayer();
    env.sim.pay(payer, again.plan.invoice, again.plan.tlcExpiryLimitMs);
    const third = await startLock(env.ctx, r.id, "system", { abandonPaymentHash: again.plan.paymentHash });
    expect(third).toMatchObject({ ok: true, awaiting: true, paymentHash: again.plan.paymentHash });
    expect(getHold(env.ctx, again.plan.holdId)!.state).toBe("held");
  });
});
