import { describe, expect, it } from "vitest";
import type { RecordTx, Treasury } from "@/lib/server/ckb/treasury";
import {
  GIFT_FAILED_ALARM,
  LOW_BALANCE_ALARM,
  MAX_TRANSFER_ATTEMPTS,
  RESEND_AFTER_MS,
  RETRY_MAX_MS,
  runTreasuryBalance,
  runTreasuryFunder,
} from "@/lib/server/jobs/treasury";
import { randomId } from "@/lib/server/crypto";
import { CKB, makeTestEnv, type TestEnv } from "../helpers/ctx";
import { alarms, systemState } from "./helpers";

type TxStatus = Awaited<ReturnType<Treasury["txStatus"]>>;

class FakeTreasury implements Treasury {
  /** Transactions built and signed (each a separate payment if it lands). */
  sends: { to: string; amount: bigint }[] = [];
  /** Broadcasts of recorded bytes. */
  resent: string[] = [];
  failNext = 0;
  /** The next broadcast fails after the transaction was signed and recorded (for example a timeout). */
  broadcastFailNext = 0;
  live = true;
  status: TxStatus = "pending";
  bal = 100_000n * CKB;
  async address() {
    return "ckt1qtreasury";
  }
  async balance() {
    return this.bal;
  }
  async send(to: string, amount: bigint, record?: RecordTx) {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("Insufficient CKB: need more inputs");
    }
    this.sends.push({ to, amount });
    const txHash = `0x${String(this.sends.length).padStart(64, "0")}`;
    record?.({ txHash, rawTx: `0xraw${this.sends.length}` });
    if (this.broadcastFailNext > 0) {
      this.broadcastFailNext--;
      throw new Error("request timed out");
    }
    return txHash;
  }
  async resend(rawTx: string) {
    this.resent.push(rawTx);
  }
  async inputsLive() {
    return this.live;
  }
  async txStatus() {
    return this.status;
  }
  gifts: { to: string; amount: bigint; udt?: bigint }[] = [];
  udtStock = 1_000n * CKB;
  async sendGift(to: string, amount: bigint, udt?: { amount: bigint }, record?: RecordTx) {
    if (udt && udt.amount > this.udtStock) throw new Error("treasury has too little of the stablecoin for this gift");
    const hash = await this.send(to, amount, record);
    this.gifts.push({ to, amount, udt: udt?.amount });
    if (udt) this.udtStock -= udt.amount;
    return hash;
  }
  async udtBalance() {
    return this.udtStock;
  }
}

function seedTransfer(env: TestEnv): { transferId: string; nodeId: string } {
  const now = env.clock.now();
  const nodeId = randomId();
  env.ctx.db
    .prepare(
      `INSERT INTO guest_nodes (id, node_pubkey, ckb_address, state, created_at, updated_at) VALUES (?, ?, 'ckt1qguest', 'new', ?, ?)`,
    )
    .run(nodeId, `02${randomId(16)}`, now, now);
  const transferId = randomId();
  env.ctx.db
    .prepare(
      `INSERT INTO treasury_transfers (id, guest_node_id, amount_shannons, state, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)`,
    )
    .run(transferId, nodeId, String(600n * CKB), now, now);
  return { transferId, nodeId };
}

function transfer(env: TestEnv, id: string) {
  return env.ctx.db.prepare("SELECT * FROM treasury_transfers WHERE id = ?").get(id) as {
    state: string;
    tx_hash: string | null;
    raw_tx: string | null;
    attempts: number;
    last_error: string | null;
  };
}

function guestNode(env: TestEnv, id: string) {
  return env.ctx.db.prepare("SELECT * FROM guest_nodes WHERE id = ?").get(id) as {
    state: string;
    funding_tx_hash: string | null;
    funded_at: number | null;
  };
}

describe("treasury funder", () => {
  it("sends the gift, records the hash, and marks the wallet funded once committed", async () => {
    const env = makeTestEnv();
    const t = new FakeTreasury();
    const { transferId, nodeId } = seedTransfer(env);

    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    expect(t.sends).toEqual([{ to: "ckt1qguest", amount: 600n * CKB }]);
    const sent = transfer(env, transferId);
    expect(sent.state).toBe("sent");
    expect(sent.tx_hash).toMatch(/^0x0+1$/);
    expect(guestNode(env, nodeId)).toMatchObject({ state: "funding", funding_tx_hash: sent.tx_hash });

    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    expect(transfer(env, transferId).state).toBe("sent");

    t.status = "committed";
    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    expect(transfer(env, transferId).state).toBe("committed");
    expect(guestNode(env, nodeId)).toMatchObject({ state: "funded", funded_at: env.clock.now() });
    expect(t.sends).toHaveLength(1);
  });

  it("retries a failed send with backoff and succeeds", async () => {
    const env = makeTestEnv();
    const t = new FakeTreasury();
    t.failNext = 2;
    const { transferId } = seedTransfer(env);

    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    expect(transfer(env, transferId)).toMatchObject({ state: "pending", attempts: 1, last_error: "Insufficient CKB: need more inputs" });
    // Inside the backoff window nothing is tried.
    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    expect(transfer(env, transferId).attempts).toBe(1);

    env.clock.advance(15_000);
    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    expect(transfer(env, transferId).attempts).toBe(2);
    env.clock.advance(30_000);
    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    expect(transfer(env, transferId)).toMatchObject({ state: "sent", attempts: 3 });
    expect(t.sends).toHaveLength(1);
  });

  it("gives up after 5 attempts: transfer failed, wallet failed, alarm raised", async () => {
    const env = makeTestEnv();
    const t = new FakeTreasury();
    t.failNext = 99;
    const { transferId, nodeId } = seedTransfer(env);
    for (let i = 0; i < MAX_TRANSFER_ATTEMPTS + 2; i++) {
      await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
      env.clock.advance(RETRY_MAX_MS);
    }
    expect(transfer(env, transferId)).toMatchObject({ state: "failed", attempts: MAX_TRANSFER_ATTEMPTS });
    expect(guestNode(env, nodeId).state).toBe("failed");
    expect(alarms(env, "treasury")).toEqual([expect.objectContaining({ scope_id: transferId, level: "critical", message: GIFT_FAILED_ALARM })]);
  });

  it("builds a new transaction only once the rejected one can never land (an input spent elsewhere)", async () => {
    const env = makeTestEnv();
    const t = new FakeTreasury();
    const { transferId } = seedTransfer(env);
    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    expect(transfer(env, transferId)).toMatchObject({ state: "sent", raw_tx: "0xraw1" });
    t.status = "rejected";
    t.live = false;
    env.clock.advance(RESEND_AFTER_MS);
    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    expect(transfer(env, transferId)).toMatchObject({ state: "pending", raw_tx: null, last_error: expect.stringContaining("an input was spent") });
    t.status = "pending";
    env.clock.advance(RETRY_MAX_MS);
    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    expect(transfer(env, transferId)).toMatchObject({ state: "sent", attempts: 2, raw_tx: "0xraw2" });
    expect(t.sends).toHaveLength(2);
  });

  it("a rejected transaction whose inputs are still live is broadcast again as the same bytes", async () => {
    const env = makeTestEnv();
    const t = new FakeTreasury();
    const { transferId } = seedTransfer(env);
    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    t.status = "rejected";
    // Not straight away: each rebroadcast waits RESEND_AFTER_MS.
    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    expect(t.resent).toEqual([]);
    env.clock.advance(RESEND_AFTER_MS);
    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    expect(t.resent).toEqual(["0xraw1"]);
    expect(t.sends).toHaveLength(1);
    expect(transfer(env, transferId)).toMatchObject({ state: "sent", tx_hash: expect.stringMatching(/^0x0+1$/) });
  });

  it("bytes the node keeps refusing while their inputs are live fail the gift with an alarm, never a second payment", async () => {
    const env = makeTestEnv();
    const t = new FakeTreasury();
    const { transferId, nodeId } = seedTransfer(env);
    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    t.status = "rejected";
    t.resend = async () => {
      throw new Error("PoolRejectedTransactionByMaxAncestorsCountLimit");
    };
    for (let i = 0; i < MAX_TRANSFER_ATTEMPTS + 2; i++) {
      env.clock.advance(RESEND_AFTER_MS);
      await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    }
    expect(transfer(env, transferId)).toMatchObject({ state: "failed", last_error: expect.stringContaining("rebroadcast refused") });
    expect(guestNode(env, nodeId).state).toBe("failed");
    expect(alarms(env, "treasury")).toEqual([expect.objectContaining({ scope_id: transferId, level: "critical", message: GIFT_FAILED_ALARM })]);
    expect(t.sends).toHaveLength(1);
  });

  it("review 7: a broadcast that throws after signing (timeout) is never paid again from other cells", async () => {
    const env = makeTestEnv();
    const t = new FakeTreasury();
    t.broadcastFailNext = 1;
    const { transferId, nodeId } = seedTransfer(env);
    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    // Recorded before the broadcast: the gift is 'sent' with its bytes, not back in the queue.
    expect(transfer(env, transferId)).toMatchObject({ state: "sent", raw_tx: "0xraw1", last_error: "request timed out" });
    expect(guestNode(env, nodeId).state).toBe("funding");
    // The node never saw it: after a while the same bytes go out again, never a second transaction.
    t.status = "unknown";
    for (let i = 0; i < 4; i++) {
      env.clock.advance(Math.max(RESEND_AFTER_MS, RETRY_MAX_MS));
      await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    }
    expect(t.sends).toHaveLength(1);
    expect(t.resent.length).toBeGreaterThan(0);
    expect(new Set(t.resent)).toEqual(new Set(["0xraw1"]));
    t.status = "committed";
    await runTreasuryFunder(env.ctx, { treasury: t, simulated: false });
    expect(transfer(env, transferId).state).toBe("committed");
    expect(t.sends).toHaveLength(1);
  });

  it("in sim mode commits immediately with a labelled fake hash and never touches the chain", async () => {
    const env = makeTestEnv();
    const t = new FakeTreasury();
    const { transferId, nodeId } = seedTransfer(env);
    await runTreasuryFunder(env.ctx, { treasury: t });
    const done = transfer(env, transferId);
    expect(done.state).toBe("committed");
    expect(done.tx_hash).toMatch(/^sim-/);
    expect(guestNode(env, nodeId)).toMatchObject({ state: "funded", funding_tx_hash: done.tx_hash });
    expect(t.sends).toHaveLength(0);
  });

  it("raises an alarm when gifts are waiting but no treasury is configured", async () => {
    const env = makeTestEnv();
    seedTransfer(env);
    await runTreasuryFunder(env.ctx, { treasury: null, simulated: false });
    expect(alarms(env, "treasury")).toHaveLength(1);
  });
});

describe("treasury balance", () => {
  it("records the balance and flags it low below TREASURY_FLOOR_CKB, clearing when refilled", async () => {
    const env = makeTestEnv();
    const t = new FakeTreasury();
    t.bal = 4_999n * CKB; // floor defaults to 5,000 CKB
    await runTreasuryBalance(env.ctx, { treasury: t, simulated: false });
    expect(systemState(env, "treasury_balance")).toBe(String(4_999n * CKB));
    expect(systemState(env, "treasury_low")).toBe("1");
    expect(systemState(env, "treasury_address")).toBe("ckt1qtreasury");
    expect(alarms(env, "treasury")).toEqual([expect.objectContaining({ level: "warn", message: LOW_BALANCE_ALARM, cleared_at: null })]);

    await runTreasuryBalance(env.ctx, { treasury: t, simulated: false });
    expect(alarms(env, "treasury")).toHaveLength(1);

    t.bal = 300_000n * CKB;
    await runTreasuryBalance(env.ctx, { treasury: t, simulated: false });
    expect(systemState(env, "treasury_low")).toBe("0");
    expect(alarms(env, "treasury")[0]!.cleared_at).not.toBeNull();
  });
});
