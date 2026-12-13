// Startup reconciliation: runs before any hold job, and again when the hub comes back after an
// outage. Every live hold is re-read from its receiving node (and the hub's pending TLCs), so a
// crash between a database write and an RPC never leaves a hold in a state the node disagrees
// with: Received becomes held with the guard re-armed from the real TLC expiry, Cancelled and
// Paid are recorded, and pending cancels and settles are sent again. Nothing here restarts fnn.
import { audit } from "../audit";
import type { Ctx } from "../context";
import { getHold, LIVE_HOLD_STATES, observeHold, repairSplitAttempts, requestCancel } from "../services/holds";
import { backoffMs, errMsg, mapLimit, newReport, observeFailure, setSystemState, withHold, type JobReport } from "./util";

export const RECONCILE_CONCURRENCY = 4;

export interface ReconcileSummary {
  at: number;
  /** Holds examined against node state. */
  rebuilt: number;
  /** Holds whose state changed as a result. */
  changed: number;
  /** Holds whose node could not be read this time (left as they were; the poller retries). */
  unreadable: number;
  /** Checked-in RSVPs whose cancel had never been confirmed, now sent again. */
  checkinCancels: number;
  message: string;
}

export interface ReconcileReport extends JobReport {
  hubReachable: boolean;
  summary: ReconcileSummary | null;
}

export async function runReconcile(ctx: Ctx): Promise<ReconcileReport> {
  const report: ReconcileReport = { ...newReport("reconcile"), hubReachable: false, summary: null };
  try {
    await ctx.fiber.hub.nodeInfo();
  } catch (err) {
    // Without the hub no expiry can be read and no hub-received hold can be resolved: pause new
    // locks (the web app reads payments_paused) and let the caller retry.
    setSystemState(ctx, "payments_paused", "1");
    setSystemState(ctx, "hub_ok", "0");
    report.errors++;
    report.notes.push(`hub unreachable: ${errMsg(err)}`);
    return report;
  }
  report.hubReachable = true;

  const live = ctx.db
    .prepare(`SELECT id FROM holds WHERE state IN (${LIVE_HOLD_STATES.map(() => "?").join(",")}) ORDER BY created_at`)
    .all(...LIVE_HOLD_STATES) as { id: string }[];
  let unreadable = 0;
  const failures = await mapLimit(live, RECONCILE_CONCURRENCY, async ({ id }) => {
    await withHold(id, async () => {
      const before = getHold(ctx, id);
      if (!before) return;
      report.examined++;
      const res = await observeHold(ctx, id, "worker");
      if (res.changed) report.changed++;
      if (observeFailure(before, res)) unreadable++;
    });
  });
  report.errors += failures.length + unreadable;

  // A check-in moves its holds to cancel_requested in the same transaction, so a checked-in RSVP
  // with a hold still `held` means that move never happened (or a Received arrived afterwards).
  const stranded = ctx.db
    .prepare(
      `SELECT h.id FROM holds h JOIN rsvps r ON r.id = h.rsvp_id
       WHERE h.state = 'held' AND (r.state = 'checked_in' OR EXISTS (SELECT 1 FROM checkins c WHERE c.rsvp_id = r.id))`,
    )
    .all() as { id: string }[];
  let checkinCancels = 0;
  for (const { id } of stranded) {
    try {
      await withHold(id, async () => {
        const after = await requestCancel(ctx, id, "check_in", "worker", "high");
        checkinCancels++;
        if (after.state === "cancelled") report.changed++;
      });
    } catch (err) {
      report.errors++;
      report.notes.push(`check-in cancel for ${id} failed: ${errMsg(err)}`);
    }
  }

  // A crash between the two parts of a partial-forfeit bond: release the part left alone.
  try {
    report.changed += await repairSplitAttempts(ctx);
  } catch (err) {
    report.errors++;
    report.notes.push(`two-part repair failed: ${errMsg(err)}`);
  }

  const at = ctx.clock.now();
  const summary: ReconcileSummary = {
    at,
    rebuilt: report.examined,
    changed: report.changed,
    unreadable,
    checkinCancels,
    message: `Rebuilt ${report.examined} ${report.examined === 1 ? "hold" : "holds"} from node state`,
  };
  report.summary = summary;
  setSystemState(ctx, "last_reconciliation", JSON.stringify(summary));
  setSystemState(ctx, "hub_ok", "1");
  setSystemState(ctx, "payments_paused", "0");
  audit(ctx, "worker", "system", "reconciliation", "reconciled", { ...summary });
  report.notes.push(summary.message);
  return report;
}

export interface ReconcileRetryOptions {
  /** Waits `ms` (real time in the worker, a clock advance in tests); rejects or returns early on abort. */
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  baseDelayMs?: number;
  maxDelayMs?: number;
  onRetry?: (attempt: number, delayMs: number, report: ReconcileReport) => void;
}

/** Retries reconciliation with exponential backoff until the hub answers (or the signal aborts). */
export async function reconcileUntilReachable(ctx: Ctx, opts: ReconcileRetryOptions): Promise<ReconcileReport> {
  for (let attempt = 1; ; attempt++) {
    const report = await runReconcile(ctx);
    if (report.hubReachable || opts.signal?.aborted) return report;
    const delay = backoffMs(attempt, opts.baseDelayMs ?? 1_000, opts.maxDelayMs ?? 30_000);
    opts.onRetry?.(attempt, delay, report);
    await opts.sleep(delay, opts.signal);
    if (opts.signal?.aborted) return report;
  }
}
