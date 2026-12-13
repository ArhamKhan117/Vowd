import { describe, expect, it } from "vitest";
import { runSandbox, SANDBOX_HOLD_MS } from "@/lib/server/jobs/sandbox";
import { runSettlement } from "@/lib/server/jobs/settle";
import { listReceipts } from "@/lib/server/services/receipts";
import { makeTestEnv, seedEvent, seedHost, seedRsvp } from "../helpers/ctx";
import { advanceTo, hold, lockAndPay, rsvp } from "./helpers";

describe("judge sandbox", () => {
  it("cancels each held hold 2 h after it was received and never settles it", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { hold_profile: "judge_sandbox" });
    const first = seedRsvp(env, ev);
    const second = seedRsvp(env, ev);
    const a = await lockAndPay(env, first.id);
    env.clock.advance(30 * 60_000);
    const b = await lockAndPay(env, second.id);
    const receivedA = hold(env, a.plan.holdId).received_at!;

    advanceTo(env, receivedA + SANDBOX_HOLD_MS - 1);
    await runSandbox(env.ctx);
    expect(hold(env, a.plan.holdId).state).toBe("held");

    advanceTo(env, receivedA + SANDBOX_HOLD_MS);
    const rep = await runSandbox(env.ctx);
    expect(rep.changed).toBe(1);
    expect(hold(env, a.plan.holdId)).toMatchObject({ state: "cancelled", cancel_reason: "judge_sandbox" });
    expect(rsvp(env, first.id).state).toBe("returned");
    expect(env.sim.payerPayment(a.payer, a.plan.paymentHash)?.status).toBe("Failed");
    expect(hold(env, b.plan.holdId).state).toBe("held");

    // Even past end plus grace the settlement job leaves sandbox holds alone.
    advanceTo(env, ev.ends_at + ev.grace_minutes * 60_000);
    await runSettlement(env.ctx);
    expect(hold(env, b.plan.holdId).state).toBe("held");
    await runSandbox(env.ctx);
    expect(hold(env, b.plan.holdId)).toMatchObject({ state: "cancelled", cancel_reason: "judge_sandbox" });
    expect(listReceipts(env.ctx, ev.id).map((l) => [l.outcome, JSON.parse(l.body).method])).toEqual([
      ["returned", "judge_sandbox"],
      ["returned", "judge_sandbox"],
    ]);
    expect(env.sim.receiverBalance("host")).toBe(100n * 100_000_000n);
  });

  it("ignores holds of standard events", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan } = await lockAndPay(env, r.id);
    env.clock.advance(SANDBOX_HOLD_MS + 1);
    await runSandbox(env.ctx);
    expect(hold(env, plan.holdId).state).toBe("held");
  });
});
