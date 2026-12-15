// Forwards money Vowd's watchtower settled from a closed guest channel to the guest's own address.
//
// fnn's watchtower settles a closed channel's share for the party it watches once Fiber's delay has
// passed, and pays that share to its own key (crates/fiber-lib/src/watchtower/actor.rs,
// build_settlement_tx). For Vowd's standalone watchtower that key is Vowd's, so this job finds each
// settlement in the watchtower's wallet, traces it back to the guest channel it came from (a
// recovery record, or else the hub's record of the closed channel, names the guest node by the
// channel's funding outpoint), and sends the net amount on to that guest's address. Runs only where the watchtower's key is configured
// (WATCHTOWER_KEY_FILE); the signed transaction is recorded before it is broadcast.
import type { Ctx } from "../context";
import { audit } from "../audit";
import { tx } from "../db";
import { outpointString } from "../fiber/node";
import type { RecordTx } from "../ckb/treasury";
import type { Channel } from "../fiber/types";
import { errMsg, newReport, type JobReport } from "./util";

export const WATCHTOWER_PAYOUTS_INTERVAL_MS = 5 * 60_000;
/** Below this a payout cell is not worth (or not able) to exist: a plain cell needs 61 CKB. */
export const MIN_PAYOUT_SHANNONS = 62n * 100_000_000n;

/** One transaction that touched the watchtower's wallet. */
export interface TowerTx {
  txHash: string;
  /** What the watchtower's wallet gained (negative when it only paid a fee or sent money on). */
  net: bigint;
  /** Funding outpoints (fnn's 0x + tx hash + LE u32 index form) this transaction traces back to. */
  fundingOutpoints: string[];
}

export interface TowerChain {
  recentTxs(): Promise<TowerTx[]>;
  send(toAddress: string, amount: bigint, record: RecordTx): Promise<string>;
  txStatus(txHash: string): Promise<"pending" | "proposed" | "committed" | "rejected" | "unknown">;
  resend(rawTx: string): Promise<void>;
}

interface PayoutRow {
  settle_tx_hash: string;
  guest_node_id: string | null;
  to_address: string | null;
  amount_shannons: string;
  state: "pending" | "sent" | "confirmed" | "skipped";
  raw_tx: string | null;
  payout_tx_hash: string | null;
  updated_at: number;
}

export async function runWatchtowerPayouts(ctx: Ctx, chain: TowerChain | null): Promise<JobReport> {
  const report = newReport("watchtower_payouts");
  if (!chain) return report;
  const now = () => ctx.clock.now();

  // 1. New settlements into the watchtower's wallet.
  let txs: TowerTx[] = [];
  try {
    txs = await chain.recentTxs();
  } catch (err) {
    report.errors++;
    report.notes.push(`scan failed: ${errMsg(err)}`);
  }
  const ownPayouts = new Set((ctx.db.prepare("SELECT payout_tx_hash FROM watchtower_payouts WHERE payout_tx_hash IS NOT NULL").all() as { payout_tx_hash: string }[]).map((r) => r.payout_tx_hash));
  // A settlement only ever comes from a closed channel, so the hub's list must include closed ones.
  const hubChannels = txs.some((t) => t.net > 0n && t.fundingOutpoints.length > 0) ? await ctx.fiber.hub.listChannels(undefined, { includeClosed: true }).catch(() => []) : [];
  const nodeByPubkey = ctx.db.prepare("SELECT id, ckb_address FROM guest_nodes WHERE node_pubkey = ?");
  const nodeById = ctx.db.prepare("SELECT id, ckb_address FROM guest_nodes WHERE id = ?");
  for (const t of txs) {
    if (ownPayouts.has(t.txHash)) continue;
    const seen = ctx.db.prepare("SELECT note FROM watchtower_payouts WHERE settle_tx_hash = ?").get(t.txHash) as { note: string | null } | undefined;
    // A settlement first read before its channel could be traced gets another look; others are final.
    if (seen && seen.note !== NOT_GUEST) continue;
    report.examined++;
    const skip = (note: string) =>
      ctx.db
        .prepare(
          `INSERT INTO watchtower_payouts (settle_tx_hash, amount_shannons, state, note, created_at, updated_at) VALUES (?, ?, 'skipped', ?, ?, ?)
           ON CONFLICT (settle_tx_hash) DO UPDATE SET note = excluded.note, updated_at = excluded.updated_at`,
        )
        .run(t.txHash, t.net.toString(), note, now(), now());
    if (t.net <= 0n) {
      skip("no money for a guest (a fee or a payout)");
      continue;
    }
    const match = matchGuestChannel(ctx, t, hubChannels, nodeByPubkey, nodeById);
    if (match === "unknown_wallet" || match === "ambiguous" || !match) {
      skip(match === "unknown_wallet" ? "channel of an unknown wallet" : match === "ambiguous" ? "traces to more than one guest channel" : NOT_GUEST);
      continue;
    }
    if (t.net < MIN_PAYOUT_SHANNONS) {
      skip("too small to forward as its own cell");
      continue;
    }
    ctx.db
      .prepare(
        `INSERT INTO watchtower_payouts (settle_tx_hash, channel_outpoint, guest_node_id, to_address, amount_shannons, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT (settle_tx_hash) DO UPDATE SET channel_outpoint = excluded.channel_outpoint, guest_node_id = excluded.guest_node_id,
           to_address = excluded.to_address, amount_shannons = excluded.amount_shannons, state = 'pending', note = NULL, updated_at = excluded.updated_at`,
      )
      .run(t.txHash, match.outpoint, match.node.id, match.node.ckb_address, t.net.toString(), now(), now());
    report.changed++;
  }

  // 2. Send pending payouts; confirm sent ones.
  const rows = ctx.db.prepare("SELECT * FROM watchtower_payouts WHERE state IN ('pending', 'sent') ORDER BY created_at").all() as PayoutRow[];
  for (const row of rows) {
    report.examined++;
    try {
      if (row.state === "pending" && !row.raw_tx) {
        await chain.send(row.to_address!, BigInt(row.amount_shannons), (signed) => {
          ctx.db
            .prepare("UPDATE watchtower_payouts SET raw_tx = ?, payout_tx_hash = ?, state = 'sent', updated_at = ? WHERE settle_tx_hash = ?")
            .run(signed.rawTx, signed.txHash, now(), row.settle_tx_hash);
        });
        report.changed++;
        continue;
      }
      if (!row.payout_tx_hash || !row.raw_tx) continue;
      const status = await chain.txStatus(row.payout_tx_hash);
      if (status === "committed") {
        tx(ctx.db, () => {
          ctx.db.prepare("UPDATE watchtower_payouts SET state = 'confirmed', updated_at = ? WHERE settle_tx_hash = ?").run(now(), row.settle_tx_hash);
          // The wallet has its money back: let it open a new channel with it (no new gift needed).
          ctx.db.prepare("UPDATE guest_nodes SET state = 'funded', updated_at = ? WHERE id = ? AND state = 'closed'").run(now(), row.guest_node_id);
          ctx.db.prepare("UPDATE channel_recoveries SET paid_out_at = ? WHERE guest_node_id = ? AND paid_out_at IS NULL").run(now(), row.guest_node_id);
          audit(ctx, "worker", "guest_node", row.guest_node_id ?? "", "watchtower_payout", { amount: row.amount_shannons, tx: row.payout_tx_hash });
        });
        report.changed++;
        report.notes.push(`forwarded ${row.amount_shannons} shannons to a guest wallet`);
      } else if (status === "unknown" || status === "rejected") {
        // Same bytes again: they can only ever land once.
        await chain.resend(row.raw_tx);
      }
    } catch (err) {
      report.errors++;
      report.notes.push(`payout failed: ${errMsg(err)}`);
    }
  }
  return report;
}

const NOT_GUEST = "not a guest channel settlement";

type GuestMatch = { outpoint: string; node: { id: string; ckb_address: string } } | "unknown_wallet" | "ambiguous" | null;
type Stmt = { get(...args: unknown[]): unknown };

/**
 * The guest channel a settlement came from: a recovery record names the guest directly; otherwise
 * the hub's record of the channel (closed ones included) names its peer. Exactly one channel may match.
 */
function matchGuestChannel(ctx: Ctx, t: TowerTx, hubChannels: Channel[], nodeByPubkey: Stmt, nodeById: Stmt): GuestMatch {
  const ops = new Set(t.fundingOutpoints.map((o) => o.toLowerCase()));
  const found = new Map<string, { id: string; ckb_address: string } | undefined>();
  const recoveries = ctx.db.prepare("SELECT guest_node_id, channel_outpoint FROM channel_recoveries WHERE channel_outpoint IS NOT NULL").all() as { guest_node_id: string; channel_outpoint: string }[];
  for (const r of recoveries) {
    const op = r.channel_outpoint.toLowerCase();
    if (ops.has(op)) found.set(op, nodeById.get(r.guest_node_id) as { id: string; ckb_address: string } | undefined);
  }
  for (const c of hubChannels) {
    const op = outpointString(c.channel_outpoint)?.toLowerCase();
    if (!op || !ops.has(op) || found.get(op)) continue;
    found.set(op, nodeByPubkey.get(c.pubkey.toLowerCase().replace(/^0x/, "")) as { id: string; ckb_address: string } | undefined);
  }
  if (found.size === 0) return null;
  if (found.size > 1) return "ambiguous";
  const [outpoint, node] = [...found][0]!;
  return node ? { outpoint, node } : "unknown_wallet";
}

/** The real chain access: the watchtower's own key and a CKB indexer. */
export async function createTowerChain(opts: { keyFile: string; ckbRpcUrl: string; network: "testnet" | "mainnet" }): Promise<TowerChain> {
  const { ccc } = await import("@ckb-ccc/core");
  const { createTreasury, readPrivateKey } = await import("../ckb/treasury");
  const sender = createTreasury({ keyFile: opts.keyFile, ckbRpcUrl: opts.ckbRpcUrl, network: opts.network });
  const client = opts.network === "mainnet" ? new ccc.ClientPublicMainnet({ url: opts.ckbRpcUrl }) : new ccc.ClientPublicTestnet({ url: opts.ckbRpcUrl });
  const lock = (await new ccc.SignerCkbPrivateKey(client, readPrivateKey(opts.keyFile)).getAddressObjSecp256k1()).script;
  // fnn's outpoint form: 0x + transaction hash + output index as a little-endian u32.
  const outpointKey = (op: { txHash: string; index: bigint | number }) => {
    const index = Buffer.alloc(4);
    index.writeUInt32LE(Number(op.index));
    return `${op.txHash}${index.toString("hex")}`.toLowerCase();
  };

  // Plain wallet locks: a walk back stops at them, so it never wanders from a channel's funding
  // cell into the transactions that funded it (which can descend from other guests' channels).
  const walletCodeHashes = new Set(
    await Promise.all([ccc.KnownScript.Secp256k1Blake160, ccc.KnownScript.Secp256k1Multisig].map(async (k) => (await client.getKnownScript(k)).codeHash.toLowerCase())),
  );
  const isChannelCell = (l: { codeHash: string; hashType: string }) => l.hashType === "type" && !walletCodeHashes.has(l.codeHash.toLowerCase());

  /**
   * Walks back from a settlement through Fiber's own cells (settlement, commitment, funding) and
   * returns their outpoints; the funding cell's is the one the channel is known by.
   */
  async function fundingOf(txHash: string, depth: number, seen: Set<string>): Promise<string[]> {
    if (depth > 4 || seen.has(txHash)) return [];
    seen.add(txHash);
    const res = await client.getTransaction(txHash);
    if (!res) return [];
    const out: string[] = [];
    for (const input of res.transaction.inputs) {
      const prev = await client.getCell(input.previousOutput);
      if (!prev || prev.cellOutput.lock.eq(lock) || !isChannelCell(prev.cellOutput.lock)) continue;
      out.push(outpointKey({ txHash: input.previousOutput.txHash, index: input.previousOutput.index }));
      out.push(...(await fundingOf(input.previousOutput.txHash, depth + 1, seen)));
    }
    return out;
  }

  return {
    async recentTxs() {
      const hashes: string[] = [];
      for await (const t of client.findTransactionsByLock(lock, null, true, "desc", 50)) {
        hashes.push(t.txHash);
        if (hashes.length >= 50) break;
      }
      const result: TowerTx[] = [];
      for (const hash of hashes) {
        const res = await client.getTransaction(hash);
        if (!res || res.status !== "committed") continue;
        let net = 0n;
        for (const o of res.transaction.outputs) if (o.lock.eq(lock)) net += o.capacity;
        const nonWalletInputs: string[] = [];
        for (const input of res.transaction.inputs) {
          const prev = await client.getCell(input.previousOutput);
          if (prev?.cellOutput.lock.eq(lock)) net -= prev.cellOutput.capacity;
          else if (prev && isChannelCell(prev.cellOutput.lock)) nonWalletInputs.push(input.previousOutput.txHash);
        }
        const funding: string[] = [];
        if (net > 0n) for (const h of nonWalletInputs) funding.push(...(await fundingOf(h, 0, new Set())));
        result.push({ txHash: hash, net, fundingOutpoints: funding });
      }
      return result;
    },
    send: (to, amount, record) => sender.send(to, amount, record),
    txStatus: (hash) => sender.txStatus(hash),
    resend: (raw) => sender.resend(raw),
  };
}
