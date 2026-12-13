// No-show settlement at end plus grace. A hold is only ever kept when there is evidence the
// event happened: at least one check-in, or the host confirming it. With neither, nothing is
// settled; the host is alerted and the guard returns every hold before its deadline. A hash with
// a check-in is never settled (requestSettle enforces that inside its transaction). Guests
// admitted after the doors closed came (that is evidence too), and their holds are kept through
// requestLateSettle, a separate guarded path.
import { audit, clearAlarm, raiseAlarm } from "../audit";
import type { Ctx } from "../context";
import { tx } from "../db";
import type { EventRow, HostRow, RsvpRow } from "../db/rows";
import { LIVE_HOLD_STATES, requestCancel, requestLateSettle, requestSettle, touch } from "../services/holds";
import { appendReceipt } from "../services/receipts";
import { mailTemplates, publicBase, queueEmail } from "../services/mail";
import { errMsg, newReport, withHold, type JobReport } from "./util";

export const SETTLE_INTERVAL_MS = 30_000;
export const NO_CHECKINS_ALARM = "No check-ins were recorded; holds will be returned unless the host confirms the event";

interface SettleCandidate {
  id: string;
  guard_at: number | null;
}

export async function runSettlement(ctx: Ctx): Promise<JobReport> {
  const report = newReport("settle");
  const now = ctx.clock.now();
  const events = ctx.db
    .prepare(
      `SELECT * FROM events
       WHERE status = 'published' AND settled_at IS NULL AND hold_profile != 'judge_sandbox'
         AND ends_at + grace_minutes * 60000 <= ?
       ORDER BY ends_at`,
    )
    .all(now) as EventRow[];

  for (const event of events) {
    report.examined++;
    try {
      await settleEvent(ctx, event, report);
    } catch (err) {
      report.errors++;
      report.notes.push(`event ${event.id}: ${errMsg(err)}`);
    }
  }
  return report;
}

async function settleEvent(ctx: Ctx, event: EventRow, report: JobReport): Promise<void> {
  const hasCheckin =
    ctx.db.prepare("SELECT 1 FROM checkins c JOIN rsvps r ON r.id = c.rsvp_id WHERE r.event_id = ? LIMIT 1").get(event.id) !== undefined ||
    ctx.db.prepare("SELECT 1 FROM late_admits l JOIN rsvps r ON r.id = l.rsvp_id WHERE r.event_id = ? LIMIT 1").get(event.id) !== undefined;
  const confirmed = event.host_confirmed_at !== null;

  if (hasCheckin || confirmed) {
    if (event.no_checkin_alerted_at !== null) clearAlarm(ctx, "event", event.id, NO_CHECKINS_ALARM);
    // Seats whose bond was waived have nothing to settle; a no-show (or a late release) is logged.
    const waived = recordWaivedNoShows(ctx, event);
    if (waived > 0) {
      report.changed += waived;
      report.notes.push(`event ${event.id}: ${waived} waived-bond no-shows logged, nothing to settle`);
    }
    // Holds of RSVPs with no check-in that are still held, plus late releases (they keep their
    // hold for settlement). Anything past its guard is left to the guard: settling that close
    // to the fail-back point could race the node returning the TLC.
    const candidates = ctx.db
      .prepare(
        `SELECT h.id, h.guard_at FROM holds h JOIN rsvps r ON r.id = h.rsvp_id
         WHERE r.event_id = ? AND h.state = 'held' AND h.part != 'rest'
           AND NOT EXISTS (SELECT 1 FROM checkins c WHERE c.rsvp_id = r.id)
           AND (r.state = 'held' OR (r.state = 'released' AND r.late_release = 1))
         ORDER BY h.created_at`,
      )
      .all(event.id) as SettleCandidate[];
    for (const c of candidates) {
      if (c.guard_at !== null && ctx.clock.now() >= c.guard_at) {
        report.notes.push(`hold ${c.id} is past its guard; left for the guard to return`);
        continue;
      }
      const ran = await withHold(c.id, async () => {
        const res = await requestSettle(ctx, c.id, "worker");
        if (res.ok && res.hold.state === "settled") report.changed++;
        else if (res.ok) {
          report.errors++;
          report.notes.push(`settle for ${c.id} sent but not confirmed: ${res.hold.last_error ?? "pending"}`);
        } else report.notes.push(`settle for ${c.id} refused: ${res.reason ?? "unknown"}`);
      });
      if (!ran) report.notes.push(`hold ${c.id} busy; settles next run`);
    }
    // Admitted after the doors closed: the hold is kept per the host's rule, on its own path.
    const late = ctx.db
      .prepare(
        `SELECT h.id, h.guard_at FROM holds h JOIN rsvps r ON r.id = h.rsvp_id
         WHERE r.event_id = ? AND h.state = 'held' AND r.state = 'admitted_late' AND h.part != 'rest'
           AND EXISTS (SELECT 1 FROM late_admits l WHERE l.rsvp_id = r.id)
           AND NOT EXISTS (SELECT 1 FROM checkins c WHERE c.rsvp_id = r.id)
         ORDER BY h.created_at`,
      )
      .all(event.id) as SettleCandidate[];
    // Partial forfeit: a late arrival's rest is released, never kept. The door released it; this
    // finishes any rest still held (a door transaction from before the rule, or a lost cancel).
    const rests = ctx.db
      .prepare(
        `SELECT h.id FROM holds h JOIN rsvps r ON r.id = h.rsvp_id
         WHERE r.event_id = ? AND h.state = 'held' AND h.part = 'rest' AND r.state = 'admitted_late'`,
      )
      .all(event.id) as { id: string }[];
    for (const { id } of rests) {
      await withHold(id, async () => {
        const after = await requestCancel(ctx, id, "late_rest", "worker");
        if (after.state === "cancelled") report.changed++;
      });
    }
    for (const c of late) {
      if (c.guard_at !== null && ctx.clock.now() >= c.guard_at) {
        report.notes.push(`hold ${c.id} is past its guard; left for the guard to return`);
        continue;
      }
      const ran = await withHold(c.id, async () => {
        const res = await requestLateSettle(ctx, c.id, "worker");
        if (res.ok && res.hold.state === "settled") report.changed++;
        else if (res.ok) {
          report.errors++;
          report.notes.push(`late settle for ${c.id} sent but not confirmed: ${res.hold.last_error ?? "pending"}`);
        } else report.notes.push(`late settle for ${c.id} refused: ${res.reason ?? "unknown"}`);
      });
      if (!ran) report.notes.push(`hold ${c.id} busy; settles next run`);
    }
  } else if (event.no_checkin_alerted_at === null && liveHoldCount(ctx, event.id) > 0) {
    alertNoCheckins(ctx, event);
    report.changed++;
    report.notes.push(`event ${event.id}: no check-ins and no confirmation, nothing settled`);
  }

  // The event is complete once every hold is resolved: settled, cancelled at check-in, or
  // returned by the guard (which also covers the no-check-in path).
  if (liveHoldCount(ctx, event.id) === 0) {
    const done = tx(ctx.db, () => {
      const t = ctx.clock.now();
      const res = ctx.db
        .prepare(
          `UPDATE events SET settled_at = ?, status = 'completed', version = version + 1, updated_at = ?
           WHERE id = ? AND status = 'published' AND settled_at IS NULL`,
        )
        .run(t, t, event.id);
      if (res.changes !== 1) return false;
      const outcomes = ctx.db
        .prepare(
          `SELECT r.state, COUNT(*) AS n FROM rsvps r WHERE r.event_id = ? AND r.state IN ('kept', 'checked_in', 'returned', 'released', 'admitted_late', 'no_show', 'declined') GROUP BY r.state`,
        )
        .all(event.id) as { state: string; n: number }[];
      audit(ctx, "worker", "event", event.id, "settlement_completed", {
        had_checkin: hasCheckin,
        host_confirmed: confirmed,
        outcomes: Object.fromEntries(outcomes.map((o) => [o.state, o.n])),
      });
      return true;
    });
    if (done) {
      report.changed++;
      report.notes.push(`event ${event.id} completed`);
    }
  }
}

/**
 * Guests whose bond was waived and who did not come: `no_show` with a log entry (outcome no_bond,
 * nothing settled); a waived seat released after the cutoff gets the same entry. Either ends the
 * wallet's trusted status (services/trusted.ts). Idempotent: guarded per RSVP in one transaction.
 */
export function recordWaivedNoShows(ctx: Ctx, event: EventRow): number {
  return tx(ctx.db, () => {
    let n = 0;
    const absent = ctx.db
      .prepare(
        `SELECT r.* FROM rsvps r WHERE r.event_id = ? AND r.bond_waived = 1
           AND (r.state = 'waived' OR (r.state = 'released' AND r.late_release = 1))
           AND NOT EXISTS (SELECT 1 FROM checkins c WHERE c.rsvp_id = r.id)
           AND NOT EXISTS (SELECT 1 FROM late_admits l WHERE l.rsvp_id = r.id)
           AND NOT EXISTS (SELECT 1 FROM receipts rc WHERE rc.rsvp_id = r.id AND rc.outcome = 'no_bond')`,
      )
      .all(event.id) as RsvpRow[];
    for (const r of absent) {
      if (r.state === "waived") {
        const res = ctx.db.prepare("UPDATE rsvps SET state = 'no_show', updated_at = ? WHERE id = ? AND state = 'waived'").run(ctx.clock.now(), r.id);
        if (res.changes !== 1) continue;
      }
      appendReceipt(ctx, { eventId: event.id, rsvpId: r.id, ticketId: r.ticket_id, paymentHash: null, method: r.state === "waived" ? "no_show" : "late_release", outcome: "no_bond" });
      touch(ctx, r.id, event.id);
      audit(ctx, "worker", "rsvp", r.id, r.state === "waived" ? "no_show_bond_waived" : "late_release_bond_waived", {});
      n++;
    }
    return n;
  });
}

function liveHoldCount(ctx: Ctx, eventId: string): number {
  const row = ctx.db
    .prepare(
      `SELECT COUNT(*) AS n FROM holds h JOIN rsvps r ON r.id = h.rsvp_id
       WHERE r.event_id = ? AND h.state IN (${LIVE_HOLD_STATES.map(() => "?").join(",")})`,
    )
    .get(eventId, ...LIVE_HOLD_STATES) as { n: number };
  return row.n;
}

function alertNoCheckins(ctx: Ctx, event: EventRow): void {
  tx(ctx.db, () => {
    const t = ctx.clock.now();
    const res = ctx.db
      .prepare(
        `UPDATE events SET no_checkin_alerted_at = ?, version = version + 1, updated_at = ?
         WHERE id = ? AND no_checkin_alerted_at IS NULL`,
      )
      .run(t, t, event.id);
    if (res.changes !== 1) return;
    raiseAlarm(ctx, "event", event.id, "warn", NO_CHECKINS_ALARM);
    const host = ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(event.host_id) as HostRow | undefined;
    if (host) {
      const mail = mailTemplates.noCheckins({
        event,
        dashboardUrl: `${publicBase(ctx.config)}/host/events/${encodeURIComponent(event.id)}`,
      });
      queueEmail(ctx, { to: host.email, subject: mail.subject, text: mail.text, html: mail.html, kind: "no_checkins" });
    }
    audit(ctx, "worker", "event", event.id, "no_checkins_alerted", {});
  });
}
