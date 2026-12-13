import { describe, expect, it } from "vitest";
import { DEADLINE_ALARM, FAILBACK_ALARM, runGuard } from "@/lib/server/jobs/guard";
import { runPoller } from "@/lib/server/jobs/poller";
import { recordCheckin } from "@/lib/server/services/holds";
import { listReceipts } from "@/lib/server/services/receipts";
import { makeTestEnv, seedEvent, seedHost, seedRsvp } from "../helpers/ctx";
import { advanceTo, alarms, hold, lockAndPay, rsvp } from "./helpers";

describe("deadline guard", () => {
  it("fires at guard_at and returns the hold (rsvp returned, receipt returned)", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan, payer } = await lockAndPay(env, r.id);
    const h = hold(env, plan.holdId);
    expect(h.state).toBe("held");
    expect(h.guard_at).not.toBeNull();

    advanceTo(env, h.guard_at! - 1);
    const early = await runGuard(env.ctx);
    expect(early.changed).toBe(0);
    expect(hold(env, plan.holdId).state).toBe("held");

    advanceTo(env, h.guard_at!);
    const rep = await runGuard(env.ctx);
    expect(rep.changed).toBe(1);
    const after = hold(env, plan.holdId);
    expect(after.state).toBe("cancelled");
    expect(after.cancel_reason).toBe("guard");
    expect(rsvp(env, r.id).state).toBe("returned");
    const log = listReceipts(env.ctx, ev.id);
    expect(log.map((l) => l.outcome)).toEqual(["returned"]);
    expect(JSON.parse(log[0]!.body).method).toBe("guard");
    // The guest's payment failed back: nothing moved.
    expect(env.sim.payerPayment(payer, plan.paymentHash)?.status).toBe("Failed");
  });

  it("raises a warn alarm before the guard, then clears it when the guard returns the hold", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan } = await lockAndPay(env, r.id);
    const h = hold(env, plan.holdId);
    expect(h.alarm_at).toBe(h.guard_at! - 60 * 60_000);

    advanceTo(env, h.alarm_at! - 1);
    await runGuard(env.ctx);
    expect(alarms(env, "hold")).toHaveLength(0);

    advanceTo(env, h.alarm_at!);
    await runGuard(env.ctx);
    const raised = alarms(env, "hold");
    expect(raised).toHaveLength(1);
    expect(raised[0]).toMatchObject({ scope_id: plan.holdId, level: "warn", message: DEADLINE_ALARM, cleared_at: null });
    expect(hold(env, plan.holdId).state).toBe("held");

    // Re-running does not duplicate the alarm.
    await runGuard(env.ctx);
    expect(alarms(env, "hold")).toHaveLength(1);

    advanceTo(env, h.guard_at!);
    await runGuard(env.ctx);
    expect(hold(env, plan.holdId).state).toBe("cancelled");
    expect(alarms(env, "hold")[0]!.cleared_at).not.toBeNull();
  });

  it("goes critical when the guard cancel fails, and the poller completes it once the node is back", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan } = await lockAndPay(env, r.id);
    const h = hold(env, plan.holdId);
    advanceTo(env, h.alarm_at!);
    await runGuard(env.ctx);

    env.sim.faults.set("host", { unreachable: true });
    advanceTo(env, h.guard_at!);
    const rep = await runGuard(env.ctx);
    expect(rep.errors).toBe(1);
    expect(hold(env, plan.holdId).state).toBe("cancel_requested");
    const open = alarms(env, "hold").filter((a) => a.cleared_at === null);
    expect(open).toEqual([expect.objectContaining({ level: "critical", message: DEADLINE_ALARM })]);

    // A later warn pass never downgrades the critical.
    await runGuard(env.ctx);
    expect(alarms(env, "hold").find((a) => a.message === DEADLINE_ALARM)!.level).toBe("critical");

    env.sim.faults.delete("host");
    await runPoller(env.ctx);
    expect(hold(env, plan.holdId).state).toBe("cancelled");
    expect(rsvp(env, r.id).state).toBe("returned");
    expect(alarms(env, "hold").every((a) => a.cleared_at !== null)).toBe(true);
  });

  it("raises a critical alarm for a cancel still unconfirmed within 10 minutes of fail-back", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan } = await lockAndPay(env, r.id);
    env.sim.faults.set("host", { unreachable: true });
    recordCheckin(env.ctx, { rsvpId: r.id, method: "door_scan" }, "door:test");
    const h = hold(env, plan.holdId);
    expect(h.state).toBe("cancel_requested");

    advanceTo(env, h.fail_back_at! - 10 * 60_000 - 1);
    await runGuard(env.ctx);
    expect(alarms(env, "hold").filter((a) => a.message === FAILBACK_ALARM)).toHaveLength(0);

    advanceTo(env, h.fail_back_at! - 10 * 60_000);
    await runGuard(env.ctx);
    expect(alarms(env, "hold").filter((a) => a.message === FAILBACK_ALARM)).toEqual([
      expect.objectContaining({ level: "critical", scope_id: plan.holdId, cleared_at: null }),
    ]);

    // Once the cancel lands, the guard clears the alarm.
    env.sim.faults.delete("host");
    await runPoller(env.ctx);
    expect(hold(env, plan.holdId).state).toBe("cancelled");
    await runGuard(env.ctx);
    expect(alarms(env, "hold").find((a) => a.message === FAILBACK_ALARM)!.cleared_at).not.toBeNull();
  });

  it("cancels an invoice still open at its expected guard time", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan } = await lockAndPay(env, r.id, { observe: false });
    // The poller never saw it Received (for example the host node was down all along).
    const h = hold(env, plan.holdId);
    expect(h.state).toBe("invoice_open");
    advanceTo(env, h.expected_tlc_expiry - 191 * 60_000);
    await runGuard(env.ctx);
    expect(hold(env, plan.holdId).state).toBe("cancelled");
  });
});
