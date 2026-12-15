import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createFiberGateway } from "@/lib/server/context";
import { FiberRpcError, type FiberTransport } from "@/lib/server/fiber/rpc";
import type { PaymentResult, SendPaymentParams } from "@/lib/server/fiber/types";
import { forfeitRecords, KEYSEND_RETRY_MAX_MS, KEYSEND_UNKNOWN_ALARM, runForwarder, UNKNOWN_OUTCOME_ALARM_MS, utf8Hex } from "@/lib/server/jobs/forwarder";
import { requestSettle } from "@/lib/server/services/holds";
import { CKB, HOUR, makeTestEnv, seedEvent, seedHost, seedRsvp, type TestEnv } from "../helpers/ctx";
import { alarms, hold, lockAndPay } from "./helpers";

/** Hub transport over the simulator that can lose a response, fail or reject a send, and list payments. */
class HubHarness implements FiberTransport {
  readonly name = "hub-harness";
  sends: SendPaymentParams[] = [];
  loseNextResponse = false;
  failNext = false;
  rejectNext = false;
  supportsListPayments = false;
  private readonly seen: (PaymentResult & { custom_records?: Record<string, string> })[] = [];
  constructor(private readonly inner: FiberTransport) {}

  async call<T>(method: string, params: unknown[] = [], opts?: { priority?: "high" | "normal"; timeoutMs?: number }): Promise<T> {
    if (method === "send_payment") {
      const p = params[0] as SendPaymentParams;
      this.sends.push(p);
      if (this.rejectNext) {
        this.rejectNext = false;
        throw new FiberRpcError(method, "Failed to build route: no path found", -32000, 200);
      }
      if (this.failNext) {
        this.failNext = false;
        const failed = { payment_hash: `0x${randomBytes(32).toString("hex")}`, status: "Failed", created_at: "0x0", last_updated_at: "0x0", fee: "0x0", failed_error: "TemporaryChannelFailure" } as const;
        this.seen.push({ ...failed, custom_records: p.custom_records });
        return failed as T;
      }
      const res = await this.inner.call<PaymentResult>(method, params, opts);
      this.seen.push({ ...res, custom_records: p.custom_records });
      if (this.loseNextResponse) {
        this.loseNextResponse = false;
        throw new FiberRpcError(method, "unreachable (TimeoutError)");
      }
      return res as T;
    }
    if (method === "list_payments") {
      if (!this.supportsListPayments) throw new FiberRpcError(method, "method not found", -32601, 200);
      return { payments: [...this.seen], last_cursor: null } as T;
    }
    return this.inner.call<T>(method, params, opts);
  }
}

function fallbackEnv(): { env: TestEnv; hub: HubHarness } {
  const env = makeTestEnv();
  const hub = new HubHarness(env.sim.transport("hub"));
  env.ctx.fiber = createFiberGateway({
    mode: "sim",
    hubTransport: hub,
    makeReceiverTransport: () => env.sim.transport("host"),
    hubTlcExpiryDeltaMs: 4 * HOUR,
  });
  return { env, hub };
}

async function settledForfeit(env: TestEnv, over: Parameters<typeof seedHost>[1] = {}, eventOver: Parameters<typeof seedEvent>[2] = {}) {
  const host = seedHost(env, { mode: "fallback", hub_channel_outpoint: null, ...over });
  const ev = seedEvent(env, host, eventOver);
  const r = seedRsvp(env, ev);
  const { plan } = await lockAndPay(env, r.id);
  expect(hold(env, plan.holdId).receiver).toBe("hub");
  const s = await requestSettle(env.ctx, plan.holdId, "worker");
  expect(s.hold.state).toBe("settled");
  return { host, ev, rsvp: r, plan };
}

function keysends(env: TestEnv) {
  return env.ctx.db.prepare("SELECT * FROM keysends ORDER BY created_at").all() as {
    id: string;
    payment_hash: string | null;
    state: string;
    attempts: number;
    last_error: string | null;
    source_hold_id: string;
    target_pubkey: string;
    amount_shannons: string;
  }[];
}

describe("fallback forwarder", () => {
  it("forwards a settled forfeit to the host node once, with the receipt in custom_records", async () => {
    const { env, hub } = fallbackEnv();
    const { ev, rsvp, plan } = await settledForfeit(env);
    const hostBefore = env.sim.receiverBalance("host");

    const rep = await runForwarder(env.ctx);
    expect(rep.errors).toBe(0);
    const [k] = keysends(env);
    expect(k).toMatchObject({ state: "succeeded", attempts: 1, source_hold_id: plan.holdId, target_pubkey: env.hostNodePubkey, amount_shannons: String(100n * CKB) });
    expect(k!.payment_hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(env.sim.receiverBalance("host")).toBe(hostBefore + 100n * CKB);
    expect(hub.sends).toHaveLength(1);
    expect(hub.sends[0]).toMatchObject({ target_pubkey: env.hostNodePubkey, amount: `0x${(100n * CKB).toString(16)}`, keysend: true });
    // fnn rejects a caller-chosen payment hash on keysend, so none is sent.
    expect(hub.sends[0]!.payment_hash).toBeUndefined();
    expect(hub.sends[0]!.custom_records).toEqual({ "0x1": utf8Hex(ev.id), "0x2": plan.paymentHash, "0x3": utf8Hex(rsvp.ticket_id) });
    expect(JSON.stringify(forfeitRecords({ event_id: ev.id, hold_hash: plan.paymentHash, ticket_id: rsvp.ticket_id })).length).toBeLessThan(2048);

    await runForwarder(env.ctx);
    env.clock.advance(KEYSEND_RETRY_MAX_MS);
    await runForwarder(env.ctx);
    expect(keysends(env)).toHaveLength(1);
    expect(hub.sends).toHaveLength(1);
  });

  it("never sends a second keysend after a timeout, and recovers the outcome from the hub", async () => {
    const { env, hub } = fallbackEnv();
    const { plan } = await settledForfeit(env);
    const hostBefore = env.sim.receiverBalance("host");
    hub.loseNextResponse = true;

    await runForwarder(env.ctx);
    let [k] = keysends(env);
    expect(k).toMatchObject({ state: "sent", payment_hash: null, attempts: 1 });
    expect(k!.last_error).toMatch(/^outcome unknown/);
    // The payment did go through; only its response was lost.
    expect(env.sim.receiverBalance("host")).toBe(hostBefore + 100n * CKB);

    for (let i = 0; i < 4; i++) {
      env.clock.advance(KEYSEND_RETRY_MAX_MS);
      await runForwarder(env.ctx);
    }
    expect(hub.sends).toHaveLength(1);
    expect(env.sim.receiverBalance("host")).toBe(hostBefore + 100n * CKB);
    expect(keysends(env)[0]!.state).toBe("sent");
    // Unaccounted for long enough: a human is asked to look before anything is resent.
    expect(UNKNOWN_OUTCOME_ALARM_MS).toBeLessThanOrEqual(4 * KEYSEND_RETRY_MAX_MS);
    expect(alarms(env, "hold")).toEqual([expect.objectContaining({ scope_id: plan.holdId, level: "critical", message: KEYSEND_UNKNOWN_ALARM })]);

    // Once the hub can list payments, the lost attempt is found by its receipt and completed.
    hub.supportsListPayments = true;
    await runForwarder(env.ctx);
    [k] = keysends(env);
    expect(k).toMatchObject({ state: "succeeded", attempts: 1 });
    expect(k!.payment_hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(hub.sends).toHaveLength(1);
    expect(alarms(env, "hold")[0]!.cleared_at).not.toBeNull();
  });

  it("retries only after the hub reports the keysend Failed or rejects it outright", async () => {
    const { env, hub } = fallbackEnv();
    await settledForfeit(env);
    const hostBefore = env.sim.receiverBalance("host");

    hub.rejectNext = true;
    await runForwarder(env.ctx);
    expect(keysends(env)[0]).toMatchObject({ state: "pending", attempts: 1 });
    expect(keysends(env)[0]!.last_error).toContain("no path found");

    // Waits out its backoff.
    await runForwarder(env.ctx);
    expect(hub.sends).toHaveLength(1);

    env.clock.advance(KEYSEND_RETRY_MAX_MS);
    hub.failNext = true;
    await runForwarder(env.ctx);
    expect(keysends(env)[0]).toMatchObject({ state: "pending", attempts: 2 });
    expect(keysends(env)[0]!.last_error).toContain("TemporaryChannelFailure");

    env.clock.advance(KEYSEND_RETRY_MAX_MS);
    await runForwarder(env.ctx);
    expect(keysends(env)[0]).toMatchObject({ state: "succeeded", attempts: 3 });
    expect(hub.sends).toHaveLength(3);
    expect(env.sim.receiverBalance("host")).toBe(hostBefore + 100n * CKB);
  });

  it("adopts an earlier attempt that is still alive instead of sending again", async () => {
    const { env, hub } = fallbackEnv();
    await settledForfeit(env);
    hub.supportsListPayments = true;
    hub.loseNextResponse = true;
    await runForwarder(env.ctx);
    // An operator reset the row to pending; the forwarder still finds the live payment first.
    env.ctx.db.prepare("UPDATE keysends SET state = 'pending'").run();
    env.clock.advance(KEYSEND_RETRY_MAX_MS);
    await runForwarder(env.ctx);
    expect(keysends(env)[0]!.state).toBe("succeeded");
    expect(hub.sends).toHaveLength(1);
  });

  it("leaves the forfeit recorded when the host has no node, or the destination is charity", async () => {
    const { env, hub } = fallbackEnv();
    const noNode = await settledForfeit(env, { node_pubkey: null });
    const charity = await settledForfeit(env, {}, { forfeit_destination: "charity" });
    await runForwarder(env.ctx);
    await runForwarder(env.ctx);
    expect(keysends(env)).toHaveLength(0);
    expect(hub.sends).toHaveLength(0);
    const notes = env.ctx.db.prepare("SELECT entity_id, action FROM audit_log WHERE action LIKE 'forfeit_retained%' ORDER BY id").all();
    expect(notes).toEqual([
      { entity_id: noNode.plan.holdId, action: "forfeit_retained_no_host_node" },
      { entity_id: charity.plan.holdId, action: "forfeit_retained_charity" },
    ]);
  });

  it("does not forward holds the host's own node received (custody-free mode)", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const { plan } = await lockAndPay(env, r.id);
    await requestSettle(env.ctx, plan.holdId, "worker");
    expect(hold(env, plan.holdId)).toMatchObject({ state: "settled", receiver: "host" });
    await runForwarder(env.ctx);
    expect(keysends(env)).toHaveLength(0);
  });
});
