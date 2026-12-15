// Trusted guests: the host may skip the bond for guests with a good record. The record belongs to
// the guest's wallet (the passkey-bound browser node, guest_nodes), never to a typed email: it is
// the RSVPs registered with that wallet. Good means at least the event's number of checked-in
// Vowd events and nothing ever kept: no no-show, no late arrival, no kept hold, no waived no-show.
// A check-in only counts when it was backed by a bond: the RSVP's hold was received and then
// cancelled for that check-in. Seats checked in without a bond (a reserved seat checked in by
// name, a waived seat) and demo events (judge sandbox, whose venue code is public, and expiry
// demos) never count.
//
// Claiming the waiver needs proof that this browser holds the record: a signature over this RSVP's
// id by the ticket key of the RSVP that created the wallet (its first registration). Ticket keys
// are non-extractable and live only in the browser that made the RSVP. Any later RSVP may have
// been linked to the wallet by email alone (registerGuestNode links on a matching email), so only
// the creating RSVP is accepted: typing someone's email, or registering their public node key,
// never borrows their record.
//
// A waived seat is `waived`: confirmed with no hold, counted toward capacity and the minimum, with
// a QR that signs WAIVED_QR_HASH. Check-in works as usual (nothing to release). A waived guest
// who does not come is logged as a no-show with nothing to settle (outcome no_bond) by the settle
// job, and that entry ends their trusted status.
import { z } from "zod";
import type { TicketDto } from "@/lib/shared/api";
import { WAIVED_QR_HASH, waiverProofMessage } from "@/lib/shared/bond";
import { encodeTicketQr, ticketTokenMessage } from "@/lib/shared/signing";
import { MINUTE_MS } from "@/lib/shared/units";
import { audit } from "../audit";
import type { Ctx } from "../context";
import { verifyGuestSignature } from "../crypto";
import { tx } from "../db";
import type { EventRow, RsvpRow } from "../db/rows";
import { HttpError, rateLimit, readJson, requireRsvp } from "../http";
import { liveHoldsForRsvp, touch } from "./holds";
import { queueEmail } from "./mail";
import { markQuorumIfMet } from "./quorum";
import { buildTicket } from "./tickets";
import { publicBase } from "./waitlist";

export interface WalletRecord {
  /** Distinct standard events this wallet checked in to on time, each with a held bond released by the check-in. */
  checkedInEvents: number;
  /** False once anything was ever kept, or would have been but the bond was waived. */
  clean: boolean;
}

/** The attendance record of a wallet, from the RSVPs registered with it. */
export function walletRecord(ctx: Pick<Ctx, "db">, guestNodeId: string): WalletRecord {
  const checked = ctx.db
    .prepare(
      `SELECT COUNT(DISTINCT r.event_id) AS n FROM rsvps r
         JOIN events e ON e.id = r.event_id
         JOIN checkins c ON c.rsvp_id = r.id
       WHERE r.guest_node_id = ? AND e.hold_profile = 'standard'
         AND EXISTS (SELECT 1 FROM holds h WHERE h.rsvp_id = r.id AND h.received_at IS NOT NULL
                       AND h.cancel_reason = 'check_in' AND h.state IN ('cancel_requested', 'cancelled'))`,
    )
    .get(guestNodeId) as { n: number };
  const blemish = ctx.db
    .prepare(
      `SELECT 1 FROM rsvps r WHERE r.guest_node_id = @node AND (
         r.state IN ('kept', 'no_show')
         OR EXISTS (SELECT 1 FROM late_admits l WHERE l.rsvp_id = r.id)
         OR EXISTS (SELECT 1 FROM receipts rc WHERE rc.rsvp_id = r.id AND rc.outcome IN ('kept', 'no_bond'))
       ) LIMIT 1`,
    )
    .get({ node: guestNodeId });
  return { checkedInEvents: checked.n, clean: blemish === undefined };
}

/** The RSVP whose registration created this wallet row (from the append-only audit log). */
export function walletCreatorRsvp(ctx: Pick<Ctx, "db">, guestNodeId: string): string | null {
  const row = ctx.db
    .prepare(
      `SELECT json_extract(detail, '$.rsvp') AS rsvp FROM audit_log
       WHERE entity = 'guest_node' AND entity_id = ? AND action = 'registered' ORDER BY id LIMIT 1`,
    )
    .get(guestNodeId) as { rsvp: string | null } | undefined;
  return row?.rsvp ?? null;
}

export function qualifiesForWaiver(ctx: Pick<Ctx, "db">, event: Pick<EventRow, "trusted_waiver" | "trusted_min_checkins">, guestNodeId: string | null): boolean {
  if (event.trusted_waiver !== 1 || guestNodeId === null) return false;
  const r = walletRecord(ctx, guestNodeId);
  return r.clean && r.checkedInEvents >= event.trusted_min_checkins;
}

const claimSchema = z.object({
  proof: z.object({ rsvpId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), signature: z.string().regex(/^[A-Za-z0-9_-]{80,100}$/) }),
  ticketSignature: z.string().regex(/^[A-Za-z0-9_-]{80,100}$/),
});

const NOT_TRUSTED = "Your wallet does not have the record to skip the bond here yet. Hold the bond as usual.";

/**
 * POST /api/rsvps/[id]/waive-bond: a reserved seat (or a pending request) becomes waived when the
 * event offers it, the wallet registered for this RSVP has the record and this browser proves it
 * holds an earlier ticket of that wallet. Refusals leave the RSVP exactly as it was.
 */
export async function claimWaiver(ctx: Ctx, req: Request, rsvpId: string): Promise<TicketDto> {
  const rsvp = requireRsvp(ctx, req, rsvpId);
  rateLimit(ctx, `waiver:rsvp:${rsvp.id}`, 10, 10 * MINUTE_MS);
  const body = await readJson(req, claimSchema);
  const actor = `guest:${rsvp.id}` as const;
  const now = ctx.clock.now();

  const event = ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(rsvp.event_id) as EventRow;
  if (event.trusted_waiver !== 1) throw new HttpError(409, "no_waiver", "This event does not waive the bond.");
  if (event.status !== "published" || now >= event.ends_at) throw new HttpError(409, "event_closed", "This event is not taking RSVPs.");
  if (!rsvp.guest_node_id) throw new HttpError(409, "wallet_not_ready", "Open your wallet in this browser first.");
  const prior = ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(body.proof.rsvpId) as RsvpRow | undefined;
  const proofOk =
    !!prior &&
    prior.id !== rsvp.id &&
    prior.guest_node_id === rsvp.guest_node_id &&
    walletCreatorRsvp(ctx, rsvp.guest_node_id) === prior.id &&
    verifyGuestSignature(prior.ticket_pubkey, waiverProofMessage({ rsvpId: rsvp.id, priorRsvpId: prior.id }), body.proof.signature);
  if (!proofOk) throw new HttpError(403, "not_trusted", NOT_TRUSTED);
  const message = ticketTokenMessage({ eventId: event.id, ticketId: rsvp.ticket_id, paymentHash: WAIVED_QR_HASH });
  if (!verifyGuestSignature(rsvp.ticket_pubkey, message, body.ticketSignature)) {
    throw new HttpError(400, "bad_signature", "The ticket signature did not verify. Open the ticket in the browser you used to RSVP.");
  }

  const outcome = tx(ctx.db, (): "ok" | "bad_state" | "not_trusted" | "duplicate" => {
    const cur = ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(rsvp.id) as RsvpRow;
    if (cur.bond_waived === 1 && (cur.state === "waived" || cur.state === "requested")) return "ok";
    if (!["reserved", "requested"].includes(cur.state) || cur.guest_node_id !== rsvp.guest_node_id) return "bad_state";
    // Never alongside a bond: a guest who already started locking keeps that path.
    if (liveHoldsForRsvp(ctx, cur.id).length > 0) return "bad_state";
    if (!qualifiesForWaiver(ctx, event, cur.guest_node_id)) return "not_trusted";
    // One waived seat per wallet per event, whatever email each RSVP used.
    const twin = ctx.db
      .prepare("SELECT 1 FROM rsvps WHERE event_id = ? AND guest_node_id = ? AND bond_waived = 1 AND id != ? AND state IN ('waived', 'requested', 'checked_in')")
      .get(event.id, cur.guest_node_id, cur.id);
    if (twin) return "duplicate";
    const to = cur.state === "requested" ? "requested" : "waived";
    const token = encodeTicketQr({ e: event.id, t: cur.ticket_id, h: WAIVED_QR_HASH, s: body.ticketSignature });
    const res = ctx.db
      .prepare(
        `UPDATE rsvps SET state = ?, bond_waived = 1, waived_at = ?, seat_lease_expires_at = NULL, ticket_token = ?, updated_at = ?
         WHERE id = ? AND state = ? AND bond_waived = 0`,
      )
      .run(to, now, token, now, cur.id, cur.state);
    if (res.changes !== 1) return "bad_state";
    if (to === "waived") markQuorumIfMet(ctx, event.id, actor);
    touch(ctx, cur.id, event.id);
    audit(ctx, actor, "rsvp", cur.id, "bond_waived", { request: to === "requested" });
    if (to === "waived") waivedEmail(ctx, event, cur);
    return "ok";
  });
  if (outcome === "not_trusted") throw new HttpError(403, "not_trusted", NOT_TRUSTED);
  if (outcome === "duplicate") throw new HttpError(409, "already_waived", "This wallet already has a seat with the bond waived at this event.");
  if (outcome === "bad_state") throw new HttpError(409, "bad_state", "This ticket cannot skip the bond now.");
  return buildTicket(ctx, rsvp.id);
}

function waivedEmail(ctx: Ctx, event: EventRow, rsvp: RsvpRow): void {
  const guest = ctx.db.prepare("SELECT email, name FROM guests WHERE id = ?").get(rsvp.guest_id) as { email: string; name: string } | undefined;
  if (!guest) return;
  const when = `${new Date(event.starts_at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  queueEmail(ctx, {
    to: guest.email,
    kind: "bond_waived",
    subject: `Your seat at ${event.title} (no bond)`,
    text: [
      `Hi ${guest.name},`,
      "",
      `Your seat at ${event.title} on ${when} is confirmed. No bond is held: your attendance record covers it.`,
      "",
      "Show your ticket at the door. If you cannot come, release your seat before the free release time: a no-show or a late release counts against your record.",
      "",
      `Your ticket: ${publicBase(ctx)}/t/${rsvp.id}`,
    ].join("\n"),
  });
}
