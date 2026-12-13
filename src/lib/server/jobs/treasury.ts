// Treasury funder: sends each new guest wallet its test CKB gift, records the signed transaction
// (hash and bytes) before broadcasting it and confirms it on chain; a gift whose broadcast failed or
// was dropped is sent again as the same bytes, and only rebuilt once one of its inputs is spent by
// something else while it is still not on chain, so a guest is never paid twice; reads the treasury balance and raises the low flag the web app uses
// to refuse new RSVPs. In FIBER_MODE=sim no chain is touched: transfers are marked committed
// with a fake "sim-" hash, which the UI labels as simulated.
import { ckbToShannons } from "@/lib/shared/units";
import { ASSETS, isAssetId } from "@/lib/shared/assets";
import { stablecoinChannelUnits } from "../services/stablecoin";
import { audit, clearAlarm, raiseAlarm } from "../audit";
import type { Ctx } from "../context";
import { randomId } from "../crypto";
import type { RecordTx, Treasury } from "../ckb/treasury";
import { tx } from "../db";
import { alarmOpen, backoffMs, errMsg, newReport, setSystemState, type JobReport } from "./util";

export const TREASURY_FUNDER_INTERVAL_MS = 10_000;
export const TREASURY_BALANCE_INTERVAL_MS = 60_000;
export const MAX_TRANSFER_ATTEMPTS = 5;
export const RETRY_BASE_MS = 15_000;
export const RETRY_MAX_MS = 10 * 60_000;
/** A sent transaction the CKB node has never heard of for this long was dropped. */
export const DROPPED_AFTER_MS = 10 * 60_000;
/** A recorded transaction the node does not have is broadcast again (the same bytes) after this long. */
export const RESEND_AFTER_MS = 60_000;
export const LOW_BALANCE_ALARM = "Treasury balance is below its floor; new RSVPs are refused";
export const NO_TREASURY_ALARM = "Treasury is not configured; guest gifts are paused";
export const GIFT_FAILED_ALARM = "Treasury gift failed after repeated attempts";

export interface TreasuryDeps {
  /** The chain-backed treasury, or null when it could not be created (no key file). */
  treasury: Treasury | null;
  /** Defaults to the gateway mode; tests set it explicitly. */
  simulated?: boolean;
}

interface TransferRow {
  id: string;
  guest_node_id: string;
  amount_shannons: string;
  tx_hash: string | null;
  state: "pending" | "sent" | "committed" | "failed";
  attempts: number;
  last_error: string | null;
  updated_at: number;
  ckb_address: string | null;
  /** A stablecoin gift (migration 9): the asset and its base units, next to amount_shannons of CKB. */
  udt_asset?: string | null;
  udt_amount?: string | null;
  /** The signed transaction (migration 11), recorded before its first broadcast. */
  raw_tx?: string | null;
}

const SELECT_TRANSFERS = `SELECT t.*, g.ckb_address FROM treasury_transfers t LEFT JOIN guest_nodes g ON g.id = t.guest_node_id`;

export async function runTreasuryFunder(ctx: Ctx, deps: TreasuryDeps): Promise<JobReport> {
  const report = newReport("treasury");
  const simulated = deps.simulated ?? ctx.fiber.mode === "sim";
  const pending = ctx.db.prepare(`${SELECT_TRANSFERS} WHERE t.state = 'pending' ORDER BY t.created_at`).all() as TransferRow[];

  if (simulated) {
    for (const t of pending) {
      report.examined++;
      if (commitSimulated(ctx, t)) report.changed++;
    }
    return report;
  }

  const treasury = deps.treasury;
  if (!treasury) {
    if (pending.length > 0 && !alarmOpen(ctx, "treasury", null, NO_TREASURY_ALARM)) {
      raiseAlarm(ctx, "treasury", null, "critical", NO_TREASURY_ALARM);
    }
    if (pending.length > 0) report.notes.push(`${pending.length} gifts waiting for a treasury`);
    return report;
  }

  for (const t of pending) {
    if (t.attempts > 0 && t.updated_at + backoffMs(t.attempts, RETRY_BASE_MS, RETRY_MAX_MS) > ctx.clock.now()) continue;
    report.examined++;
    await sendGift(ctx, treasury, t, report);
  }

  const sent = ctx.db.prepare(`${SELECT_TRANSFERS} WHERE t.state = 'sent' ORDER BY t.updated_at`).all() as TransferRow[];
  for (const t of sent) {
    report.examined++;
    await confirmGift(ctx, treasury, t, report);
  }
  return report;
}

function commitSimulated(ctx: Ctx, t: TransferRow): boolean {
  return tx(ctx.db, () => {
    const now = ctx.clock.now();
    const hash = `sim-${randomId(16)}`;
    const res = ctx.db
      .prepare(
        `UPDATE treasury_transfers SET state = 'committed', tx_hash = ?, attempts = attempts + 1, last_error = NULL, updated_at = ?
         WHERE id = ? AND state = 'pending'`,
      )
      .run(hash, now, t.id);
    if (res.changes !== 1) return false;
    ctx.db
      .prepare(
        `UPDATE guest_nodes SET state = 'funded', funding_tx_hash = ?, funded_at = ?, updated_at = ?
         WHERE id = ? AND state IN ('new', 'funding')`,
      )
      .run(hash, now, now, t.guest_node_id);
    audit(ctx, "worker", "treasury_transfer", t.id, "committed", { tx_hash: hash, simulated: true });
    return true;
  });
}

async function sendGift(ctx: Ctx, treasury: Treasury, t: TransferRow, report: JobReport): Promise<void> {
  // Count the attempt before sending: if the process dies mid-send the attempt still counts and
  // the retry waits out its backoff instead of firing immediately on restart.
  const claimed = ctx.db
    .prepare(`UPDATE treasury_transfers SET attempts = attempts + 1, updated_at = ? WHERE id = ? AND state = 'pending' AND attempts = ?`)
    .run(ctx.clock.now(), t.id, t.attempts);
  if (claimed.changes !== 1) return;
  const attempt = t.attempts + 1;
  // The signed transaction is recorded (state 'sent', hash and bytes) before it is broadcast. From
  // then on this gift is only ever broadcast again as those bytes (confirmGift), never rebuilt from
  // other cells while it might still land. If the treasury retries a broadcast the node refused
  // outright (a stale cell), the new transaction replaces the refused one here.
  let recorded: string | null = null;
  const record: RecordTx = (signed) => {
    tx(ctx.db, () => {
      const now = ctx.clock.now();
      const res = ctx.db
        .prepare(
          `UPDATE treasury_transfers SET state = 'sent', tx_hash = ?, raw_tx = ?, last_error = NULL, updated_at = ?
           WHERE id = ? AND (state = 'pending' OR (state = 'sent' AND tx_hash IS ?))`,
        )
        .run(signed.txHash, signed.rawTx || null, now, t.id, recorded);
      if (res.changes !== 1) throw new Error("transfer changed while sending; nothing broadcast");
      ctx.db
        .prepare(`UPDATE guest_nodes SET state = 'funding', funding_tx_hash = ?, updated_at = ? WHERE id = ? AND state IN ('new', 'funding')`)
        .run(signed.txHash, now, t.guest_node_id);
      audit(ctx, "worker", "treasury_transfer", t.id, "sent", { tx_hash: signed.txHash, attempt });
    });
    recorded = signed.txHash;
  };
  try {
    if (!t.ckb_address) throw new Error("guest node has no CKB address");
    const hash = t.udt_asset ? await sendStablecoinGift(treasury, t, record) : await treasury.send(t.ckb_address, BigInt(t.amount_shannons), record);
    // A treasury that broadcast without handing over the bytes: keep at least the hash.
    if (recorded === null) record({ txHash: hash, rawTx: "" });
    report.changed++;
  } catch (err) {
    report.errors++;
    if (recorded === null) {
      failAttempt(ctx, t, attempt, errMsg(err), report);
      return;
    }
    // Recorded, then the broadcast failed (a timeout may still have reached the node): the same
    // bytes are broadcast again by confirmGift.
    ctx.db.prepare("UPDATE treasury_transfers SET last_error = ? WHERE id = ? AND tx_hash = ?").run(errMsg(err), t.id, recorded);
    report.notes.push(`gift ${t.id} broadcast failed, will resend the same transaction: ${errMsg(err)}`);
  }
}

async function confirmGift(ctx: Ctx, treasury: Treasury, t: TransferRow, report: JobReport): Promise<void> {
  if (!t.tx_hash) return;
  let status: Awaited<ReturnType<Treasury["txStatus"]>>;
  try {
    status = await treasury.txStatus(t.tx_hash);
  } catch (err) {
    report.errors++;
    report.notes.push(`tx status for ${t.id}: ${errMsg(err)}`);
    return;
  }
  if (status === "committed") {
    tx(ctx.db, () => {
      const now = ctx.clock.now();
      const res = ctx.db
        .prepare(`UPDATE treasury_transfers SET state = 'committed', last_error = NULL, updated_at = ? WHERE id = ? AND state = 'sent'`)
        .run(now, t.id);
      if (res.changes !== 1) return;
      ctx.db
        .prepare(
          `UPDATE guest_nodes SET state = 'funded', funded_at = ?, funding_tx_hash = COALESCE(funding_tx_hash, ?), updated_at = ?
           WHERE id = ? AND state IN ('new', 'funding')`,
        )
        .run(now, t.tx_hash, now, t.guest_node_id);
      audit(ctx, "worker", "treasury_transfer", t.id, "committed", { tx_hash: t.tx_hash });
      report.changed++;
    });
    return;
  }
  if (status === "pending" || status === "proposed") return;
  if (!t.raw_tx) {
    // Sent before transactions were recorded: no bytes to broadcast again.
    const dropped = status === "rejected" || ctx.clock.now() - t.updated_at > DROPPED_AFTER_MS;
    if (dropped) rebuild(ctx, t, t.tx_hash, `transaction ${status}`, report);
    return;
  }
  // Not on chain and not in the pool: rejected, dropped, or the broadcast never arrived. Each
  // rebroadcast (or rebuild) waits RESEND_AFTER_MS after the last one.
  if (ctx.clock.now() - t.updated_at < RESEND_AFTER_MS) return;
  let live: boolean;
  try {
    live = await treasury.inputsLive(t.raw_tx);
  } catch (err) {
    report.errors++;
    report.notes.push(`inputs of ${t.id}: ${errMsg(err)}`);
    return;
  }
  if (live) {
    // The same bytes can only ever land once: broadcasting them again never pays twice.
    const now = ctx.clock.now();
    try {
      await treasury.resend(t.raw_tx);
      ctx.db.prepare("UPDATE treasury_transfers SET last_error = NULL, updated_at = ? WHERE id = ? AND state = 'sent'").run(now, t.id);
      report.notes.push(`gift ${t.id}: rebroadcast ${t.tx_hash.slice(0, 10)}`);
    } catch (err) {
      report.errors++;
      const message = `rebroadcast refused: ${errMsg(err)}`;
      const res = ctx.db
        .prepare("UPDATE treasury_transfers SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ? AND state = 'sent'")
        .run(message, now, t.id);
      if (res.changes === 1 && t.attempts + 1 >= MAX_TRANSFER_ATTEMPTS) giveUpSent(ctx, t, message, report);
    }
    return;
  }
  // An input is spent by another transaction. Make sure it was not this one that spent it.
  const again = await treasury.txStatus(t.tx_hash).catch(() => "unknown" as const);
  if (again !== "unknown" && again !== "rejected") return;
  // This transaction can never land now, so a new one cannot pay twice.
  rebuild(ctx, t, t.tx_hash, `transaction ${again}: an input was spent by another transaction`, report);
}

/** The recorded transaction can never land: the gift goes back to be built and sent anew. */
function rebuild(ctx: Ctx, t: TransferRow, txHash: string, why: string, report: JobReport): void {
  report.errors++;
  const reverted = ctx.db
    .prepare(`UPDATE treasury_transfers SET state = 'pending', raw_tx = NULL, updated_at = ? WHERE id = ? AND state = 'sent' AND tx_hash = ?`)
    .run(ctx.clock.now(), t.id, txHash);
  if (reverted.changes === 1) failAttempt(ctx, { ...t, state: "pending" }, t.attempts, why, report);
}

/**
 * The node keeps refusing bytes whose inputs are all live. Building another transaction could pay
 * twice if this one ever lands, so the gift is marked failed with an alarm for the operator.
 */
function giveUpSent(ctx: Ctx, t: TransferRow, message: string, report: JobReport): void {
  tx(ctx.db, () => {
    const now = ctx.clock.now();
    const res = ctx.db.prepare("UPDATE treasury_transfers SET state = 'failed', last_error = ?, updated_at = ? WHERE id = ? AND state = 'sent'").run(message, now, t.id);
    if (res.changes !== 1) return;
    ctx.db.prepare(`UPDATE guest_nodes SET state = 'failed', updated_at = ? WHERE id = ? AND state IN ('new', 'funding')`).run(now, t.guest_node_id);
    raiseAlarm(ctx, "treasury", t.id, "critical", GIFT_FAILED_ALARM);
    audit(ctx, "worker", "treasury_transfer", t.id, "failed", { error: message, tx_hash: t.tx_hash });
  });
  report.notes.push(`gift ${t.id} failed: ${message}`);
}

/** One transaction: the CKB part as a plain cell and the stablecoin in its own cell. */
function sendStablecoinGift(treasury: Treasury, t: TransferRow, record: RecordTx): Promise<string> {
  const asset = isAssetId(t.udt_asset) ? ASSETS[t.udt_asset] : null;
  if (!asset?.udt || !t.udt_amount) throw new Error(`unknown stablecoin ${t.udt_asset}`);
  return treasury.sendGift(t.ckb_address!, BigInt(t.amount_shannons), { udt: asset.udt, amount: BigInt(t.udt_amount) }, record);
}

function failAttempt(ctx: Ctx, t: TransferRow, attempt: number, message: string, report: JobReport): void {
  const now = ctx.clock.now();
  if (attempt >= MAX_TRANSFER_ATTEMPTS) {
    tx(ctx.db, () => {
      const res = ctx.db
        .prepare(`UPDATE treasury_transfers SET state = 'failed', last_error = ?, updated_at = ? WHERE id = ? AND state = 'pending'`)
        .run(message, now, t.id);
      if (res.changes !== 1) return;
      ctx.db
        .prepare(`UPDATE guest_nodes SET state = 'failed', updated_at = ? WHERE id = ? AND state IN ('new', 'funding')`)
        .run(now, t.guest_node_id);
      raiseAlarm(ctx, "treasury", t.id, "critical", GIFT_FAILED_ALARM);
      audit(ctx, "worker", "treasury_transfer", t.id, "failed", { error: message, attempts: attempt });
    });
    report.notes.push(`gift ${t.id} failed after ${attempt} attempts: ${message}`);
    return;
  }
  ctx.db
    .prepare(`UPDATE treasury_transfers SET last_error = ?, updated_at = ? WHERE id = ? AND state = 'pending'`)
    .run(message, now, t.id);
  audit(ctx, "worker", "treasury_transfer", t.id, "attempt_failed", { error: message, attempt });
  report.notes.push(`gift ${t.id} attempt ${attempt} failed: ${message}`);
}

export async function runTreasuryBalance(ctx: Ctx, deps: TreasuryDeps): Promise<JobReport> {
  const report = newReport("treasury_balance");
  if (deps.simulated ?? ctx.fiber.mode === "sim") {
    setSystemState(ctx, "treasury_low", "0");
    report.notes.push("simulated: no chain balance");
    return report;
  }
  if (!deps.treasury) {
    report.notes.push("no treasury configured");
    return report;
  }
  report.examined++;
  try {
    const [balance, address] = await Promise.all([deps.treasury.balance(), deps.treasury.address()]);
    const floor = ckbToShannons(ctx.config.TREASURY_FLOOR_CKB);
    const low = balance < floor;
    setSystemState(ctx, "treasury_balance", balance.toString());
    setSystemState(ctx, "treasury_address", address);
    setSystemState(ctx, "treasury_low", low ? "1" : "0");
    if (low && !alarmOpen(ctx, "treasury", null, LOW_BALANCE_ALARM)) {
      raiseAlarm(ctx, "treasury", null, "warn", LOW_BALANCE_ALARM);
      audit(ctx, "worker", "system", "treasury", "balance_low", { balance: balance.toString(), floor: floor.toString() });
      report.changed++;
    } else if (!low) {
      clearAlarm(ctx, "treasury", null, LOW_BALANCE_ALARM);
    }
    await checkStablecoinStock(ctx, deps.treasury, report);
  } catch (err) {
    report.errors++;
    report.notes.push(`balance read failed: ${errMsg(err)}`);
  }
  return report;
}

export const LOW_STABLECOIN_ALARM = "Treasury stablecoin stock is low; new stablecoin gifts are refused";
/** Stablecoin gifts the stock must still cover before new ones are refused. */
export const STABLECOIN_FLOOR_GIFTS = 5;

/** Records the treasury's stablecoin stock and raises treasury_udt_low below a few gifts' worth. */
async function checkStablecoinStock(ctx: Ctx, treasury: Treasury, report: JobReport): Promise<void> {
  const asset = ctx.config.stablecoin;
  if (!asset?.udt) return;
  const stock = await treasury.udtBalance(asset.udt);
  const floor = stablecoinChannelUnits(ctx, asset) * BigInt(STABLECOIN_FLOOR_GIFTS);
  const low = stock < floor;
  setSystemState(ctx, "treasury_udt_balance", stock.toString());
  setSystemState(ctx, "treasury_udt_low", low ? "1" : "0");
  if (low && !alarmOpen(ctx, "treasury", null, LOW_STABLECOIN_ALARM)) {
    raiseAlarm(ctx, "treasury", null, "warn", LOW_STABLECOIN_ALARM);
    audit(ctx, "worker", "system", "treasury", "stablecoin_low", { asset: asset.id, stock: stock.toString(), floor: floor.toString() });
    report.changed++;
  } else if (!low) {
    clearAlarm(ctx, "treasury", null, LOW_STABLECOIN_ALARM);
  }
}
