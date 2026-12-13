// Hold poller. fnn v0.10.1 has no invoice subscription, so every hold is polled: holds in
// transition every run (2 s), steady `held` holds every 30 s, spread across runs so a large
// event never fires a burst. Each node also has a semaphore of 8 in its transport; this job
// keeps at most 4 observations in flight and backs off per node on HTTP 429 or unreachability.
import type { Ctx } from "../context";
import type { HoldRow } from "../db/rows";
import { getHold, observeHold } from "../services/holds";
import { backoffMs, mapLimit, newReport, observeFailure, receiverKey, withHold, type JobReport } from "./util";

export const POLL_INTERVAL_MS = 2_000;
export const STEADY_INTERVAL_MS = 30_000;
export const POLL_CONCURRENCY = 4;
/**
 * An invoice nobody has reported paying for this long is polled at the steady rate: the guest
 * most likely left, and invoice expiry or the seat lease will end it.
 */
export const IDLE_INVOICE_MS = 5 * 60_000;
export const BACKOFF_BASE_MS = 2_000;
export const BACKOFF_MAX_MS = 60_000;

const TRANSITIONAL = ["invoice_pending", "invoice_open", "cancel_requested", "settle_requested", "unknown"] as const;

interface NodeBackoff {
  failures: number;
  until: number;
}

export interface PollerState {
  backoff: Map<string, NodeBackoff>;
}

const states = new WeakMap<Ctx, PollerState>();

export function pollerState(ctx: Ctx): PollerState {
  let s = states.get(ctx);
  if (!s) {
    s = { backoff: new Map() };
    states.set(ctx, s);
  }
  return s;
}

interface Candidate {
  id: string;
  state: HoldRow["state"];
  receiver: "host" | "hub";
  host_id: string;
  host_mode: string | null;
}

export interface PollerOptions {
  state?: PollerState;
  /** How often the scheduler runs this job; steady holds are spread over STEADY / cadence runs. */
  cadenceMs?: number;
}

export async function runPoller(ctx: Ctx, opts: PollerOptions = {}): Promise<JobReport> {
  const report = newReport("poller");
  const state = opts.state ?? pollerState(ctx);
  const cadence = opts.cadenceMs ?? POLL_INTERVAL_MS;
  const now = ctx.clock.now();

  const select = `SELECT h.id, h.state, h.receiver, e.host_id, ho.mode AS host_mode
    FROM holds h JOIN rsvps r ON r.id = h.rsvp_id JOIN events e ON e.id = r.event_id JOIN hosts ho ON ho.id = e.host_id`;
  const transitional = ctx.db
    .prepare(
      `${select} WHERE h.state IN (${TRANSITIONAL.map(() => "?").join(",")})
         AND NOT (h.state = 'invoice_open' AND h.payment_sent_at IS NULL AND h.created_at < ?
                  AND h.invoice_status_at IS NOT NULL AND h.invoice_status_at > ?)
       ORDER BY h.updated_at`,
    )
    .all(...TRANSITIONAL, now - IDLE_INVOICE_MS, now - STEADY_INTERVAL_MS) as Candidate[];

  // Steady holds: only those not read for STEADY_INTERVAL_MS, stalest first, and no more per run
  // than an even share, so N held holds cost about N / 15 reads per 2 s run.
  const heldTotal = (ctx.db.prepare("SELECT COUNT(*) AS n FROM holds WHERE state = 'held'").get() as { n: number }).n;
  const share = Math.max(1, Math.ceil((heldTotal * cadence) / STEADY_INTERVAL_MS));
  const steady = ctx.db
    .prepare(
      `${select} WHERE h.state = 'held' AND (h.invoice_status_at IS NULL OR h.invoice_status_at <= ?)
       ORDER BY COALESCE(h.invoice_status_at, 0), h.id LIMIT ?`,
    )
    .all(now - STEADY_INTERVAL_MS, share) as Candidate[];

  const items = [...transitional, ...steady];
  let skipped = 0;
  const failures = await mapLimit(items, POLL_CONCURRENCY, async (c) => {
    const key = receiverKey(c.receiver, c.host_id, c.host_mode);
    const b = state.backoff.get(key);
    if (b && b.until > ctx.clock.now()) {
      skipped++;
      return;
    }
    const ran = await withHold(c.id, async () => {
      const before = getHold(ctx, c.id);
      if (!before || before.state !== c.state) return;
      report.examined++;
      const res = await observeHold(ctx, c.id, "worker");
      if (res.changed) report.changed++;
      const failure = observeFailure(before, res);
      if (failure) {
        report.errors++;
        noteFailure(ctx, state, key, failure.rateLimited, report);
      } else {
        state.backoff.delete(key);
      }
    });
    if (!ran) skipped++;
  });
  report.errors += failures.length;
  if (skipped > 0) report.notes.push(`${skipped} deferred (backoff or busy)`);
  return report;
}

function noteFailure(ctx: Ctx, state: PollerState, key: string, rateLimited: boolean, report: JobReport): void {
  const now = ctx.clock.now();
  const prev = state.backoff.get(key);
  // Concurrent observations of one node fail together; count that as one failure.
  if (prev && prev.until > now) return;
  const failures = (prev?.failures ?? 0) + 1;
  const wait = backoffMs(failures, BACKOFF_BASE_MS, BACKOFF_MAX_MS);
  state.backoff.set(key, { failures, until: now + wait });
  report.notes.push(`${key} ${rateLimited ? "rate limited (429)" : "unreachable"}; backing off ${Math.round(wait / 1000)} s`);
}
