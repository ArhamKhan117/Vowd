// Matches a Luma guest export (CSV) against an event's bonded RSVPs, so a host running Vowd as a
// bonded lane next to a Luma page can see who holds a seat. Nothing from the upload is stored.
import type { Ctx } from "../context";
import type { EventRow } from "../db/rows";
import type { HoldRow, RsvpRow } from "../db/rows";
import { ticketStatus } from "./tickets";
import type { TicketStatus } from "@/lib/shared/api";
import { latestHold } from "./holds";

export const MAX_LUMA_CSV_BYTES = 1_000_000;

export interface LumaMatchRow {
  name: string;
  email: string;
  /** Vowd ticket status for this email, or null when the Luma guest has no bonded seat. */
  vowd: TicketStatus | null;
  ticketId: string | null;
}

export interface LumaMatchResult {
  lumaGuests: number;
  matched: number;
  lumaWithoutBond: number;
  bondedNotOnLuma: { name: string; email: string; status: TicketStatus; ticketId: string }[];
  rows: LumaMatchRow[];
}

/** RFC 4180 parser: quoted fields, doubled quotes, CRLF or LF line ends. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
      continue;
    }
    if (c === '"' && field === "") quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((f) => f.trim() !== "")) rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== "")) rows.push(row);
  return rows;
}

/** Finds the name and email columns of a Luma export (or any CSV with similar headers). */
function columns(header: string[]): { email: number; name: number; first: number; last: number } {
  const h = header.map((x) => x.trim().toLowerCase().replace(/^﻿/, ""));
  const find = (...names: string[]) => h.findIndex((x) => names.includes(x));
  return {
    email: find("email", "email address", "e-mail"),
    name: find("name", "full name", "guest name"),
    first: find("first_name", "first name"),
    last: find("last_name", "last name"),
  };
}

export function matchLumaCsv(ctx: Pick<Ctx, "db" | "clock">, ev: EventRow, csv: string): LumaMatchResult {
  const table = parseCsv(csv);
  if (table.length === 0) throw new Error("The file is empty.");
  const col = columns(table[0]!);
  if (col.email < 0) throw new Error("No email column found. Export the guest list from Luma as CSV and upload it as is.");

  const rsvps = ctx.db
    .prepare(
      `SELECT r.*, g.email AS g_email, g.name AS g_name FROM rsvps r JOIN guests g ON g.id = r.guest_id WHERE r.event_id = ?`,
    )
    .all(ev.id) as (RsvpRow & { g_email: string; g_name: string })[];
  // The primary hold of the latest attempt (the share part of a two-part bond).
  const holdOf = (rsvpId: string): HoldRow | null => latestHold(ctx, rsvpId) ?? null;
  const byEmail = new Map(rsvps.map((r) => [r.g_email.toLowerCase(), r]));

  const seen = new Set<string>();
  const rows: LumaMatchRow[] = [];
  for (const line of table.slice(1)) {
    const email = (line[col.email] ?? "").trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    const name =
      (col.name >= 0 ? line[col.name] : [col.first >= 0 ? line[col.first] : "", col.last >= 0 ? line[col.last] : ""].join(" "))?.trim() ?? "";
    const r = byEmail.get(email);
    rows.push({
      name,
      email,
      vowd: r ? ticketStatus(r, holdOf(r.id), ev) : null,
      ticketId: r?.ticket_id ?? null,
    });
  }
  const bondedNotOnLuma = rsvps
    .filter((r) => !seen.has(r.g_email.toLowerCase()))
    .map((r) => ({ name: r.g_name, email: r.g_email, status: ticketStatus(r, holdOf(r.id), ev), ticketId: r.ticket_id }));
  const matched = rows.filter((r) => r.vowd !== null).length;
  return { lumaGuests: rows.length, matched, lumaWithoutBond: rows.length - matched, bondedNotOnLuma, rows };
}
