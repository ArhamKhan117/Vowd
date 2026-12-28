// Badge minter: turns the badges guests asked for into Spore cells at their wallets, paid by the
// treasury. First an event's Spore cluster (its badge collection), then the badges, several per
// transaction.
//
// No double mint, even across crashes: every transaction is built and signed first, its hash,
// signed bytes and the cluster or spore ids it creates are written to SQLite, and only then is it
// broadcast. After a restart the worker rebroadcasts those exact bytes (the same hash, so at most
// one can ever commit). A new transaction for the same badges is built only once the old one can
// never commit: it is not on chain or in the pool, and one of its inputs was spent by something
// else. In FIBER_MODE=sim nothing touches a chain: badges are marked minted with "sim-" ids.
import type { Network } from "@/lib/shared/network";
const SECOND_MS = 1000;
import { audit, clearAlarm, raiseAlarm } from "../audit";
import type { Ctx } from "../context";
import { randomId } from "../crypto";
import { tx } from "../db";
import type { EventRow } from "../db/rows";
import {
  SPORE_CONTENT_TYPE,
  badgesEnabled,
  clusterContent,
  sporeContent,
  type BadgeClusterRow,
  type BadgeRow,
} from "../services/badges";
import { alarmOpen, errMsg, getSystemState, newReport, type JobReport } from "./util";

export const BADGES_INTERVAL_MS = 15_000;
/** Badges per transaction. */
export const BADGE_BATCH_MAX = 10;
/** Clusters per transaction. */
export const CLUSTER_BATCH_MAX = 5;
/** A transaction not yet seen on chain or in the pool is broadcast again after this long. */
export const RESEND_AFTER_MS = 30 * SECOND_MS;
/** Broadcasts of one transaction before it is given up (its badges are then built again). */
export const MAX_SENDS = 6;
/** Transactions a badge or cluster may go through before it is marked failed. */
export const MAX_BADGE_ATTEMPTS = 4;
export const BADGE_FAILED_ALARM = "An attendance badge could not be minted";
export const NO_BADGE_CHAIN_ALARM = "Badge minting has no treasury; requested badges are waiting";

/**
 * The cells the treasury's client picked are already spent, in a block or in the pool, by another
 * transaction of the same key (a wallet gift, an operator script). Thrown before anything is
 * recorded or sent: try again once that transaction lands. The text matches isStaleCellError, so
 * the treasury drops its cached view of its cells.
 */
export const TREASURY_BUSY = "treasury cells in use by another transaction (OutPointAlreadySpent)";

/** Badges (by spec key) whose address does not parse on this network; thrown before anything is built. */
export class BadBadgeAddressError extends Error {
  constructor(readonly keys: string[]) {
    super(`not a CKB address on this network: ${keys.length} badge(s)`);
  }
}

/** The node refused a broadcast because an input is gone or claimed by another transaction. */
export function isInputConflict(err: unknown): boolean {
  return /TransactionFailedToResolve|Unknown\(OutPoint|Dead\(OutPoint|OutPointAlreadySpent|RBF/i.test(String(err));
}

export type ChainTxStatus = "pending" | "proposed" | "committed" | "rejected" | "unknown";

export interface BuiltBadgeTx {
  txHash: string;
  /** The signed transaction, as bytes to rebroadcast unchanged. */
  rawTx: string;
  feeShannons: bigint;
}

export interface ClusterSpec {
  key: string;
  name: string;
  description: string;
}

export interface SporeSpec {
  key: string;
  clusterId: string;
  toAddress: string;
  contentType: string;
  content: string;
}

export interface BadgeChain {
  network: Network;
  /**
   * Builds and signs one transaction creating these clusters (owned by the treasury), calls
   * `record` with it, and only if `record` returns broadcasts it. Ids and type hashes follow the
   * order of `specs`. It may record only the first ones; the others wait for the next run.
   */
  createClusters(specs: ClusterSpec[], record: (built: BuiltBadgeTx & { clusters: { id: string; typeHash: string; capacity: bigint }[] }) => void): Promise<void>;
  /** The same for badges: one spore per spec, at the spec's address, in the spec's cluster. */
  mintSpores(specs: SporeSpec[], record: (built: BuiltBadgeTx & { spores: { id: string; capacity: bigint }[] }) => void): Promise<void>;
  /** Broadcasts stored bytes again; a transaction the pool already has counts as sent. */
  resend(rawTx: string): Promise<void>;
  txStatus(txHash: string): Promise<ChainTxStatus>;
  /** True while every input of the transaction is unspent, the pool included. */
  inputsLive(rawTx: string): Promise<boolean>;
  /** The live spore cell with this id, or null. */
  findSpore(sporeId: string): Promise<{ address: string; capacity: bigint } | null>;
  findCluster(clusterId: string): Promise<boolean>;
}

export interface BadgeDeps {
  chain: BadgeChain | null;
  /** Defaults to the gateway mode; tests set it explicitly. */
  simulated?: boolean;
}

interface BadgeTxRow {
  tx_hash: string;
  kind: "clusters" | "spores";
  network: string;
  raw_tx: string;
  state: "built" | "sent" | "committed" | "abandoned";
  fee_shannons: string;
  sends: number;
  last_sent_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export async function runBadges(ctx: Ctx, deps: BadgeDeps): Promise<JobReport> {
  const report = newReport("badges");
  const simulated = deps.simulated ?? ctx.fiber.mode === "sim";
  if (simulated) {
    mintSimulated(ctx, report);
    return report;
  }
  const chain = deps.chain;
  const open = ctx.db.prepare("SELECT * FROM badge_txs WHERE state IN ('built', 'sent') ORDER BY created_at").all() as BadgeTxRow[];
  const waiting = (ctx.db.prepare("SELECT COUNT(*) AS n FROM badges WHERE state = 'requested'").get() as { n: number }).n;
  if (!chain) {
    if ((open.length > 0 || waiting > 0) && !alarmOpen(ctx, "treasury", null, NO_BADGE_CHAIN_ALARM)) {
      raiseAlarm(ctx, "treasury", null, "warn", NO_BADGE_CHAIN_ALARM);
    }
    return report;
  }
  clearAlarm(ctx, "treasury", null, NO_BADGE_CHAIN_ALARM);

  // 1. Every transaction already signed: confirm, rebroadcast or give up on it.
  for (const t of open) {
    if (t.network !== chain.network) continue;
    report.examined++;
    try {
      await reconcileTx(ctx, chain, t, report);
    } catch (err) {
      report.errors++;
      report.notes.push(`badge tx ${t.tx_hash.slice(0, 10)}: ${errMsg(err)}`);
    }
  }

  // 2. New work only while the treasury may spend and badges are on (switching them off keeps
  // what was asked for waiting; transactions already signed above still finish).
  if (!badgesEnabled(ctx.config) || ctx.config.limits.paused || getSystemState(ctx, "treasury_low") === "1") {
    if (waiting > 0) report.notes.push(`${waiting} badges waiting (badges off, paused or treasury low)`);
    return report;
  }
  // One unsent transaction at a time: its inputs are not yet spent in the pool, so a second one
  // could pick the same cells.
  if (hasUnsent(ctx)) return report;
  await buildClusters(ctx, chain, report);
  if (hasUnsent(ctx)) return report;
  await buildSpores(ctx, chain, report);
  return report;
}

function hasUnsent(ctx: Ctx): boolean {
  return ctx.db.prepare("SELECT 1 FROM badge_txs WHERE state = 'built' LIMIT 1").get() !== undefined;
}

// ---------- the simulator ----------

function mintSimulated(ctx: Ctx, report: JobReport): void {
  const now = ctx.clock.now();
  const clusters = ctx.db.prepare("SELECT * FROM badge_clusters WHERE state = 'wanted'").all() as BadgeClusterRow[];
  for (const c of clusters) {
    report.examined++;
    const id = `sim-${randomId(16)}`;
    const res = ctx.db
      .prepare("UPDATE badge_clusters SET state = 'live', cluster_id = ?, type_hash = ?, tx_hash = ?, updated_at = ? WHERE event_id = ? AND state = 'wanted'")
      .run(id, id, id, now, c.event_id);
    if (res.changes === 1) report.changed++;
  }
  const badges = ctx.db.prepare("SELECT * FROM badges WHERE state = 'requested'").all() as BadgeRow[];
  for (const b of badges) {
    report.examined++;
    tx(ctx.db, () => {
      const hash = `sim-${randomId(16)}`;
      const res = ctx.db
        .prepare("UPDATE badges SET state = 'minted', spore_id = ?, tx_hash = ?, minted_at = ?, updated_at = ? WHERE id = ? AND state = 'requested'")
        .run(`sim-${randomId(16)}`, hash, now, now, b.id);
      if (res.changes !== 1) return;
      audit(ctx, "worker", "badge", b.id, "minted", { tx_hash: hash, simulated: true });
      report.changed++;
    });
  }
}

// ---------- building ----------

async function buildClusters(ctx: Ctx, chain: BadgeChain, report: JobReport): Promise<void> {
  // Only clusters some badge is waiting for.
  const rows = ctx.db
    .prepare(
      `SELECT c.*, e.title, e.slug, e.starts_at, e.timezone, COALESCE(h.name, '') AS host_name
       FROM badge_clusters c JOIN events e ON e.id = c.event_id JOIN hosts h ON h.id = e.host_id
       WHERE c.state = 'wanted' AND c.network = ?
         AND EXISTS (SELECT 1 FROM badges b WHERE b.event_id = c.event_id AND b.state = 'requested')
       ORDER BY c.created_at LIMIT ?`,
    )
    .all(chain.network, CLUSTER_BATCH_MAX) as (BadgeClusterRow & Pick<EventRow, "title" | "slug" | "starts_at" | "timezone"> & { host_name: string })[];
  if (rows.length === 0) return;
  report.examined += rows.length;
  const specs: ClusterSpec[] = rows.map((r) => ({ key: r.event_id, ...clusterContent(ctx.config, r, r.host_name) }));
  let recorded: string | null = null;
  try {
    await chain.createClusters(specs, (built) => {
      tx(ctx.db, () => {
        insertTx(ctx, built, "clusters", chain.network);
        built.clusters.forEach((c, i) => {
          const row = rows[i]!;
          const res = ctx.db
            .prepare(
              `UPDATE badge_clusters SET state = 'pending', cluster_id = ?, type_hash = ?, tx_hash = ?, capacity_shannons = ?,
                 attempts = attempts + 1, last_error = NULL, updated_at = ? WHERE event_id = ? AND state = 'wanted'`,
            )
            .run(c.id, c.typeHash, built.txHash, c.capacity.toString(), ctx.clock.now(), row.event_id);
          if (res.changes !== 1) throw new Error("cluster row changed while building");
        });
      });
      recorded = built.txHash;
    });
  } catch (err) {
    failBuild(ctx, recorded, err, report, () => {
      for (const r of rows) {
        ctx.db.prepare("UPDATE badge_clusters SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE event_id = ? AND state = 'wanted'").run(errMsg(err), ctx.clock.now(), r.event_id);
      }
      failExhausted(ctx, report);
    });
    return;
  }
  markSent(ctx, recorded!);
  report.changed += rows.length;
  report.notes.push(`clusters tx ${recorded!.slice(0, 10)} for ${rows.length} events`);
}

async function buildSpores(ctx: Ctx, chain: BadgeChain, report: JobReport): Promise<void> {
  const rows = ctx.db
    .prepare(
      `SELECT b.*, c.cluster_id, e.slug, e.starts_at, e.timezone
       FROM badges b JOIN badge_clusters c ON c.event_id = b.event_id JOIN events e ON e.id = b.event_id
       WHERE b.state = 'requested' AND b.network = ? AND c.state = 'live'
       ORDER BY b.requested_at LIMIT ?`,
    )
    .all(chain.network, BADGE_BATCH_MAX) as (BadgeRow & { cluster_id: string } & Pick<EventRow, "slug" | "starts_at" | "timezone">)[];
  if (rows.length === 0) return;
  report.examined += rows.length;
  const specs: SporeSpec[] = rows.map((r) => ({
    key: r.id,
    clusterId: r.cluster_id,
    toAddress: r.to_address,
    contentType: SPORE_CONTENT_TYPE,
    content: sporeContent(r),
  }));
  let recorded: string | null = null;
  try {
    await chain.mintSpores(specs, (built) => {
      tx(ctx.db, () => {
        insertTx(ctx, built, "spores", chain.network);
        built.spores.forEach((s, i) => {
          const row = rows[i]!;
          const res = ctx.db
            .prepare(
              `UPDATE badges SET state = 'pending', spore_id = ?, tx_hash = ?, capacity_shannons = ?, attempts = attempts + 1,
                 last_error = NULL, updated_at = ? WHERE id = ? AND state = 'requested'`,
            )
            .run(s.id, built.txHash, s.capacity.toString(), ctx.clock.now(), row.id);
          if (res.changes !== 1) throw new Error("badge row changed while building");
          audit(ctx, "worker", "badge", row.id, "signed", { tx_hash: built.txHash, spore_id: s.id });
        });
      });
      recorded = built.txHash;
    });
  } catch (err) {
    if (err instanceof BadBadgeAddressError) {
      // Those badges can never be minted; the rest of the batch goes out on the next run.
      tx(ctx.db, () => {
        for (const id of err.keys) {
          const res = ctx.db
            .prepare("UPDATE badges SET state = 'failed', last_error = 'not a CKB address on this network', updated_at = ? WHERE id = ? AND state = 'requested'")
            .run(ctx.clock.now(), id);
          if (res.changes !== 1) continue;
          raiseAlarm(ctx, "treasury", id, "warn", BADGE_FAILED_ALARM);
          audit(ctx, "worker", "badge", id, "failed", { reason: "bad_address" });
        }
      });
      report.errors++;
      report.notes.push(errMsg(err));
      return;
    }
    failBuild(ctx, recorded, err, report, () => {
      for (const r of rows) {
        ctx.db.prepare("UPDATE badges SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ? AND state = 'requested'").run(errMsg(err), ctx.clock.now(), r.id);
      }
      failExhausted(ctx, report);
    });
    return;
  }
  markSent(ctx, recorded!);
  report.changed += rows.length;
  report.notes.push(`badges tx ${recorded!.slice(0, 10)} for ${rows.length} badges`);
}

function insertTx(ctx: Ctx, built: BuiltBadgeTx, kind: BadgeTxRow["kind"], network: Network): void {
  const now = ctx.clock.now();
  ctx.db
    .prepare(
      `INSERT INTO badge_txs (tx_hash, kind, network, raw_tx, state, fee_shannons, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'built', ?, ?, ?)`,
    )
    .run(built.txHash, kind, network, built.rawTx, built.feeShannons.toString(), now, now);
}

function markSent(ctx: Ctx, txHash: string): void {
  const now = ctx.clock.now();
  ctx.db
    .prepare("UPDATE badge_txs SET state = 'sent', sends = sends + 1, last_sent_at = ?, last_error = NULL, updated_at = ? WHERE tx_hash = ? AND state = 'built'")
    .run(now, now, txHash);
}

/**
 * A build or broadcast threw. If the transaction was recorded, it stays 'built' and is
 * rebroadcast or given up by reconciliation (the broadcast may have reached the node before the
 * error). If it was never recorded, nothing was sent: count the attempt on its rows.
 */
function failBuild(ctx: Ctx, recorded: string | null, err: unknown, report: JobReport, unrecorded: () => void): void {
  if (!recorded && String(err).includes(TREASURY_BUSY)) {
    // Another treasury transaction holds the cells: not this badge's failure, nothing was sent.
    report.notes.push("treasury busy, badges wait for the next run");
    return;
  }
  report.errors++;
  report.notes.push(`badge build: ${errMsg(err)}`);
  if (recorded) {
    const now = ctx.clock.now();
    // Refused for a spent input: reconcile it on the next run instead of waiting to resend.
    const sentAt = isInputConflict(err) ? now - RESEND_AFTER_MS : now;
    ctx.db
      .prepare("UPDATE badge_txs SET sends = sends + 1, last_sent_at = ?, last_error = ?, updated_at = ? WHERE tx_hash = ?")
      .run(sentAt, errMsg(err), now, recorded);
    return;
  }
  tx(ctx.db, unrecorded);
}

// ---------- reconciliation ----------

async function reconcileTx(ctx: Ctx, chain: BadgeChain, t: BadgeTxRow, report: JobReport): Promise<void> {
  const status = await chain.txStatus(t.tx_hash);
  if (status === "committed") {
    await commitTx(ctx, chain, t, report);
    return;
  }
  if (status === "pending" || status === "proposed") {
    if (t.state === "built") markSent(ctx, t.tx_hash);
    return;
  }
  // Not on chain and not in the pool (never reached it, dropped or rejected).
  if (t.last_sent_at !== null && ctx.clock.now() - t.last_sent_at < RESEND_AFTER_MS) return;
  if (await chain.inputsLive(t.raw_tx)) {
    if (t.sends >= MAX_SENDS) {
      // The node keeps refusing bytes whose inputs are all live: they can never commit if no one
      // broadcasts them, and only this worker has them. Give up only after a last status check.
      if (await stillUnseen(ctx, chain, t)) abandonTx(ctx, t, `refused ${t.sends} times: ${t.last_error ?? status}`, report, true);
      return;
    }
    const now = ctx.clock.now();
    try {
      await chain.resend(t.raw_tx);
      ctx.db
        .prepare("UPDATE badge_txs SET state = 'sent', sends = sends + 1, last_sent_at = ?, last_error = NULL, updated_at = ? WHERE tx_hash = ?")
        .run(now, now, t.tx_hash);
      report.notes.push(`rebroadcast ${t.tx_hash.slice(0, 10)}`);
    } catch (err) {
      report.errors++;
      ctx.db
        .prepare("UPDATE badge_txs SET sends = sends + 1, last_sent_at = ?, last_error = ?, updated_at = ? WHERE tx_hash = ?")
        .run(now, errMsg(err), now, t.tx_hash);
    }
    return;
  }
  // An input is spent by something else. Before building anew, make sure it was not this very
  // transaction that spent it (it may have reached the pool or a block since the first check).
  if (!(await stillUnseen(ctx, chain, t))) return;
  // Losing a cell to another treasury transaction is contention, not this badge's failure.
  abandonTx(ctx, t, "an input was spent by another transaction", report, false);
}

async function stillUnseen(ctx: Ctx, chain: BadgeChain, t: BadgeTxRow): Promise<boolean> {
  const again = await chain.txStatus(t.tx_hash);
  if (again !== "unknown" && again !== "rejected") return false;
  // Belt and braces: look the cells it creates up directly.
  if (t.kind === "spores") {
    const ids = ctx.db.prepare("SELECT spore_id FROM badges WHERE tx_hash = ? AND spore_id IS NOT NULL").all(t.tx_hash) as { spore_id: string }[];
    for (const { spore_id } of ids) if (await chain.findSpore(spore_id)) return false;
  } else {
    const ids = ctx.db.prepare("SELECT cluster_id FROM badge_clusters WHERE tx_hash = ? AND cluster_id IS NOT NULL").all(t.tx_hash) as { cluster_id: string }[];
    for (const { cluster_id } of ids) if (await chain.findCluster(cluster_id)) return false;
  }
  return true;
}

async function commitTx(ctx: Ctx, chain: BadgeChain, t: BadgeTxRow, report: JobReport): Promise<void> {
  if (t.kind === "spores") {
    const badges = ctx.db.prepare("SELECT * FROM badges WHERE tx_hash = ? AND state = 'pending'").all(t.tx_hash) as BadgeRow[];
    // Confirm each badge by its cell, not only by the transaction.
    const found = new Map<string, { address: string; capacity: bigint } | null>();
    for (const b of badges) found.set(b.id, b.spore_id ? await chain.findSpore(b.spore_id) : null);
    tx(ctx.db, () => {
      const now = ctx.clock.now();
      ctx.db.prepare("UPDATE badge_txs SET state = 'committed', last_error = NULL, updated_at = ? WHERE tx_hash = ? AND state IN ('built', 'sent')").run(now, t.tx_hash);
      for (const b of badges) {
        const cell = found.get(b.id);
        // A committed mint whose cell is gone was already moved or melted by its owner: still minted.
        ctx.db
          .prepare("UPDATE badges SET state = 'minted', minted_at = ?, capacity_shannons = COALESCE(?, capacity_shannons), updated_at = ? WHERE id = ? AND state = 'pending'")
          .run(now, cell ? cell.capacity.toString() : null, now, b.id);
        audit(ctx, "worker", "badge", b.id, "minted", { tx_hash: t.tx_hash, spore_id: b.spore_id, cell_found: !!cell });
        report.changed++;
      }
    });
    return;
  }
  tx(ctx.db, () => {
    const now = ctx.clock.now();
    ctx.db.prepare("UPDATE badge_txs SET state = 'committed', last_error = NULL, updated_at = ? WHERE tx_hash = ? AND state IN ('built', 'sent')").run(now, t.tx_hash);
    const res = ctx.db.prepare("UPDATE badge_clusters SET state = 'live', updated_at = ? WHERE tx_hash = ? AND state = 'pending'").run(now, t.tx_hash);
    report.changed += res.changes;
  });
}

/** The transaction can never commit: its rows go back to be built again (or fail for good). */
function abandonTx(ctx: Ctx, t: BadgeTxRow, why: string, report: JobReport, countsAsAttempt: boolean): void {
  const undo = countsAsAttempt ? 0 : 1;
  tx(ctx.db, () => {
    const now = ctx.clock.now();
    const res = ctx.db
      .prepare("UPDATE badge_txs SET state = 'abandoned', last_error = ?, updated_at = ? WHERE tx_hash = ? AND state IN ('built', 'sent')")
      .run(why, now, t.tx_hash);
    if (res.changes !== 1) return;
    if (t.kind === "spores") {
      ctx.db
        .prepare(
          `UPDATE badges SET state = 'requested', spore_id = NULL, tx_hash = NULL, capacity_shannons = NULL, attempts = MAX(0, attempts - ?),
             last_error = ?, updated_at = ? WHERE tx_hash = ? AND state = 'pending'`,
        )
        .run(undo, why, now, t.tx_hash);
    } else {
      ctx.db
        .prepare(
          `UPDATE badge_clusters SET state = 'wanted', cluster_id = NULL, type_hash = NULL, tx_hash = NULL, capacity_shannons = NULL,
             attempts = MAX(0, attempts - ?), last_error = ?, updated_at = ? WHERE tx_hash = ? AND state = 'pending'`,
        )
        .run(undo, why, now, t.tx_hash);
    }
    audit(ctx, "worker", "badge_tx", t.tx_hash, "abandoned", { why });
    failExhausted(ctx, report);
  });
  report.notes.push(`gave up badge tx ${t.tx_hash.slice(0, 10)}: ${why}`);
}

/** Rows that went through too many transactions fail for good, with an alarm. Call inside a transaction. */
function failExhausted(ctx: Ctx, report: JobReport): void {
  const now = ctx.clock.now();
  const badges = ctx.db.prepare("SELECT id FROM badges WHERE state = 'requested' AND attempts >= ?").all(MAX_BADGE_ATTEMPTS) as { id: string }[];
  for (const b of badges) {
    ctx.db.prepare("UPDATE badges SET state = 'failed', updated_at = ? WHERE id = ? AND state = 'requested'").run(now, b.id);
    raiseAlarm(ctx, "treasury", b.id, "warn", BADGE_FAILED_ALARM);
    audit(ctx, "worker", "badge", b.id, "failed", {});
    report.notes.push(`badge ${b.id} failed`);
  }
  const clusters = ctx.db.prepare("SELECT event_id FROM badge_clusters WHERE state = 'wanted' AND attempts >= ?").all(MAX_BADGE_ATTEMPTS) as { event_id: string }[];
  for (const c of clusters) {
    ctx.db.prepare("UPDATE badge_clusters SET state = 'failed', updated_at = ? WHERE event_id = ? AND state = 'wanted'").run(now, c.event_id);
    // Without a collection the event's waiting badges cannot be minted either.
    const waiting = ctx.db.prepare("SELECT id FROM badges WHERE event_id = ? AND state = 'requested'").all(c.event_id) as { id: string }[];
    for (const b of waiting) {
      ctx.db.prepare("UPDATE badges SET state = 'failed', last_error = 'collection could not be created', updated_at = ? WHERE id = ?").run(now, b.id);
      raiseAlarm(ctx, "treasury", b.id, "warn", BADGE_FAILED_ALARM);
    }
    report.notes.push(`badge collection for event ${c.event_id} failed`);
  }
}
