// Deadline guard. fnn fails a held TLC back on its own at expiry minus ~161 minutes; Vowd never
// lets that happen silently. Every hold still unresolved at its guard time (fail-back minus
// 30 min) is cancelled, an alarm fires an hour before, and any hold whose cancel or settle is
// still unconfirmed close to the fail-back point raises a critical alarm.
import { raiseAlarm } from "../audit";
import type { Ctx } from "../context";
import type { HoldRow } from "../db/rows";
import type { CancelReason } from "@/lib/shared/domain";
import { GUARD_MARGIN_MS, RECEIVER_FAILBACK_MS } from "@/lib/shared/timing";
import { requestCancel } from "../services/holds";
import { errMsg, newReport, openAlarmLevel, withHold, type JobReport } from "./util";

export const GUARD_INTERVAL_MS = 60_000;
/** Must match the message services/holds.ts clears when a hold resolves. */
export const DEADLINE_ALARM = "Hold is close to its deadline";
export const FAILBACK_ALARM = "Hold is near its fail-back point and is still unresolved";
export const FAILBACK_ALARM_LEAD_MS = 10 * 60_000;

const GUARD_FROM_EXPECTED_MS = RECEIVER_FAILBACK_MS + GUARD_MARGIN_MS;

interface GuardRow extends Pick<HoldRow, "id" | "state" | "guard_at" | "alarm_at" | "expected_tlc_expiry"> {
  effective_guard_at: number;
  no_checkin_alerted_at: number | null;
  host_confirmed_at: number | null;
  event_has_checkin: number;
}

export async function runGuard(ctx: Ctx): Promise<JobReport> {
  const report = newReport("guard");
  const now = ctx.clock.now();

  // A cancelled event releases every hold at once; if the process stopped between marking the
  // event cancelled and sending the cancels, finish them here rather than waiting for the guard.
  // The event records why it closed, so the log and the guest's ticket say the same either way.
  const orphaned = ctx.db
    .prepare(
      `SELECT h.id, e.quorum_failed_at FROM holds h JOIN rsvps r ON r.id = h.rsvp_id JOIN events e ON e.id = r.event_id
       WHERE e.status = 'cancelled' AND h.state IN ('invoice_open', 'held', 'unknown')`,
    )
    .all() as { id: string; quorum_failed_at: number | null }[];
  for (const { id, quorum_failed_at } of orphaned) {
    report.examined++;
    try {
      await withHold(id, async () => {
        const after = await requestCancel(ctx, id, quorum_failed_at !== null ? "quorum_not_met" : "event_cancelled", "worker");
        if (after.state === "cancelled") report.changed++;
      });
    } catch (err) {
      report.errors++;
      report.notes.push(`cancelled-event hold ${id}: ${errMsg(err)}`);
    }
  }

  // Holds not yet observed as Received have no real guard time; use the one implied by the
  // expected expiry, which is earlier than the real one (the TLC can only arrive after the lock).
  const due = ctx.db
    .prepare(
      `SELECT h.id, h.state, h.guard_at, h.alarm_at, h.expected_tlc_expiry,
              COALESCE(h.guard_at, h.expected_tlc_expiry - ?) AS effective_guard_at,
              e.no_checkin_alerted_at, e.host_confirmed_at,
              (EXISTS (SELECT 1 FROM checkins c JOIN rsvps r2 ON r2.id = c.rsvp_id WHERE r2.event_id = e.id)
                OR EXISTS (SELECT 1 FROM late_admits l JOIN rsvps r3 ON r3.id = l.rsvp_id WHERE r3.event_id = e.id)) AS event_has_checkin
       FROM holds h JOIN rsvps r ON r.id = h.rsvp_id JOIN events e ON e.id = r.event_id
       WHERE h.state IN ('held', 'unknown', 'invoice_open', 'invoice_pending')
         AND COALESCE(h.guard_at, h.expected_tlc_expiry - ?) <= ?
       ORDER BY effective_guard_at`,
    )
    .all(GUARD_FROM_EXPECTED_MS, GUARD_FROM_EXPECTED_MS, now) as GuardRow[];

  for (const row of due) {
    report.examined++;
    // An event flagged for having no check-ins (and still unconfirmed) returns its held holds
    // under that reason, so the public log says why rather than just "guard".
    const flagged = row.no_checkin_alerted_at !== null && row.host_confirmed_at === null && !row.event_has_checkin;
    const reason: CancelReason = flagged && row.state === "held" ? "no_checkins" : "guard";
    try {
      const ran = await withHold(row.id, async () => {
        const after = await requestCancel(ctx, row.id, reason, "worker", "high");
        if (after.state === "cancelled") {
          report.changed++;
        } else if (after.state === "cancel_requested") {
          report.errors++;
          raiseAlarm(ctx, "hold", row.id, "critical", DEADLINE_ALARM);
          report.notes.push(`guard cancel for ${row.id} not confirmed: ${after.last_error ?? "pending"}`);
        }
      });
      if (!ran) report.notes.push(`hold ${row.id} busy; guard retries next run`);
    } catch (err) {
      report.errors++;
      raiseAlarm(ctx, "hold", row.id, "critical", DEADLINE_ALARM);
      report.notes.push(`guard cancel for ${row.id} failed: ${errMsg(err)}`);
    }
  }

  // Early warning an hour before the guard. Only raised once: re-raising would turn a critical
  // (set when a guard cancel failed) back into a warn.
  const warn = ctx.db
    .prepare("SELECT id FROM holds WHERE state = 'held' AND alarm_at IS NOT NULL AND alarm_at <= ?")
    .all(now) as { id: string }[];
  for (const { id } of warn) {
    if (openAlarmLevel(ctx, "hold", id, DEADLINE_ALARM) === null) {
      raiseAlarm(ctx, "hold", id, "warn", DEADLINE_ALARM);
      report.notes.push(`deadline alarm for ${id}`);
    }
  }

  // A cancel or settle still unconfirmed this close to fail-back means the node is not acting
  // on our requests; the poller keeps retrying, a human needs to know now.
  const late = ctx.db
    .prepare(
      `SELECT id FROM holds
       WHERE state IN ('cancel_requested', 'settle_requested')
         AND COALESCE(fail_back_at, expected_tlc_expiry - ?) - ? <= ?`,
    )
    .all(RECEIVER_FAILBACK_MS, FAILBACK_ALARM_LEAD_MS, now) as { id: string }[];
  for (const { id } of late) {
    if (openAlarmLevel(ctx, "hold", id, FAILBACK_ALARM) === null) {
      raiseAlarm(ctx, "hold", id, "critical", FAILBACK_ALARM);
      report.errors++;
      report.notes.push(`fail-back alarm for ${id}`);
    }
  }

  // Resolved holds no longer need their alarms. The state machine clears the deadline alarm on
  // cancel and settle; this also covers holds that ended as failed, and the fail-back alarm.
  const cleared = ctx.db
    .prepare(
      `UPDATE alarms SET cleared_at = ?
       WHERE scope = 'hold' AND cleared_at IS NULL AND message IN (?, ?)
         AND scope_id IN (SELECT id FROM holds WHERE state IN ('cancelled', 'settled', 'failed'))`,
    )
    .run(now, DEADLINE_ALARM, FAILBACK_ALARM);
  if (cleared.changes > 0) report.notes.push(`cleared ${cleared.changes} resolved hold alarms`);
  return report;
}
