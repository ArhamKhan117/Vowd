// Housekeeping for tables that only ever grow (rate-limit windows, spent code nonces, the
// anonymous funnel), plus the privacy rule: a guest's name and email are deleted 90 days after
// the last event they booked, and old outgoing emails with them. Payment hashes, ticket ids and
// the signed attendance log stay; they never contained personal data.
import { DAY_MS, HOUR_MS, MINUTE_MS } from "@/lib/shared/units";
import type { Ctx } from "../context";
import { MAX_RATE_WINDOW_MS } from "../http";
import { purgeLumaData } from "../services/luma-sync";
import { newReport, type JobReport } from "./util";

export const PURGE_INTERVAL_MS = 10 * MINUTE_MS;
/** A rate-limit row is dropped once even the longest window ended this long ago. */
export const RATE_LIMIT_KEEP_MS = HOUR_MS;
export const NONCE_KEEP_MS = DAY_MS;
export const FUNNEL_KEEP_MS = 90 * DAY_MS;
/** Personal data (guest name and email, sent emails) is kept this long after the event. */
export const PERSONAL_DATA_KEEP_MS = 90 * DAY_MS;

/**
 * Replaces a guest's name and email, and drops any first name they chose to show on event pages;
 * their tickets, holds and log entries remain anonymous.
 */
export function anonymizeGuest(ctx: Pick<Ctx, "db">, guestId: string): void {
  ctx.db.prepare("UPDATE guests SET name = 'Deleted guest', email = 'deleted-' || id || '@invalid' WHERE id = ?").run(guestId);
  ctx.db.prepare("UPDATE rsvps SET public_first_name = NULL WHERE guest_id = ? AND public_first_name IS NOT NULL").run(guestId);
}

export async function runPurge(ctx: Pick<Ctx, "db" | "clock">): Promise<JobReport> {
  const report = newReport("purge");
  const now = ctx.clock.now();
  const rate = ctx.db.prepare("DELETE FROM rate_limits WHERE window_start < ?").run(now - MAX_RATE_WINDOW_MS - RATE_LIMIT_KEEP_MS);
  const nonces = ctx.db
    .prepare("DELETE FROM code_nonces WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)")
    .run(now - NONCE_KEEP_MS, now - NONCE_KEEP_MS);
  const funnel = ctx.db.prepare("DELETE FROM funnel_events WHERE at < ?").run(now - FUNNEL_KEEP_MS);
  const cutoff = now - PERSONAL_DATA_KEEP_MS;
  const expired = ctx.db
    .prepare(
      `SELECT g.id FROM guests g WHERE g.email NOT LIKE 'deleted-%@invalid'
         AND NOT EXISTS (SELECT 1 FROM rsvps r JOIN events e ON e.id = r.event_id WHERE r.guest_id = g.id AND e.ends_at >= ?)`,
    )
    .all(cutoff) as { id: string }[];
  for (const g of expired) anonymizeGuest(ctx, g.id);
  const emails = ctx.db.prepare("DELETE FROM emails WHERE created_at < ? AND state != 'pending'").run(cutoff);
  const luma = purgeLumaData(ctx, cutoff);
  report.changed = rate.changes + nonces.changes + funnel.changes + expired.length + emails.changes + luma;
  if (report.changed > 0) {
    report.notes.push(
      `purged ${rate.changes} rate-limit rows, ${nonces.changes} nonces, ${funnel.changes} funnel rows, ${expired.length} guests' personal data, ${emails.changes} old emails, ${luma} Luma rows`,
    );
  }
  return report;
}
