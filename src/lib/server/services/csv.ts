// CSV export of an event's guests for the host (names and emails included; the public log never
// has them). RFC 4180: CRLF line ends, fields quoted when they hold a comma, quote, CR or LF, and
// quotes doubled. A field that a spreadsheet would read as a formula (=, +, -, @, tab, CR) gets a
// leading apostrophe so a guest's name can never run code on the host's machine.
import type { Ctx } from "../context";
import type { CheckinRow, EventRow, HoldRow, LateAdmitRow, RsvpRow } from "../db/rows";
import { leadHold, ticketStatus } from "./tickets";

const FORMULA_START = /^[=+\-@\t\r]/;

export function csvField(value: string | number | null | undefined): string {
  let s = value === null || value === undefined ? "" : String(value);
  if (FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(rows: (string | number | null | undefined)[][]): string {
  return rows.map((r) => r.map(csvField).join(",")).join("\r\n") + "\r\n";
}

export const CSV_HEADER = [
  "name",
  "email",
  "ticket_id",
  "status",
  "payment_hash",
  "checkin_method",
  "checkin_at_utc",
  "outcome",
] as const;

function iso(ms: number | null | undefined): string {
  return ms ? new Date(ms).toISOString() : "";
}

/** What finally happened to the guest's bond, in plain words. */
export function outcomeOf(rsvp: Pick<RsvpRow, "state" | "late_release">, hold: HoldRow | null): string {
  switch (rsvp.state) {
    case "checked_in":
      return hold?.state === "cancelled" ? "released (checked in)" : hold ? "release pending (checked in)" : "checked in (no hold)";
    case "kept":
      return "kept by host (no-show)";
    case "returned":
      return "returned automatically";
    case "released":
      if (rsvp.late_release === 1) {
        if (hold?.state === "settled") return "kept by host (late release)";
        if (hold?.cancel_reason === "host_waived") return hold.state === "cancelled" ? "released (late release waived)" : "release pending (late release waived)";
        return "released late (hold kept unless waived)";
      }
      return "released before the cutoff";
    case "cancelled":
      return "event cancelled (nothing moved)";
    case "admitted_late":
      return hold?.state === "settled" ? "kept by host (arrived after doors closed)" : hold ? "admitted late (hold kept after the end)" : "admitted late (no hold)";
    case "held":
      return "held";
    case "requested":
      return hold?.state === "held" ? "request pending (hold in place)" : "request pending (no hold yet)";
    case "declined":
      return hold?.received_at ? "request declined (released, nothing moved)" : "request declined (nothing held)";
    case "waived":
      return "bond waived (trusted)";
    case "no_show":
      return "no-show, bond waived (nothing kept)";
    default:
      return "no hold yet";
  }
}

/** Partial forfeit: what happened to each part of a two-part bond; null for a whole bond. */
function splitOutcome(rsvp: Pick<RsvpRow, "state">, parts: HoldRow[]): string | null {
  if (parts.length < 2) return null;
  const share = parts.find((h) => h.part === "share");
  const rest = parts.find((h) => h.part === "rest");
  if (rsvp.state === "admitted_late" && share && rest) {
    const s = share.state === "settled" ? "late share kept by host" : share.state === "cancelled" ? "late share released" : "late share kept after the end";
    const r = rest.state === "cancelled" ? "rest released" : "rest release pending";
    return `admitted late (${s}, ${r})`;
  }
  if (rsvp.state === "kept") return parts.every((h) => h.state === "settled") ? "kept by host (no-show, both parts)" : "kept by host (no-show, second part pending)";
  return null;
}

export function attendeeCsv(ctx: Pick<Ctx, "db">, ev: EventRow): string {
  const rsvps = ctx.db
    .prepare(
      `SELECT r.*, g.name AS g_name, g.email AS g_email FROM rsvps r JOIN guests g ON g.id = r.guest_id
       WHERE r.event_id = ? ORDER BY g.name COLLATE NOCASE, r.created_at`,
    )
    .all(ev.id) as (RsvpRow & { g_name: string; g_email: string })[];
  const holds = ctx.db
    .prepare("SELECT h.* FROM holds h JOIN rsvps r ON r.id = h.rsvp_id WHERE r.event_id = ? ORDER BY h.attempt, CASE h.part WHEN 'rest' THEN 1 ELSE 0 END")
    .all(ev.id) as HoldRow[];
  // Every hold of each RSVP's latest attempt, primary first (two for a partial-forfeit bond).
  const attempts = new Map<string, HoldRow[]>();
  for (const h of holds) {
    const cur = attempts.get(h.rsvp_id);
    if (!cur || cur[0]!.attempt !== h.attempt) attempts.set(h.rsvp_id, [h]);
    else cur.push(h);
  }
  const checkins = new Map(
    (ctx.db.prepare("SELECT c.* FROM checkins c JOIN rsvps r ON r.id = c.rsvp_id WHERE r.event_id = ?").all(ev.id) as CheckinRow[]).map((c) => [
      c.rsvp_id,
      c,
    ]),
  );
  // A late admit is not a check-in, but the host still wants to see how and when the guest came.
  const lateAdmits = new Map(
    (ctx.db.prepare("SELECT l.* FROM late_admits l JOIN rsvps r ON r.id = l.rsvp_id WHERE r.event_id = ?").all(ev.id) as LateAdmitRow[]).map((l) => [
      l.rsvp_id,
      l,
    ]),
  );
  const lines: (string | number | null)[][] = [[...CSV_HEADER]];
  for (const r of rsvps) {
    const parts = attempts.get(r.id) ?? [];
    const hold = parts[0] ?? null;
    const c = checkins.get(r.id) ?? lateAdmits.get(r.id);
    lines.push([
      r.g_name,
      r.g_email,
      r.ticket_id,
      ticketStatus(r, hold ? leadHold(parts) : null, ev),
      parts.map((h) => h.payment_hash).join(" "),
      c?.method ?? "",
      iso(c?.at),
      splitOutcome(r, parts) ?? outcomeOf(r, hold),
    ]);
  }
  // The byte order mark makes spreadsheet apps read names with accents as UTF-8.
  return "﻿" + toCsv(lines);
}

export function csvFilename(ev: Pick<EventRow, "slug">): string {
  return `vowd-${ev.slug.replace(/[^a-z0-9-]/gi, "")}-guests.csv`;
}
