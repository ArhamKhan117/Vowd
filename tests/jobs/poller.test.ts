import { describe, expect, it } from "vitest";
import { runPoller, STEADY_INTERVAL_MS, type PollerState } from "@/lib/server/jobs/poller";
import { markPaymentSent, STUCK_PAYMENT_MS } from "@/lib/server/services/holds";
import { makeTestEnv, seedEvent, seedHost, seedRsvp } from "../helpers/ctx";
import { hold, lockAndPay, lockOnly, rsvp } from "./helpers";

function freshState(): PollerState {
  return { backoff: new Map() };
}

describe("hold poller", () => {
  it("converges under HTTP 429 from the host node, backing off between attempts", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan } = await lockAndPay(env, r.id, { observe: false });
    env.sim.faults.set("host", { http429Count: 3 });
    const state = freshState();

    const getInvoiceCalls = () => env.sim.calls.filter((c) => c.node === "host" && c.method === "get_invoice").length;
    const before = getInvoiceCalls();
    const notes: string[] = [];
    let runs = 0;
    while (hold(env, plan.holdId).state !== "held" && runs < 40) {
      const rep = await runPoller(env.ctx, { state });
      notes.push(...rep.notes);
      env.clock.advance(2_000);
      runs++;
    }
    expect(hold(env, plan.holdId).state).toBe("held");
    expect(rsvp(env, r.id).state).toBe("held");
    expect(env.sim.faults.get("host")?.http429Count).toBe(0);
    // Three rate-limited reads plus the successful one, spread out by growing backoff (2 s, 4 s,
    // 8 s), so it took more runs than reads.
    expect(getInvoiceCalls() - before).toBe(4);
    expect(runs).toBeGreaterThan(4);
    expect(notes.filter((n) => n.includes("rate limited (429)"))).toHaveLength(3);
    expect(state.backoff.size).toBe(0);
  });

  it("cancels a stuck payment (sent over 120 s ago, invoice still Open) with reason stuck_payment", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const plan = await lockOnly(env, r.id);
    markPaymentSent(env.ctx, r.id, plan.paymentHash, "system");

    env.clock.advance(STUCK_PAYMENT_MS);
    await runPoller(env.ctx, { state: freshState() });
    expect(hold(env, plan.holdId).state).toBe("invoice_open");

    env.clock.advance(1);
    await runPoller(env.ctx, { state: freshState() });
    const h = hold(env, plan.holdId);
    expect(h.state).toBe("cancelled");
    expect(h.cancel_reason).toBe("stuck_payment");
    // The guest may lock again with a fresh hash.
    expect(rsvp(env, r.id).state).toBe("reserved");
  });

  it("polls steady held holds every 30 s, spread evenly across runs", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env, { live_hold_cap: 200 }), { capacity: 30 });
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) {
      const r = seedRsvp(env, ev);
      ids.push((await lockAndPay(env, r.id)).plan.holdId);
    }
    const state = freshState();
    const reads = () => env.sim.calls.filter((c) => c.node === "host" && c.method === "get_invoice").length;

    // Just observed: nothing is due yet.
    let before = reads();
    await runPoller(env.ctx, { state });
    expect(reads() - before).toBe(0);

    env.clock.advance(STEADY_INTERVAL_MS);
    const perRun: number[] = [];
    for (let i = 0; i < 15; i++) {
      before = reads();
      await runPoller(env.ctx, { state, cadenceMs: 2_000 });
      perRun.push(reads() - before);
      env.clock.advance(2_000);
    }
    // 30 holds over 15 runs: two per run, never a burst of all 30.
    expect(perRun.every((n) => n === 2)).toBe(true);
    const lastRead = ids.map((id) => hold(env, id).invoice_status_at!);
    expect(new Set(lastRead).size).toBe(15);
  });

  it("polls an idle unpaid invoice at the steady rate, not every run", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    await lockOnly(env, r.id);
    const state = freshState();
    const reads = () => env.sim.calls.filter((c) => c.node === "host" && c.method === "get_invoice").length;

    await runPoller(env.ctx, { state }); // fresh invoice: polled
    env.clock.advance(6 * 60_000);
    await runPoller(env.ctx, { state }); // idle and last read long ago: polled
    const before = reads();
    for (let i = 0; i < 10; i++) {
      env.clock.advance(2_000);
      await runPoller(env.ctx, { state });
    }
    expect(reads() - before).toBe(0);
    env.clock.advance(STEADY_INTERVAL_MS);
    await runPoller(env.ctx, { state });
    expect(reads() - before).toBe(1);
  });

  it("backs off when the receiving node is unreachable and recovers when it returns", async () => {
    const env = makeTestEnv();
    const host = seedHost(env);
    const ev = seedEvent(env, host);
    const r = seedRsvp(env, ev);
    const { plan } = await lockAndPay(env, r.id, { observe: false });
    env.sim.faults.set("host", { unreachable: true });
    const state = freshState();
    const rep = await runPoller(env.ctx, { state });
    expect(rep.errors).toBe(1);
    expect(state.backoff.get(`host:${host.id}`)).toMatchObject({ failures: 1 });
    const deferred = await runPoller(env.ctx, { state });
    expect(deferred.examined).toBe(0);
    env.sim.faults.delete("host");
    env.clock.advance(2_000);
    await runPoller(env.ctx, { state });
    expect(hold(env, plan.holdId).state).toBe("held");
  });
});
