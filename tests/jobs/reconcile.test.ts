import { describe, expect, it } from "vitest";
import { reconcileUntilReachable, runReconcile } from "@/lib/server/jobs/reconcile";
import { recordCheckin, requestSettle } from "@/lib/server/services/holds";
import { HOUR, makeTestEnv, seedEvent, seedHost, seedRsvp } from "../helpers/ctx";
import { hold, lockAndPay, lockOnly, rsvp, systemState } from "./helpers";

describe("startup reconciliation", () => {
  it("rebuilds holds a crash left behind and reports Rebuilt N holds", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));

    // (a) The crash hit after the guest paid but before the poller saw Received.
    const ra = seedRsvp(env, ev);
    const a = await lockAndPay(env, ra.id, { observe: false });
    expect(hold(env, a.plan.holdId).state).toBe("invoice_open");
    const realExpiry = env.sim.tlcExpiry(a.plan.paymentHash)!;

    // (b) The crash hit between the check-in transaction and the cancel RPC.
    const rb = seedRsvp(env, ev);
    const b = await lockAndPay(env, rb.id);
    recordCheckin(env.ctx, { rsvpId: rb.id, method: "door_scan" }, "door:test");
    expect(hold(env, b.plan.holdId).state).toBe("cancel_requested");

    // (c) The crash hit after settle_invoice reached the node but before the database heard back.
    const rc = seedRsvp(env, ev);
    const c = await lockAndPay(env, rc.id);
    env.sim.faults.set("host", { unreachable: true });
    await requestSettle(env.ctx, c.plan.holdId, "worker");
    env.sim.faults.delete("host");
    expect(hold(env, c.plan.holdId).state).toBe("settle_requested");
    const preimage = env.ctx.box.open(hold(env, c.plan.holdId).preimage_enc, `preimage:${c.plan.paymentHash}`);
    await env.sim.transport("host").call("settle_invoice", [{ payment_hash: c.plan.paymentHash, payment_preimage: preimage }]);

    env.clock.advance(5 * 60_000); // the worker comes back a few minutes later
    const rep = await runReconcile(env.ctx);
    expect(rep.hubReachable).toBe(true);

    const ha = hold(env, a.plan.holdId);
    expect(ha.state).toBe("held");
    expect(ha.tlc_expiry).toBe(realExpiry);
    expect(ha.guard_at).toBe(realExpiry - 191 * 60_000);
    expect(ha.alarm_at).toBe(realExpiry - 251 * 60_000);
    expect(rsvp(env, ra.id).state).toBe("held");

    expect(hold(env, b.plan.holdId).state).toBe("cancelled");
    expect(env.sim.payerPayment(b.payer, b.plan.paymentHash)?.status).toBe("Failed");
    expect(rsvp(env, rb.id).state).toBe("checked_in");

    expect(hold(env, c.plan.holdId).state).toBe("settled");
    expect(rsvp(env, rc.id).state).toBe("kept");

    expect(rep.summary).toMatchObject({ rebuilt: 3, changed: 3, unreadable: 0, message: "Rebuilt 3 holds from node state" });
    const stored = JSON.parse(systemState(env, "last_reconciliation")!);
    expect(stored).toMatchObject({ at: env.clock.now(), rebuilt: 3, changed: 3, message: "Rebuilt 3 holds from node state" });
    expect(systemState(env, "payments_paused")).toBe("0");
    const auditRow = env.ctx.db
      .prepare("SELECT * FROM audit_log WHERE entity = 'system' AND entity_id = 'reconciliation' AND action = 'reconciled'")
      .get() as { detail: string } | undefined;
    expect(JSON.parse(auditRow!.detail).message).toBe("Rebuilt 3 holds from node state");
  });

  it("retries a settle that never reached the node", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan } = await lockAndPay(env, r.id);
    env.sim.faults.set("host", { unreachable: true });
    await requestSettle(env.ctx, plan.holdId, "worker");
    env.sim.faults.delete("host");
    expect(hold(env, plan.holdId).state).toBe("settle_requested");
    await runReconcile(env.ctx);
    expect(hold(env, plan.holdId).state).toBe("settled");
  });

  it("cancels a checked-in RSVP's hold that is still held", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan, payer } = await lockAndPay(env, r.id);
    // A check-in row exists but the hold never moved (the state a partial write would leave).
    env.ctx.db
      .prepare("INSERT INTO checkins (id, rsvp_id, method, at, payload) VALUES ('c1', ?, 'name', ?, '')")
      .run(r.id, env.clock.now());
    env.ctx.db.prepare("UPDATE rsvps SET state = 'checked_in' WHERE id = ?").run(r.id);
    expect(hold(env, plan.holdId).state).toBe("held");

    const rep = await runReconcile(env.ctx);
    expect(rep.summary?.checkinCancels).toBe(1);
    const h = hold(env, plan.holdId);
    expect(h.state).toBe("cancelled");
    expect(h.cancel_reason).toBe("check_in");
    expect(env.sim.payerPayment(payer, plan.paymentHash)?.status).toBe("Failed");
  });

  it("maps an invoice the guest never paid and that expired to failed", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const plan = await lockOnly(env, r.id);
    env.clock.advance(hold(env, plan.holdId).invoice_expiry_s * 1000 + 1);
    await runReconcile(env.ctx);
    expect(hold(env, plan.holdId).state).toBe("failed");
    expect(rsvp(env, r.id).state).toBe("reserved");
  });

  it("pauses payments while the hub is unreachable and retries with backoff until it answers", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan } = await lockAndPay(env, r.id, { observe: false });
    env.sim.faults.set("hub", { unreachable: true });

    const delays: number[] = [];
    const pausedDuringWait: (string | null)[] = [];
    const rep = await reconcileUntilReachable(env.ctx, {
      baseDelayMs: 1_000,
      maxDelayMs: 8_000,
      sleep: async (ms) => {
        delays.push(ms);
        pausedDuringWait.push(systemState(env, "payments_paused"));
        env.clock.advance(ms);
        if (delays.length === 5) env.sim.faults.delete("hub");
      },
    });
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 8_000]);
    expect(pausedDuringWait.every((p) => p === "1")).toBe(true);
    expect(rep.hubReachable).toBe(true);
    expect(rep.summary?.message).toBe("Rebuilt 1 hold from node state");
    expect(systemState(env, "payments_paused")).toBe("0");
    expect(hold(env, plan.holdId).state).toBe("held");
  });

  it("stops retrying when asked to shut down", async () => {
    const env = makeTestEnv();
    env.sim.faults.set("hub", { unreachable: true });
    const abort = new AbortController();
    const rep = await reconcileUntilReachable(env.ctx, {
      signal: abort.signal,
      sleep: async () => {
        abort.abort();
      },
    });
    expect(rep.hubReachable).toBe(false);
    expect(systemState(env, "payments_paused")).toBe("1");
  });

  it("re-arms the guard from the expiry the hub reports, not the planned one", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const plan = await lockOnly(env, r.id);
    // The guest pays 20 minutes after the invoice was issued, so X is 20 minutes later than planned.
    env.clock.advance(20 * 60_000);
    const payer = env.sim.addPayer();
    env.sim.pay(payer, plan.invoice, plan.tlcExpiryLimitMs);
    await runReconcile(env.ctx);
    const h = hold(env, plan.holdId);
    expect(h.state).toBe("held");
    expect(h.tlc_expiry).toBe(env.sim.tlcExpiry(plan.paymentHash));
    // onReceived never trusts an expiry later than planned + 1 min, so the guard stays conservative.
    expect(h.guard_at).toBe(Math.min(h.tlc_expiry!, h.expected_tlc_expiry + 60_000) - 191 * 60_000);
    expect(h.guard_at! - ev.ends_at).toBeGreaterThan(HOUR);
  });
});
