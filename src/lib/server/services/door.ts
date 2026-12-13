// The door scanner: verifies a guest-signed ticket QR without the guest's node, records the
// check-in and sends one high-priority cancel_invoice. Duplicates never send a second cancel.
// Door links never see guest emails.
import { z } from "zod";
import type { DoorGuestDto, ScanResultDto } from "@/lib/shared/api";
import type { EventKind, EventStatus } from "@/lib/shared/domain";
import { WAIVED_QR_HASH } from "@/lib/shared/bond";
import { decodeTicketQr, ticketTokenMessage } from "@/lib/shared/signing";
import type { DoorAuth } from "../auth/door";
import { doorLabel } from "../auth/door";
import type { Ctx } from "../context";
import { verifyGuestSignature } from "../crypto";
import type { HoldRow, RsvpRow } from "../db/rows";
import { HttpError } from "../http";
import { flushCheckinCancels, recordCheckin } from "./holds";
import { ticketStatus } from "./tickets";

export const scanSchema = z.object({ qr: z.string().min(1).max(512) });
export const checkinByNameSchema = z.object({ rsvpId: z.string().min(1).max(64) });

/** A scan result; a check-in also names the hold whose release was sent. */
export type ScanResult = ScanResultDto | (Extract<ScanResultDto, { result: "checked_in" }> & { paymentHash: string | null });

export interface DoorInfoDto {
  event: {
    id: string;
    slug: string;
    title: string;
    startsAt: number;
    endsAt: number;
    timezone: string;
    kind: EventKind;
    place: string;
    status: EventStatus;
  };
  counts: { held: number; checkedIn: number; admittedLate: number; capacity: number };
  /** Arrivals after this are admitted but keep their hold (the host's rule); null when off. */
  doorsCloseAt: number | null;
  doorLabel: string;
  // Flat copies of the fields above for the scanner page.
  eventId: string;
  eventTitle: string;
  label: string;
  startsAt: number;
  endsAt: number;
  timezone: string;
  kind: EventKind;
}

export function doorInfo(ctx: Pick<Ctx, "db">, door: DoorAuth): DoorInfoDto {
  const ev = door.event;
  const c = ctx.db
    .prepare(
      `SELECT SUM(CASE WHEN state IN ('held', 'waived') THEN 1 ELSE 0 END) AS held, SUM(CASE WHEN state = 'checked_in' THEN 1 ELSE 0 END) AS checked_in,
         SUM(CASE WHEN state = 'admitted_late' THEN 1 ELSE 0 END) AS admitted_late
       FROM rsvps WHERE event_id = ?`,
    )
    .get(ev.id) as { held: number | null; checked_in: number | null; admitted_late: number | null };
  return {
    event: {
      id: ev.id,
      slug: ev.slug,
      title: ev.title,
      startsAt: ev.starts_at,
      endsAt: ev.ends_at,
      timezone: ev.timezone,
      kind: ev.kind,
      place: ev.place,
      status: ev.status,
    },
    counts: { held: c.held ?? 0, checkedIn: c.checked_in ?? 0, admittedLate: c.admitted_late ?? 0, capacity: ev.capacity },
    doorsCloseAt: ev.doors_close_at,
    doorLabel: door.label,
    eventId: ev.id,
    eventTitle: ev.title,
    label: door.label,
    startsAt: ev.starts_at,
    endsAt: ev.ends_at,
    timezone: ev.timezone,
    kind: ev.kind,
  };
}

function guestName(ctx: Pick<Ctx, "db">, rsvp: RsvpRow): string {
  return (ctx.db.prepare("SELECT name FROM guests WHERE id = ?").get(rsvp.guest_id) as { name: string } | undefined)?.name ?? "";
}

function notAdmissibleReason(rsvp: RsvpRow): string {
  switch (rsvp.state) {
    case "waitlisted":
      return "This guest is on the waitlist and does not hold a seat.";
    case "offered":
      return "This guest was offered a seat but has not claimed it.";
    case "cancelled":
      return "This ticket was cancelled.";
    case "returned":
      return "This guest's hold was already returned.";
    case "requested":
      return "This guest's request is still waiting for the host's approval.";
    case "declined":
      return "This guest's request was declined.";
    case "no_show":
      return "This guest was already recorded as a no-show.";
    default:
      return "This ticket cannot be checked in.";
  }
}

/** Shared tail of scan and check-in by name: record, send the cancel once, report. */
async function checkIn(
  ctx: Ctx,
  door: DoorAuth,
  rsvp: RsvpRow,
  method: "door_scan" | "name",
  extra: { guestSignature?: string; signedMessage?: string; payload?: string },
): Promise<ScanResult> {
  const name = guestName(ctx, rsvp);
  if (door.event.status === "cancelled") {
    return { result: "not_admissible", name, ticketId: rsvp.ticket_id, reason: "This event was cancelled." };
  }
  const actor = `door:${door.doorTokenId}` as const;
  const res = recordCheckin(
    ctx,
    { rsvpId: rsvp.id, method, guestSignature: extra.guestSignature ?? null, signedMessage: extra.signedMessage ?? null, payload: extra.payload ?? "", doorTokenId: door.doorTokenId },
    actor,
  );
  if (!res.ok) {
    if (res.reason === "already_kept") {
      return { result: "not_admissible", name, ticketId: rsvp.ticket_id, reason: "This hold was already kept as a no-show." };
    }
    if (res.reason === "not_found") return { result: "invalid", reason: "Ticket not found for this event." };
    return { result: "not_admissible", name, ticketId: rsvp.ticket_id, reason: notAdmissibleReason(rsvp) };
  }
  if (res.duplicate) {
    const by = doorLabel(ctx, res.doorTokenId) ?? (res.method === "online_code" || res.method === "self_code" ? "the guest's own code" : "the host");
    return { result: "duplicate", name, ticketId: rsvp.ticket_id, at: res.checkinAt, byDoor: by, ...(res.late ? { late: true } : {}) };
  }
  // After the doors closed: admitted, and the hold stays to be kept per the host's rule.
  if (res.late) {
    // Partial forfeit: the rest of the bond is released now; the share stays to be kept.
    if (res.holdIds.length > 0) await flushCheckinCancels(ctx, res.holdIds, actor).catch(() => undefined);
    return { result: "admitted_late", name, ticketId: rsvp.ticket_id, at: res.checkinAt, holdKept: res.holdKept, ...(res.holdIds.length > 0 ? { restReleased: true } : {}) };
  }
  if (res.holdIds.length === 0) {
    return { result: "checked_in", name, ticketId: rsvp.ticket_id, releaseStatus: "no_hold", at: res.checkinAt };
  }
  // One cancel_invoice per hold, at the front of the node's queue. If the node is slow or
  // unreachable the hold stays cancel_requested and the worker retries; never a second cancel here.
  let after: HoldRow[] = [];
  try {
    after = await flushCheckinCancels(ctx, res.holdIds, actor);
  } catch (err) {
    console.error("[vowd] door cancel failed:", err instanceof Error ? err.message : "unknown");
  }
  const released = after.length === res.holdIds.length && after.every((h) => h.state === "cancelled");
  const paymentHash = after[after.length - 1]?.payment_hash ?? null;
  return { result: "checked_in", name, ticketId: rsvp.ticket_id, releaseStatus: released ? "released" : "release_sent", at: res.checkinAt, paymentHash };
}

export async function scanTicket(ctx: Ctx, door: DoorAuth, raw: string): Promise<ScanResult> {
  const qr = decodeTicketQr(raw);
  if (!qr) return { result: "invalid", reason: "This is not a Vowd ticket." };
  if (qr.e !== door.event.id) return { result: "wrong_event", reason: "This ticket is for a different event." };
  const rsvp = ctx.db.prepare("SELECT * FROM rsvps WHERE ticket_id = ? AND event_id = ?").get(qr.t, door.event.id) as RsvpRow | undefined;
  if (!rsvp) return { result: "invalid", reason: "Ticket not found for this event." };
  const signedMessage = ticketTokenMessage({ eventId: qr.e, ticketId: qr.t, paymentHash: qr.h });
  if (!verifyGuestSignature(rsvp.ticket_pubkey, signedMessage, qr.s)) {
    return { result: "invalid", reason: "The ticket's signature does not match. If you know the guest, check them in by name." };
  }
  // A ticket whose bond was waived signs WAIVED_QR_HASH: there is no hold to match.
  const owns = rsvp.bond_waived === 1 ? qr.h === WAIVED_QR_HASH : ctx.db.prepare("SELECT 1 FROM holds WHERE rsvp_id = ? AND payment_hash = ?").get(rsvp.id, qr.h);
  if (!owns) return { result: "invalid", reason: "This ticket's payment does not match our records." };
  return checkIn(ctx, door, rsvp, "door_scan", { guestSignature: qr.s, signedMessage, payload: raw.trim() });
}

export async function checkinByName(ctx: Ctx, door: DoorAuth, rsvpId: string): Promise<ScanResult> {
  const rsvp = ctx.db.prepare("SELECT * FROM rsvps WHERE id = ? AND event_id = ?").get(rsvpId, door.event.id) as RsvpRow | undefined;
  if (!rsvp) throw new HttpError(404, "not_found", "Guest not found for this event.");
  return checkIn(ctx, door, rsvp, "name", {});
}

export function searchGuests(ctx: Pick<Ctx, "db">, door: DoorAuth, q: string): DoorGuestDto[] {
  const term = q.trim();
  if (term.length < 2) return [];
  const like = `%${term.slice(0, 60).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const ticketPrefix = `${term.toUpperCase().replace(/[^0-9A-Z]/g, "")}%`;
  const rows = ctx.db
    .prepare(
      `SELECT r.id, r.ticket_id, r.state, r.late_release, g.name, COALESCE(c.at, l.at) AS checked_in_at,
         (SELECT h.state FROM holds h WHERE h.rsvp_id = r.id ORDER BY h.attempt DESC LIMIT 1) AS hold_state
       FROM rsvps r JOIN guests g ON g.id = r.guest_id LEFT JOIN checkins c ON c.rsvp_id = r.id LEFT JOIN late_admits l ON l.rsvp_id = r.id
       WHERE r.event_id = ? AND r.state != 'cancelled'
         AND (g.name LIKE ? ESCAPE '\\' OR (length(?) >= 6 AND r.ticket_id LIKE ?))
       ORDER BY g.name COLLATE NOCASE LIMIT 20`,
    )
    .all(door.event.id, like, ticketPrefix, ticketPrefix) as {
    id: string;
    ticket_id: string;
    state: RsvpRow["state"];
    late_release: number;
    name: string;
    checked_in_at: number | null;
    hold_state: HoldRow["state"] | null;
  }[];
  return rows.map((r) => ({
    rsvpId: r.id,
    ticketId: r.ticket_id,
    name: r.name,
    status: ticketStatus(r, r.hold_state ? { state: r.hold_state } : null, door.event),
    checkedInAt: r.checked_in_at,
  }));
}

