// Minimum seats decision. At an event's decision time the seats held then are counted (server
// time decides, see services/quorum.ts): enough and the event is confirmed; too few and it is
// cancelled through the same path as a host cancel, so every hold is released (nothing moves),
// RSVPs and the waitlist close and the attendance log records why. Idempotent: the decision and
// the status change are one guarded transaction, and a crash before the cancels went out is
// finished here (and by the guard job) on the next run.
import { audit } from "../audit";
import type { Ctx } from "../context";
import type { EventRow } from "../db/rows";
import { closeEvent } from "../services/events";
import { requestCancel } from "../services/holds";
import { quorumCount } from "../services/quorum";
import { errMsg, newReport, withHold, type JobReport } from "./util";

export const QUORUM_INTERVAL_MS = 15_000;

export type QuorumDecision = "met" | "cancelled" | "skipped";

/** Decides one event whose decision time has passed. Safe to call again. */
export async function decideQuorum(ctx: Ctx, eventId: string): Promise<QuorumDecision> {
  let met = false;
  const res = await closeEvent(ctx, eventId, {
    actor: "worker",
    reason: "quorum_not_met",
    decide: (ev: EventRow) => {
      if (ev.status !== "published" || ev.quorum_min === null || ev.quorum_decide_at === null) return false;
      if (ev.quorum_met_at !== null || ev.quorum_failed_at !== null) return false;
      const now = ctx.clock.now();
      if (now < ev.quorum_decide_at) return false;
      const held = quorumCount(ctx, ev.id, ev.quorum_decide_at);
      if (held < ev.quorum_min) return true;
      const ok = ctx.db
        .prepare(
          `UPDATE events SET quorum_met_at = ?, version = version + 1, updated_at = ?
           WHERE id = ? AND status = 'published' AND quorum_met_at IS NULL AND quorum_failed_at IS NULL`,
        )
        .run(now, now, ev.id);
      if (ok.changes === 1) {
        met = true;
        audit(ctx, "worker", "event", ev.id, "quorum_met", { min: ev.quorum_min, held });
      }
      return false;
    },
  });
  if (res.closed) return "cancelled";
  return met ? "met" : "skipped";
}

export async function runQuorum(ctx: Ctx): Promise<JobReport> {
  const report = newReport("quorum");
  const now = ctx.clock.now();
  const due = ctx.db
    .prepare(
      `SELECT id FROM events WHERE status = 'published' AND quorum_min IS NOT NULL
         AND quorum_met_at IS NULL AND quorum_failed_at IS NULL AND quorum_decide_at <= ?
       ORDER BY quorum_decide_at`,
    )
    .all(now) as { id: string }[];
  for (const { id } of due) {
    report.examined++;
    try {
      const decision = await decideQuorum(ctx, id);
      if (decision !== "skipped") {
        report.changed++;
        report.notes.push(`event ${id}: ${decision === "met" ? "minimum reached, confirmed" : "minimum not reached, cancelled"}`);
      }
    } catch (err) {
      report.errors++;
      report.notes.push(`event ${id}: ${errMsg(err)}`);
    }
  }

  // Cancels the decision queued but never sent (the process stopped in between).
  const stranded = ctx.db
    .prepare(
      `SELECT h.id FROM holds h JOIN rsvps r ON r.id = h.rsvp_id JOIN events e ON e.id = r.event_id
       WHERE e.status = 'cancelled' AND e.quorum_failed_at IS NOT NULL AND h.state IN ('invoice_pending', 'invoice_open', 'held', 'unknown')`,
    )
    .all() as { id: string }[];
  for (const { id } of stranded) {
    report.examined++;
    try {
      await withHold(id, async () => {
        const after = await requestCancel(ctx, id, "quorum_not_met", "worker");
        if (after.state === "cancelled") report.changed++;
      });
    } catch (err) {
      report.errors++;
      report.notes.push(`quorum hold ${id}: ${errMsg(err)}`);
    }
  }
  return report;
}
