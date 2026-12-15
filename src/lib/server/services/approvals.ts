// Approval-required events. A guest's request locks the bond exactly like a seat (the hold
// proves commitment) but stays `requested`: it takes no seat, shows no QR code or call link, and
// is never admissible at the door or settled. The host approves (the seat is confirmed, capacity
// is enforced here, in the same transaction) or declines (the hold is released: nothing moves, no
// fee). Requests still open at the event's decision time are declined automatically and released
// for free. A guest can withdraw a pending request for free at any time (holds.recordRelease).
//
// Minimum seats count only approved seats, from the moment of approval (services/quorum.ts).
import { audit, type Actor } from "../audit";
import type { Ctx } from "../context";
import { tx } from "../db";
import type { EventRow, HostRow, RsvpRow } from "../db/rows";
import { HttpError } from "../http";
import { bondLocked, flushCheckinCancels, liveHoldsForRsvp, releaseFreeUntil, requestCancelInTx, touch } from "./holds";
import { queueEmail } from "./mail";
import { markQuorumIfMet } from "./quorum";
import { appendReceipt } from "./receipts";
import { publicBase, seatsTaken } from "./waitlist";
import { formatBond } from "@/lib/shared/assets";
import { eventAsset } from "./stablecoin";

function utcLabel(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

interface RequestRow extends RsvpRow {
  g_email: string;
  g_name: string;
}

function loadRequest(ctx: Pick<Ctx, "db">, host: HostRow, rsvpId: string): { rsvp: RequestRow; event: EventRow } {
  const rsvp = ctx.db
    .prepare(
      `SELECT r.*, g.email AS g_email, g.name AS g_name FROM rsvps r JOIN events e ON e.id = r.event_id JOIN guests g ON g.id = r.guest_id
       WHERE r.id = ? AND e.host_id = ?`,
    )
    .get(rsvpId, host.id) as RequestRow | undefined;
  if (!rsvp) throw new HttpError(404, "not_found", "Guest not found");
  const event = ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(rsvp.event_id) as EventRow;
  return { rsvp, event };
}

export type ApproveRefusal = "not_pending" | "no_bond" | "full" | "event_not_open";

const APPROVE_REFUSALS: Record<ApproveRefusal, { status: number; message: string }> = {
  not_pending: { status: 409, message: "This request was already answered or withdrawn." },
  no_bond: { status: 409, message: "This guest has not locked their bond yet. You can approve once it is held." },
  full: { status: 409, message: "Every seat is taken. Free a seat or add seats before approving more guests." },
  event_not_open: { status: 409, message: "This event is not open." },
};

/**
 * Approves a request in one guarded transaction: still requested, bond still held (or waived for
 * the guest's record), a seat still free. The seat is then the guest's: held, or waived.
 */
export function approveRequest(ctx: Ctx, host: HostRow, rsvpId: string): { rsvpId: string; state: RsvpRow["state"] } {
  const actor: Actor = `host:${host.id}`;
  const outcome = tx(ctx.db, (): ApproveRefusal | { state: RsvpRow["state"]; rsvp: RequestRow; event: EventRow } => {
    const { rsvp, event } = loadRequest(ctx, host, rsvpId);
    if (rsvp.state !== "requested") return "not_pending";
    if (event.status !== "published" || ctx.clock.now() >= event.ends_at) return "event_not_open";
    const waived = rsvp.bond_waived === 1;
    if (!waived && !bondLocked(ctx, rsvp.id)) return "no_bond";
    if (seatsTaken(ctx, event.id) >= event.capacity) return "full";
    const to = waived ? "waived" : "held";
    const now = ctx.clock.now();
    const res = ctx.db
      .prepare("UPDATE rsvps SET state = ?, approved_at = ?, seat_lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state = 'requested'")
      .run(to, now, now, rsvp.id);
    if (res.changes !== 1) return "not_pending";
    markQuorumIfMet(ctx, event.id, actor);
    touch(ctx, rsvp.id, event.id);
    audit(ctx, actor, "rsvp", rsvp.id, "approved", { bond_waived: waived });
    approvedEmail(ctx, event, { ...rsvp, approved_at: now });
    return { state: to, rsvp, event };
  });
  if (typeof outcome === "string") {
    const r = APPROVE_REFUSALS[outcome];
    throw new HttpError(r.status, outcome, r.message);
  }
  return { rsvpId, state: outcome.state };
}

/**
 * Declines a request: RSVP declined, every live hold to cancel_requested and the log entry in
 * one transaction (like a free release), then the cancels go out at the front of the queue.
 * `expired` is the automatic decline at the decision time.
 */
async function decline(ctx: Ctx, rsvpId: string, actor: Actor, expired: boolean): Promise<boolean> {
  const reason = expired ? "request_expired" : "declined";
  const done = tx(ctx.db, (): { holdIds: string[] } | null => {
    const rsvp = ctx.db
      .prepare("SELECT r.*, g.email AS g_email, g.name AS g_name FROM rsvps r JOIN guests g ON g.id = r.guest_id WHERE r.id = ?")
      .get(rsvpId) as RequestRow | undefined;
    if (!rsvp || rsvp.state !== "requested") return null;
    const event = ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(rsvp.event_id) as EventRow;
    const now = ctx.clock.now();
    const res = ctx.db
      .prepare("UPDATE rsvps SET state = 'declined', declined_at = ?, seat_lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state = 'requested'")
      .run(now, now, rsvp.id);
    if (res.changes !== 1) return null;
    const live = liveHoldsForRsvp(ctx, rsvp.id);
    const holdIds = live.filter((h) => requestCancelInTx(ctx, h.id, reason)).map((h) => h.id);
    // One log entry per hold that reached the receiver (both parts of a two-part bond).
    for (const h of live) {
      if (!h.received_at) continue;
      appendReceipt(ctx, { eventId: event.id, rsvpId: rsvp.id, ticketId: rsvp.ticket_id, paymentHash: h.payment_hash, method: reason, outcome: "released" });
    }
    touch(ctx, rsvp.id, event.id);
    audit(ctx, actor, "rsvp", rsvp.id, expired ? "request_expired" : "declined", { holds: holdIds });
    declinedEmail(ctx, event, rsvp, expired, live.some((h) => h.received_at !== null));
    return { holdIds };
  });
  if (!done) return false;
  if (done.holdIds.length > 0) await flushCheckinCancels(ctx, done.holdIds, actor);
  return true;
}

export async function declineRequest(ctx: Ctx, host: HostRow, rsvpId: string): Promise<{ rsvpId: string; state: RsvpRow["state"] }> {
  const { rsvp } = loadRequest(ctx, host, rsvpId);
  if (rsvp.state !== "requested") throw new HttpError(409, "not_pending", APPROVE_REFUSALS.not_pending.message);
  await decline(ctx, rsvp.id, `host:${host.id}`, false);
  const after = ctx.db.prepare("SELECT state FROM rsvps WHERE id = ?").get(rsvp.id) as { state: RsvpRow["state"] };
  return { rsvpId: rsvp.id, state: after.state };
}

/** Declines every request still open at its event's decision time (worker, seats job). */
export async function expireRequests(ctx: Ctx): Promise<number> {
  const due = ctx.db
    .prepare(
      `SELECT r.id FROM rsvps r JOIN events e ON e.id = r.event_id
       WHERE r.state = 'requested' AND e.approval_required = 1 AND e.approval_decide_at IS NOT NULL AND e.approval_decide_at <= ?
       ORDER BY r.created_at`,
    )
    .all(ctx.clock.now()) as { id: string }[];
  let n = 0;
  for (const { id } of due) if (await decline(ctx, id, "worker", true)) n++;
  return n;
}

// ---------- guest emails ----------

function ticketLink(ctx: Pick<Ctx, "config">, rsvpId: string): string {
  return `${publicBase(ctx)}/t/${rsvpId}`;
}

function approvedEmail(ctx: Ctx, event: EventRow, rsvp: RequestRow): void {
  const waived = rsvp.bond_waived === 1;
  const freeUntil = releaseFreeUntil(event, rsvp);
  queueEmail(ctx, {
    to: rsvp.g_email,
    kind: "request_approved",
    subject: `You're in: ${event.title}`,
    text: [
      `Hi ${rsvp.g_name},`,
      "",
      `The host approved your request. Your seat at ${event.title} on ${utcLabel(event.starts_at)} is confirmed.`,
      "",
      waived
        ? "No bond is held: your attendance record covers it. Show your ticket at the door."
        : `Your hold of ${formatBond(event.bond_shannons, eventAsset(event).id)} stays in your own channel. Show up and it is released. Can't come? Release your seat from the ticket before ${utcLabel(freeUntil)} and nothing moves.`,
      "",
      `Your ticket: ${ticketLink(ctx, rsvp.id)} (open it in the browser you used to request)`,
    ].join("\n"),
  });
}

function declinedEmail(ctx: Ctx, event: EventRow, rsvp: RequestRow, expired: boolean, hadHold: boolean): void {
  queueEmail(ctx, {
    to: rsvp.g_email,
    kind: expired ? "request_expired" : "request_declined",
    subject: expired ? `No answer on your request for ${event.title}` : `Your request for ${event.title}`,
    text: [
      `Hi ${rsvp.g_name},`,
      "",
      expired
        ? `The host did not answer your request for ${event.title} in time, so it has closed.`
        : `The host could not offer you a seat at ${event.title} this time.`,
      "",
      hadHold ? "Your hold is released: nothing moved and there is no fee." : "Nothing was held, and nothing moved.",
      "",
      `Your ticket: ${ticketLink(ctx, rsvp.id)}`,
    ].join("\n"),
  });
}
