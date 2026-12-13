// Reminders at T-72h ("Tap to hold your seat"), T-24h and T-2h, each carrying the release link,
// deduplicated through the jobs table so a restart or overlapping run never sends one twice.
// Also returns RSVPs still not locked 24 hours after their lock window opened to the end of the
// waitlist, so a seat nobody is going to hold goes to someone who will.
import { lockWindowOpensAt } from "@/lib/shared/timing";
import { HOUR_MS } from "@/lib/shared/units";
import { audit } from "../audit";
import type { Ctx } from "../context";
import { randomId } from "../crypto";
import { tx } from "../db";
import type { EventRow, RsvpRow } from "../db/rows";
import { LIVE_HOLD_STATES, touch } from "../services/holds";
import { mailTemplates, publicBase, queueEmail, type MailKind } from "../services/mail";
import { nextWaitlistPosition, promoteWaitlist } from "../services/waitlist";
import { errMsg, newReport, type JobReport } from "./util";

export const REMINDERS_INTERVAL_MS = 60_000;
/** Reminder offsets before the start, latest first so the most recent due one wins. */
export const REMINDER_HOURS = [2, 24, 72] as const;
export type ReminderHours = (typeof REMINDER_HOURS)[number];
export const UNLOCKED_GRACE_MS = 24 * HOUR_MS;

const LIVE = LIVE_HOLD_STATES.map((s) => `'${s}'`).join(",");

/** Ticket page links. The ticket page reads `release=1` to open the release confirmation. */
export function ticketLink(ctx: Pick<Ctx, "config">, rsvpId: string): string {
  return `${publicBase(ctx.config)}/t/${encodeURIComponent(rsvpId)}`;
}

export function releaseLink(ctx: Pick<Ctx, "config">, rsvpId: string): string {
  return `${ticketLink(ctx, rsvpId)}?release=1`;
}

/**
 * The reminder due for an RSVP right now: the most recent offset already reached, provided the
 * RSVP existed at that moment (someone who RSVPs at T-30h gets T-24h and T-2h, not a
 * "3 days to go" email straight after signing up). Older offsets that were missed while the
 * worker was down are skipped rather than sent late.
 */
export function dueReminder(startsAt: number, rsvpCreatedAt: number, now: number): ReminderHours | null {
  if (now >= startsAt) return null;
  for (const h of REMINDER_HOURS) {
    const at = startsAt - h * HOUR_MS;
    if (now >= at) return rsvpCreatedAt <= at ? h : null;
  }
  return null;
}

export async function runReminders(ctx: Ctx): Promise<JobReport> {
  const report = newReport("reminders");
  const now = ctx.clock.now();
  returnUnlockedToWaitlist(ctx, report, now);

  const events = ctx.db
    .prepare("SELECT * FROM events WHERE status = 'published' AND starts_at > ? AND starts_at - ? <= ?")
    .all(now, 72 * HOUR_MS, now) as EventRow[];
  for (const event of events) {
    const rsvps = ctx.db
      .prepare(
        `SELECT r.*, g.email AS guest_email FROM rsvps r JOIN guests g ON g.id = r.guest_id
         WHERE r.event_id = ? AND r.state IN ('reserved', 'locking', 'held', 'waived')`,
      )
      .all(event.id) as (RsvpRow & { guest_email: string })[];
    for (const rsvp of rsvps) {
      const which = dueReminder(event.starts_at, rsvp.created_at, now);
      if (which === null) continue;
      report.examined++;
      try {
        if (sendReminder(ctx, event, rsvp, rsvp.guest_email, which)) report.changed++;
      } catch (err) {
        report.errors++;
        report.notes.push(`reminder for ${rsvp.id}: ${errMsg(err)}`);
      }
    }
  }
  return report;
}

/** Queues the reminder unless its dedupe key exists; the job row and the email commit together. */
function sendReminder(ctx: Ctx, event: EventRow, rsvp: RsvpRow, to: string, which: ReminderHours): boolean {
  return tx(ctx.db, () => {
    const now = ctx.clock.now();
    const kind: MailKind = `reminder_${which}h`;
    const inserted = ctx.db
      .prepare(
        `INSERT INTO jobs (id, kind, dedupe_key, payload, run_at, attempts, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, 'done', ?, ?) ON CONFLICT(dedupe_key) DO NOTHING`,
      )
      .run(randomId(), kind, `reminder:${rsvp.id}:${which}`, JSON.stringify({ rsvp_id: rsvp.id, event_id: event.id }), now, now, now);
    if (inserted.changes !== 1) return false;
    const mail = mailTemplates.reminder({
      event,
      which: `${which}h`,
      ticketUrl: ticketLink(ctx, rsvp.id),
      releaseUrl: releaseLink(ctx, rsvp.id),
      held: rsvp.state === "held",
      waived: rsvp.state === "waived",
    });
    queueEmail(ctx, { to, subject: mail.subject, text: mail.text, html: mail.html, kind });
    return true;
  });
}

/**
 * An RSVP still `reserved` (never locked) 24 hours after its lock window opened goes to the end
 * of the waitlist. A guest in the middle of setup (live seat lease) is left alone, and so is
 * everyone while nobody else is waiting: as with expired seat leases, a seat is only taken away
 * when someone else wants it (otherwise it would be offered straight back to the same guest).
 */
function returnUnlockedToWaitlist(ctx: Ctx, report: JobReport, now: number): void {
  const rows = ctx.db
    .prepare(
      `SELECT r.*, e.starts_at FROM rsvps r JOIN events e ON e.id = r.event_id
       WHERE e.status = 'published' AND e.starts_at > ? AND r.state = 'reserved'
         AND (r.seat_lease_expires_at IS NULL OR r.seat_lease_expires_at <= ?)
         AND NOT EXISTS (SELECT 1 FROM holds h WHERE h.rsvp_id = r.id AND h.state IN (${LIVE}))
         AND EXISTS (SELECT 1 FROM rsvps w WHERE w.event_id = r.event_id AND w.state = 'waitlisted')`,
    )
    .all(now, now) as (RsvpRow & { starts_at: number })[];
  const events = new Set<string>();
  for (const r of rows) {
    if (lockWindowOpensAt(r.starts_at, r.created_at) + UNLOCKED_GRACE_MS > now) continue;
    report.examined++;
    const moved = tx(ctx.db, () => {
      const res = ctx.db
        .prepare(
          `UPDATE rsvps SET state = 'waitlisted', waitlist_position = ?, seat_lease_expires_at = NULL, offer_expires_at = NULL,
             updated_at = ? WHERE id = ? AND state = 'reserved'
             AND NOT EXISTS (SELECT 1 FROM holds h WHERE h.rsvp_id = rsvps.id AND h.state IN (${LIVE}))`,
        )
        .run(nextWaitlistPosition(ctx, r.event_id), now, r.id);
      if (res.changes !== 1) return false;
      touch(ctx, r.id, r.event_id);
      audit(ctx, "worker", "rsvp", r.id, "unlocked_returned_to_waitlist", {});
      return true;
    });
    if (moved) {
      report.changed++;
      events.add(r.event_id);
    }
  }
  for (const eventId of events) {
    try {
      promoteWaitlist(ctx, eventId);
    } catch (err) {
      report.errors++;
      report.notes.push(`promote ${eventId}: ${errMsg(err)}`);
    }
  }
}
