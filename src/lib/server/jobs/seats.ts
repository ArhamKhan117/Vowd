// Seat leases and the waitlist. The seat policy itself lives in services/waitlist.ts (expired
// leases go back to the queue only while someone is waiting; offers expire after 2 hours); this
// job drives it on a timer, repairs RSVPs stranded in `locking` after their lock attempt failed,
// re-offers any free seat a crash or a missed promotion left unoffered, and declines requests on
// approval events that were not answered by the decision time.
import { audit } from "../audit";
import type { Ctx } from "../context";
import { tx } from "../db";
import { expireRequests } from "../services/approvals";
import { LIVE_HOLD_STATES, repairSplitAttempts, touch } from "../services/holds";
import { expireOffers, expireSeatLeases, promoteWaitlist } from "../services/waitlist";
import { errMsg, newReport, type JobReport } from "./util";

export const SEATS_INTERVAL_MS = 15_000;

const LIVE = LIVE_HOLD_STATES.map((s) => `'${s}'`).join(",");

export async function runSeats(ctx: Ctx): Promise<JobReport> {
  const report = newReport("seats");
  const now = ctx.clock.now();

  // A failed lock attempt normally returns the RSVP to `reserved` in the same transaction; if
  // that ever did not happen the RSVP would hold its seat in `locking` forever.
  const stranded = ctx.db
    .prepare(
      `SELECT r.id, r.event_id FROM rsvps r
       WHERE r.state = 'locking' AND (r.seat_lease_expires_at IS NULL OR r.seat_lease_expires_at < ?)
         AND (SELECT h.state FROM holds h WHERE h.rsvp_id = r.id ORDER BY h.attempt DESC LIMIT 1) = 'failed'
         AND NOT EXISTS (SELECT 1 FROM holds h WHERE h.rsvp_id = r.id AND h.state IN (${LIVE}))`,
    )
    .all(now) as { id: string; event_id: string }[];
  for (const r of stranded) {
    report.examined++;
    const moved = tx(ctx.db, () => {
      const res = ctx.db
        .prepare(
          `UPDATE rsvps SET state = 'reserved', updated_at = ?
           WHERE id = ? AND state = 'locking' AND NOT EXISTS (SELECT 1 FROM holds h WHERE h.rsvp_id = rsvps.id AND h.state IN (${LIVE}))`,
        )
        .run(now, r.id);
      if (res.changes !== 1) return false;
      touch(ctx, r.id, r.event_id);
      audit(ctx, "worker", "rsvp", r.id, "lock_attempt_failed_reset", {});
      return true;
    });
    if (moved) report.changed++;
  }

  // Two-part bonds (partial forfeit) never keep one part alone.
  try {
    const n = await repairSplitAttempts(ctx);
    if (n > 0) {
      report.changed += n;
      report.notes.push(`${n} half-locked two-part bonds released`);
    }
  } catch (err) {
    report.errors++;
    report.notes.push(`two-part bonds: ${errMsg(err)}`);
  }

  // Approval events: requests nobody answered by the decision time are declined, their holds
  // released for free.
  try {
    const n = await expireRequests(ctx);
    if (n > 0) {
      report.changed += n;
      report.notes.push(`${n} requests not answered in time, declined`);
    }
  } catch (err) {
    report.errors++;
    report.notes.push(`requests: ${errMsg(err)}`);
  }

  const steps: [string, () => number][] = [
    ["seat leases expired", () => expireSeatLeases(ctx)],
    ["offers expired", () => expireOffers(ctx)],
  ];
  for (const [label, step] of steps) {
    try {
      const n = step();
      if (n > 0) {
        report.changed += n;
        report.notes.push(`${n} ${label}`);
      }
    } catch (err) {
      report.errors++;
      report.notes.push(`${label}: ${errMsg(err)}`);
    }
  }

  // Promotion is idempotent (it only offers seats that are actually free), so sweeping every
  // open event with a queue catches a seat freed by a release whose promotion never ran.
  const queued = ctx.db
    .prepare(
      `SELECT DISTINCT e.id FROM events e JOIN rsvps r ON r.event_id = e.id
       WHERE e.status = 'published' AND e.ends_at > ? AND r.state = 'waitlisted'`,
    )
    .all(now) as { id: string }[];
  for (const { id } of queued) {
    try {
      const offered = promoteWaitlist(ctx, id);
      if (offered > 0) {
        report.changed += offered;
        report.notes.push(`event ${id}: ${offered} seats offered`);
      }
    } catch (err) {
      report.errors++;
      report.notes.push(`promote ${id}: ${errMsg(err)}`);
    }
  }
  return report;
}
