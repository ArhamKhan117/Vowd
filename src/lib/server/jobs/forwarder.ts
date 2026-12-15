// Fallback forwarder. In custodial fallback mode the hub receives every hold, so a settled
// no-show's bond sits on the hub until it is forwarded to the host by keysend, with a receipt in
// custom_records (event id, the hold's payment hash, ticket id).
//
// Exactly once, through the keysends outbox: the row for a forfeit is written before any RPC
// (one per settled hold), and an attempt is recorded as `sent` before send_payment is called.
// fnn generates the payment hash of a keysend itself (it rejects a caller-supplied hash with
// "keysend payment should not have payment_hash"), so the hash is stored from the response.
// A send is retried only when it provably did not happen: send_payment was rejected outright, or
// get_payment reports Failed. A timeout or lost response is never retried: the payment is looked
// up on the hub by its receipt instead, and a human is alarmed if it cannot be found.
import { toHex } from "@/lib/shared/units";
import { audit, clearAlarm, raiseAlarm } from "../audit";
import type { Ctx } from "../context";
import { randomId } from "../crypto";
import { tx } from "../db";
import { FiberRpcError } from "../fiber/rpc";
import type { PaymentResult, PaymentStatus, SendPaymentParams } from "../fiber/types";
import { alarmOpen, backoffMs, errMsg, newReport, type JobReport } from "./util";

export const FORWARDER_INTERVAL_MS = 15_000;
export const MAX_KEYSEND_ATTEMPTS = 5;
export const KEYSEND_RETRY_BASE_MS = 30_000;
export const KEYSEND_RETRY_MAX_MS = 15 * 60_000;
/** How long an attempt may stay unaccounted for before a human is asked to look. */
export const UNKNOWN_OUTCOME_ALARM_MS = 10 * 60_000;
export const KEYSEND_UNKNOWN_ALARM = "Forfeit keysend outcome unknown; check the hub before forwarding again";
export const KEYSEND_FAILED_ALARM = "Forfeit keysend failed after repeated attempts";
/** last_error marker for an attempt whose outcome is not known (crash or lost response). */
export const OUTCOME_UNKNOWN = "outcome unknown";

export const FORFEIT_PURPOSE = "forfeit";

interface ForfeitSource {
  hold_id: string;
  hold_hash: string;
  amount_shannons: string;
  event_id: string;
  ticket_id: string;
  forfeit_destination: "host" | "charity";
  node_pubkey: string | null;
}

interface KeysendRow {
  id: string;
  payment_hash: string | null;
  target_pubkey: string;
  amount_shannons: string;
  purpose: string;
  source_hold_id: string | null;
  state: "pending" | "sent" | "succeeded" | "failed";
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

type PaymentWithRecords = PaymentResult & { custom_records?: Record<string, string> | { data?: Record<string, string> } | null };

const SOURCE_SQL = `SELECT h.id AS hold_id, h.payment_hash AS hold_hash, h.amount_shannons, e.id AS event_id, r.ticket_id,
    e.forfeit_destination, ho.node_pubkey
  FROM holds h JOIN rsvps r ON r.id = h.rsvp_id JOIN events e ON e.id = r.event_id JOIN hosts ho ON ho.id = e.host_id`;

export function utf8Hex(s: string): string {
  return `0x${Buffer.from(s, "utf8").toString("hex")}`;
}

/** The receipt carried by the keysend; well under fnn's 2,048-byte custom_records limit. */
export function forfeitRecords(src: Pick<ForfeitSource, "event_id" | "hold_hash" | "ticket_id">): Record<string, string> {
  return { "0x1": utf8Hex(src.event_id), "0x2": src.hold_hash.toLowerCase(), "0x3": utf8Hex(src.ticket_id) };
}

export async function runForwarder(ctx: Ctx): Promise<JobReport> {
  const report = newReport("forwarder");
  enqueueForfeits(ctx, report);

  const now = ctx.clock.now();
  const pending = ctx.db
    .prepare("SELECT * FROM keysends WHERE purpose = ? AND state = 'pending' ORDER BY created_at")
    .all(FORFEIT_PURPOSE) as KeysendRow[];
  for (const row of pending) {
    if (row.attempts > 0 && row.updated_at + backoffMs(row.attempts, KEYSEND_RETRY_BASE_MS, KEYSEND_RETRY_MAX_MS) > now) continue;
    report.examined++;
    try {
      await sendForfeit(ctx, row, report);
    } catch (err) {
      report.errors++;
      report.notes.push(`keysend ${row.id}: ${errMsg(err)}`);
    }
  }

  const sent = ctx.db
    .prepare("SELECT * FROM keysends WHERE purpose = ? AND state = 'sent' ORDER BY updated_at")
    .all(FORFEIT_PURPOSE) as KeysendRow[];
  for (const row of sent) {
    report.examined++;
    try {
      await checkForfeit(ctx, row, report);
    } catch (err) {
      report.errors++;
      report.notes.push(`keysend ${row.id}: ${errMsg(err)}`);
    }
  }
  return report;
}

/** Writes one outbox row per settled hub-received hold that should reach a host node. */
function enqueueForfeits(ctx: Ctx, report: JobReport): void {
  const settled = ctx.db
    .prepare(
      `${SOURCE_SQL} WHERE h.state = 'settled' AND h.receiver = 'hub'
         AND NOT EXISTS (SELECT 1 FROM keysends k WHERE k.source_hold_id = h.id AND k.purpose = ?)`,
    )
    .all(FORFEIT_PURPOSE) as ForfeitSource[];
  for (const src of settled) {
    if (src.forfeit_destination !== "host") {
      noteOnce(ctx, src.hold_id, "forfeit_retained_charity", "no charity node configured; forfeit stays on the hub");
      continue;
    }
    if (!src.node_pubkey) {
      noteOnce(ctx, src.hold_id, "forfeit_retained_no_host_node", "host has no node; forfeit stays recorded on the hub");
      continue;
    }
    const pubkey = src.node_pubkey;
    const inserted = tx(ctx.db, () => {
      const now = ctx.clock.now();
      const id = randomId();
      const res = ctx.db
        .prepare(
          `INSERT INTO keysends (id, payment_hash, target_pubkey, amount_shannons, purpose, source_hold_id, state, attempts, created_at, updated_at)
           SELECT ?, NULL, ?, ?, ?, ?, 'pending', 0, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM keysends WHERE source_hold_id = ? AND purpose = ?)`,
        )
        .run(id, pubkey, src.amount_shannons, FORFEIT_PURPOSE, src.hold_id, now, now, src.hold_id, FORFEIT_PURPOSE);
      if (res.changes === 1) audit(ctx, "worker", "keysend", id, "queued", { hold_id: src.hold_id, amount: src.amount_shannons });
      return res.changes === 1;
    });
    if (inserted) report.changed++;
  }
}

function noteOnce(ctx: Ctx, holdId: string, action: string, note: string): void {
  const seen = ctx.db.prepare("SELECT 1 FROM audit_log WHERE entity = 'hold' AND entity_id = ? AND action = ?").get(holdId, action);
  if (!seen) audit(ctx, "worker", "hold", holdId, action, { note });
}

function loadSource(ctx: Ctx, row: KeysendRow): ForfeitSource | undefined {
  return ctx.db.prepare(`${SOURCE_SQL} WHERE h.id = ?`).get(row.source_hold_id) as ForfeitSource | undefined;
}

async function sendForfeit(ctx: Ctx, row: KeysendRow, report: JobReport): Promise<void> {
  const src = loadSource(ctx, row);
  if (!src) {
    markFailed(ctx, row, "source hold not found", report);
    return;
  }
  // Before any retry, make sure an earlier attempt is not alive on the hub after all.
  if (row.attempts > 0) {
    const existing = await findForfeitPayment(ctx, src.hold_hash);
    if (existing && existing.status !== "Failed") {
      adoptPayment(ctx, row, existing, report);
      return;
    }
  }
  // Claim the attempt first: from here on a crash leaves `sent` with no hash, which is never
  // retried automatically.
  const claimed = ctx.db
    .prepare(
      `UPDATE keysends SET state = 'sent', attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ? AND state = 'pending'`,
    )
    .run(OUTCOME_UNKNOWN, ctx.clock.now(), row.id);
  if (claimed.changes !== 1) return;
  const attempt = row.attempts + 1;
  const params: SendPaymentParams = {
    target_pubkey: row.target_pubkey,
    amount: toHex(BigInt(row.amount_shannons)),
    keysend: true,
    custom_records: forfeitRecords(src),
  };
  let res: PaymentResult;
  try {
    res = await ctx.fiber.hub.sendPayment(params);
  } catch (err) {
    if (provablyNotSent(err)) {
      report.errors++;
      retryOrFail(ctx, { ...row, attempts: attempt }, errMsg(err), report);
    } else {
      // Lost response or timeout: the keysend may be in flight. Never send again from here.
      report.errors++;
      ctx.db
        .prepare("UPDATE keysends SET last_error = ?, updated_at = ? WHERE id = ? AND state = 'sent'")
        .run(`${OUTCOME_UNKNOWN}: ${errMsg(err)}`, ctx.clock.now(), row.id);
      audit(ctx, "worker", "keysend", row.id, "outcome_unknown", { error: errMsg(err), attempt });
      report.notes.push(`keysend ${row.id} outcome unknown; will look it up, not resend`);
    }
    return;
  }
  ctx.db
    .prepare("UPDATE keysends SET payment_hash = ?, last_error = NULL, updated_at = ? WHERE id = ? AND state = 'sent'")
    .run(res.payment_hash, ctx.clock.now(), row.id);
  audit(ctx, "worker", "keysend", row.id, "sent", { payment_hash: res.payment_hash, status: res.status, attempt });
  applyStatus(ctx, { ...row, attempts: attempt, payment_hash: res.payment_hash, state: "sent" }, res.status, res.failed_error ?? null, report);
}

async function checkForfeit(ctx: Ctx, row: KeysendRow, report: JobReport): Promise<void> {
  if (row.payment_hash) {
    const p = await ctx.fiber.hub.getPayment(row.payment_hash);
    if (p) {
      applyStatus(ctx, row, p.status, p.failed_error ?? null, report);
      return;
    }
  } else {
    // The attempt's outcome is unknown: find it by its receipt rather than guess.
    const src = loadSource(ctx, row);
    const found = src ? await findForfeitPayment(ctx, src.hold_hash) : null;
    if (found) {
      adoptPayment(ctx, row, found, report);
      return;
    }
  }
  if (ctx.clock.now() - row.updated_at >= UNKNOWN_OUTCOME_ALARM_MS && !alarmOpen(ctx, "hold", row.source_hold_id, KEYSEND_UNKNOWN_ALARM)) {
    raiseAlarm(ctx, "hold", row.source_hold_id, "critical", KEYSEND_UNKNOWN_ALARM);
    report.notes.push(`keysend ${row.id}: outcome still unknown, alarm raised`);
  }
}

function adoptPayment(ctx: Ctx, row: KeysendRow, p: PaymentWithRecords, report: JobReport): void {
  ctx.db
    .prepare("UPDATE keysends SET state = 'sent', payment_hash = ?, last_error = NULL, updated_at = ? WHERE id = ? AND state IN ('pending', 'sent')")
    .run(p.payment_hash, ctx.clock.now(), row.id);
  audit(ctx, "worker", "keysend", row.id, "recovered", { payment_hash: p.payment_hash, status: p.status });
  applyStatus(ctx, { ...row, payment_hash: p.payment_hash, state: "sent" }, p.status, p.failed_error ?? null, report);
}

function applyStatus(ctx: Ctx, row: KeysendRow, status: PaymentStatus, failedError: string | null, report: JobReport): void {
  if (status === "Success") {
    const res = ctx.db
      .prepare("UPDATE keysends SET state = 'succeeded', last_error = NULL, updated_at = ? WHERE id = ? AND state = 'sent'")
      .run(ctx.clock.now(), row.id);
    if (res.changes === 1) {
      audit(ctx, "worker", "keysend", row.id, "succeeded", { payment_hash: row.payment_hash, hold_id: row.source_hold_id });
      clearAlarm(ctx, "hold", row.source_hold_id, KEYSEND_UNKNOWN_ALARM);
      report.changed++;
    }
  } else if (status === "Failed") {
    // fnn's Failed is final for that payment hash: nothing moved, so a fresh keysend is safe.
    report.errors++;
    const res = ctx.db
      .prepare("UPDATE keysends SET state = 'pending', updated_at = ? WHERE id = ? AND state = 'sent'")
      .run(ctx.clock.now(), row.id);
    if (res.changes === 1) retryOrFail(ctx, { ...row, state: "pending" }, `payment failed: ${failedError ?? "unknown"}`, report);
  }
}

function retryOrFail(ctx: Ctx, row: KeysendRow, message: string, report: JobReport): void {
  if (row.attempts >= MAX_KEYSEND_ATTEMPTS) {
    markFailed(ctx, row, message, report);
    return;
  }
  ctx.db
    .prepare("UPDATE keysends SET state = 'pending', last_error = ?, updated_at = ? WHERE id = ? AND state IN ('pending', 'sent')")
    .run(message, ctx.clock.now(), row.id);
  audit(ctx, "worker", "keysend", row.id, "attempt_failed", { error: message, attempt: row.attempts });
  report.notes.push(`keysend ${row.id} attempt ${row.attempts} failed: ${message}`);
}

function markFailed(ctx: Ctx, row: KeysendRow, message: string, report: JobReport): void {
  ctx.db
    .prepare("UPDATE keysends SET state = 'failed', last_error = ?, updated_at = ? WHERE id = ? AND state IN ('pending', 'sent')")
    .run(message, ctx.clock.now(), row.id);
  raiseAlarm(ctx, "hold", row.source_hold_id, "critical", KEYSEND_FAILED_ALARM);
  audit(ctx, "worker", "keysend", row.id, "failed", { error: message, attempts: row.attempts });
  report.notes.push(`keysend ${row.id} failed: ${message}`);
}

/**
 * True when the hub certainly did not start a payment: it answered with a JSON-RPC error, or
 * refused the request (rate limit, auth). A timeout, a dropped connection or a 5xx is not proof.
 */
function provablyNotSent(err: unknown): boolean {
  if (!(err instanceof FiberRpcError)) return false;
  if (err.code !== undefined) return true;
  return err.httpStatus === 429 || err.httpStatus === 401 || err.httpStatus === 403;
}

function recordsOf(p: PaymentWithRecords): Record<string, string> {
  const cr = p.custom_records;
  if (!cr) return {};
  if ("data" in cr && cr.data && typeof cr.data === "object") return cr.data;
  return cr as Record<string, string>;
}

/**
 * Finds the hub payment carrying this forfeit's receipt (custom record 0x2 = the hold's payment
 * hash). Returns null when list_payments is unavailable or nothing matches.
 */
async function findForfeitPayment(ctx: Ctx, holdHash: string): Promise<PaymentWithRecords | null> {
  const want = holdHash.toLowerCase();
  let after: string | undefined;
  let best: PaymentWithRecords | null = null;
  for (let page = 0; page < 20; page++) {
    let res: { payments?: PaymentWithRecords[]; last_cursor?: string | null };
    try {
      res = (await ctx.fiber.hub.listPayments({ limit: 100, after: after ?? null })) as typeof res;
    } catch {
      return best;
    }
    const payments = res.payments ?? [];
    for (const p of payments) {
      if (recordsOf(p)["0x2"]?.toLowerCase() !== want) continue;
      // Prefer a live or successful payment over earlier failed attempts.
      if (!best || best.status === "Failed") best = p;
    }
    if (payments.length < 100 || !res.last_cursor || res.last_cursor === after) return best;
    after = res.last_cursor;
  }
  return best;
}
