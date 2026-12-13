import { describe, expect, it } from "vitest";
import { runGuard } from "@/lib/server/jobs/guard";
import { getHold, markPaymentSent, observeHold, startLock } from "@/lib/server/services/holds";
import { makeTestEnv, seedEvent, seedHost, seedRsvp } from "../helpers/ctx";

describe("guard: holds left on a cancelled event", () => {
  it("releases them on the next run when the process stopped mid-cancel", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const res = await startLock(env.ctx, r.id, "system");
    if (!res.ok || !("plan" in res)) throw new Error("lock failed");
    const payer = env.sim.addPayer();
    env.sim.pay(payer, res.plan.invoice, res.plan.tlcExpiryLimitMs);
    markPaymentSent(env.ctx, r.id, res.plan.paymentHash, "system");
    await observeHold(env.ctx, res.plan.holdId, "worker");
    // The event was marked cancelled, then the process died before any cancel was sent.
    env.ctx.db.prepare("UPDATE events SET status = 'cancelled' WHERE id = ?").run(ev.id);
    const report = await runGuard(env.ctx);
    expect(report.changed).toBeGreaterThanOrEqual(1);
    expect(getHold(env.ctx, res.plan.holdId)!.state).toBe("cancelled");
    expect(env.sim.payerPayment(payer, res.plan.paymentHash)?.status).toBe("Failed");
    const rsvp = env.ctx.db.prepare("SELECT state FROM rsvps WHERE id = ?").get(r.id) as { state: string };
    expect(rsvp.state).toBe("cancelled");
  });
});
