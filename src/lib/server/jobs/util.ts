// Shared plumbing for worker jobs: reports, bounded concurrency, system_state, per-hold
// exclusivity and backoff. Jobs read time only from ctx.clock so tests can drive them with a
// fake clock, and they never write hold transitions themselves (services/holds.ts does).
import type { Ctx } from "../context";
import type { HoldRow } from "../db/rows";
import type { ObserveResult } from "../services/holds";

export interface JobReport {
  job: string;
  /** Rows (holds, events, transfers...) the run looked at. */
  examined: number;
  /** Rows whose state this run changed. */
  changed: number;
  /** RPC or processing errors; a job keeps going past them and retries on its next run. */
  errors: number;
  /** Short notes for logs and the health endpoint. Never secrets. */
  notes: string[];
}

export function newReport(job: string): JobReport {
  return { job, examined: 0, changed: 0, errors: 0, notes: [] };
}

export function errMsg(err: unknown): string {
  return (err instanceof Error ? err.message : String(err)).slice(0, 300);
}

/**
 * Runs `fn` over `items` with at most `limit` in flight. Errors thrown by `fn` are collected
 * rather than aborting the batch, so one bad row never starves the rest.
 */
export async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<unknown[]> {
  const errors: unknown[] = [];
  let next = 0;
  const lanes = Array.from({ length: Math.max(0, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const item = items[next++] as T;
      try {
        await fn(item);
      } catch (err) {
        errors.push(err);
      }
    }
  });
  await Promise.all(lanes);
  return errors;
}

/** Exponential backoff: base, 2x base, 4x base... capped at max. `attempt` counts from 1. */
export function backoffMs(attempt: number, baseMs: number, maxMs: number): number {
  return Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt - 1));
}

// ---------- system_state ----------

export function getSystemState(ctx: Pick<Ctx, "db">, key: string): string | null {
  const row = ctx.db.prepare("SELECT value FROM system_state WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSystemState(ctx: Pick<Ctx, "db" | "clock">, key: string, value: string): void {
  ctx.db
    .prepare(
      `INSERT INTO system_state (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(key, value, ctx.clock.now());
}

// ---------- alarms ----------

/** True when an uncleared alarm with this exact scope, id and message exists. */
export function alarmOpen(ctx: Pick<Ctx, "db">, scope: string, scopeId: string | null, message: string): boolean {
  return (
    ctx.db
      .prepare("SELECT 1 FROM alarms WHERE scope = ? AND scope_id = ? AND message = ? AND cleared_at IS NULL")
      .get(scope, scopeId ?? "", message) !== undefined
  );
}

/** Level of an uncleared alarm, or null. Used so a periodic warn never downgrades a critical. */
export function openAlarmLevel(ctx: Pick<Ctx, "db">, scope: string, scopeId: string | null, message: string): string | null {
  const row = ctx.db
    .prepare("SELECT level FROM alarms WHERE scope = ? AND scope_id = ? AND message = ? AND cleared_at IS NULL")
    .get(scope, scopeId ?? "", message) as { level: string } | undefined;
  return row?.level ?? null;
}

// ---------- per-hold exclusivity ----------

// Several jobs (poller, guard, settlement, reconciliation) may reach the same hold in one tick.
// The state machine keeps that correct, but running two jobs on one hold at once would send
// duplicate cancel or settle RPCs, so within this process one job at a time owns a hold.
const busyHolds = new Set<string>();

/** Runs `fn` while owning the hold; returns false (without running) if another job owns it. */
export async function withHold(holdId: string, fn: () => Promise<void>): Promise<boolean> {
  if (busyHolds.has(holdId)) return false;
  busyHolds.add(holdId);
  try {
    await fn();
    return true;
  } finally {
    busyHolds.delete(holdId);
  }
}

// ---------- observeHold outcome ----------

export interface ObserveFailure {
  message: string;
  rateLimited: boolean;
}

/**
 * observeHold swallows a failed get_invoice (it records last_error and returns status null).
 * This tells such a failure apart from a successful read: the state did not move, no fresh
 * invoice status was recorded, and last_error names get_invoice.
 */
export function observeFailure(before: HoldRow, after: ObserveResult): ObserveFailure | null {
  if (after.error !== undefined) {
    const e = after.error as { message?: string; httpStatus?: number };
    const message = e.message ?? String(after.error);
    return { message, rateLimited: e.httpStatus === 429 || /\bHTTP 429\b/.test(message) };
  }
  if (after.status !== null || after.hold.state !== before.state) return null;
  const err = after.hold.last_error;
  if (!err || !err.startsWith("get_invoice:")) return null;
  if (after.hold.invoice_status_at !== before.invoice_status_at) return null;
  return { message: err, rateLimited: /\bHTTP 429\b/.test(err) };
}

/** Node a hold's RPCs go to, as a stable key for backoff bookkeeping. */
export function receiverKey(receiver: "host" | "hub", hostId: string, hostMode: string | null): string {
  return receiver === "hub" || hostMode !== "host_node" ? "hub" : `host:${hostId}`;
}
