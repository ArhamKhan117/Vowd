// Waitlist promotion. Each freed seat becomes one exclusive offer with a 2-hour claim window;
// claims are atomic and re-check capacity in the same write transaction, so two people can never
// take one seat.
import { SEAT_STATES } from "@/lib/shared/domain";
import { lockWindowOpensAt } from "@/lib/shared/timing";
import { HOUR_MS, MINUTE_MS } from "@/lib/shared/units";
import { bondFootnote } from "@/lib/shared/network";
import { audit, type Actor } from "../audit";
import type { Ctx } from "../context";
import { tx } from "../db";
import type { EventRow, RsvpRow } from "../db/rows";
import { HttpError } from "../http";
import { touch } from "./holds";
import { queueEmail } from "./mail";
import { waitlistRank } from "./tickets";

export const OFFER_WINDOW_MS = 2 * HOUR_MS;
/** A seat is kept this long for a guest who is still setting up their wallet. */
export const SEAT_LEASE_MS = 15 * MINUTE_MS;
/**
 * A guest who let an offer lapse is not offered again automatically while anyone else is
 * waiting, and even when alone only after this long, so nobody gets an offer email every 2 hours.
 */
export const REOFFER_AFTER_LAPSE_MS = 12 * HOUR_MS;

// For a waitlisted RSVP, offer_expires_at keeps the time its last offer lapsed unclaimed (null if
// it never had one). Nothing reads offer_expires_at outside the offered state, so the column can
// carry this without a schema change.

const SEAT_PLACEHOLDERS = SEAT_STATES.map(() => "?").join(",");

/** RSVPs that occupy a seat (offers included: an offer holds the seat until it is claimed or expires). */
export function seatsTaken(ctx: Pick<Ctx, "db">, eventId: string, excludeRsvpId?: string): number {
  const row = ctx.db
    .prepare(`SELECT COUNT(*) AS n FROM rsvps WHERE event_id = ? AND state IN (${SEAT_PLACEHOLDERS}) AND id != ?`)
    .get(eventId, ...SEAT_STATES, excludeRsvpId ?? "") as { n: number };
  return row.n;
}

export function waitlistCount(ctx: Pick<Ctx, "db">, eventId: string): number {
  const row = ctx.db.prepare("SELECT COUNT(*) AS n FROM rsvps WHERE event_id = ? AND state = 'waitlisted'").get(eventId) as {
    n: number;
  };
  return row.n;
}

/** Positions only ever grow, so "the end of the queue" is one past the largest ever used. */
export function nextWaitlistPosition(ctx: Pick<Ctx, "db">, eventId: string): number {
  const row = ctx.db.prepare("SELECT COALESCE(MAX(waitlist_position), 0) AS m FROM rsvps WHERE event_id = ?").get(eventId) as {
    m: number;
  };
  return row.m + 1;
}

export function publicBase(ctx: Pick<Ctx, "config">): string {
  return ctx.config.VOWD_PUBLIC_URL.replace(/\/+$/, "");
}

function utcLabel(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function emailOffer(ctx: Ctx, event: EventRow, rsvp: RsvpRow, expiresAt: number): void {
  const guest = ctx.db.prepare("SELECT email, name FROM guests WHERE id = ?").get(rsvp.guest_id) as
    | { email: string; name: string }
    | undefined;
  if (!guest) return;
  const link = `${publicBase(ctx)}/offers/${rsvp.id}`;
  queueEmail(ctx, {
    to: guest.email,
    kind: "waitlist_offer",
    subject: `A seat opened up at ${event.title}`,
    text: [
      `Hi ${guest.name},`,
      "",
      `A seat opened up at ${event.title} (${utcLabel(event.starts_at)}). It is yours until ${utcLabel(expiresAt)}.`,
      "",
      `Claim it here, in the browser you used to RSVP: ${link}`,
      "",
      "If you do not claim it in time, the seat goes to the next person and you keep your place in line.",
      "",
      bondFootnote(ctx.config.FIBER_MODE),
    ].join("\n"),
  });
}

/**
 * The next guest to offer a seat to: guests who never let an offer lapse, in queue order; a guest
 * whose offer lapsed only when nobody else is waiting and REOFFER_AFTER_LAPSE_MS has passed.
 */
function nextToOffer(ctx: Pick<Ctx, "db">, eventId: string, now: number): RsvpRow | undefined {
  return ctx.db
    .prepare(
      `SELECT * FROM rsvps r WHERE r.event_id = ? AND r.state = 'waitlisted'
         AND (r.offer_expires_at IS NULL OR (r.offer_expires_at <= ? AND NOT EXISTS (
           SELECT 1 FROM rsvps o WHERE o.event_id = r.event_id AND o.state = 'waitlisted' AND o.offer_expires_at IS NULL)))
       ORDER BY r.offer_expires_at IS NOT NULL, r.waitlist_position, r.created_at LIMIT 1`,
    )
    .get(eventId, now - REOFFER_AFTER_LAPSE_MS) as RsvpRow | undefined;
}

/** Offers free seats to the next waitlisted guests. Returns how many offers were made. */
export function promoteWaitlist(ctx: Ctx, eventId: string): number {
  return tx(ctx.db, () => {
    const event = ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(eventId) as EventRow | undefined;
    const now = ctx.clock.now();
    if (!event || event.status !== "published" || now >= event.ends_at) return 0;
    let free = event.capacity - seatsTaken(ctx, eventId);
    let offered = 0;
    while (free > 0) {
      const next = nextToOffer(ctx, eventId, now);
      if (!next) break;
      const expiresAt = Math.min(now + OFFER_WINDOW_MS, event.ends_at);
      const res = ctx.db
        .prepare("UPDATE rsvps SET state = 'offered', offer_expires_at = ?, updated_at = ? WHERE id = ? AND state = 'waitlisted'")
        .run(expiresAt, now, next.id);
      if (res.changes !== 1) break;
      touch(ctx, next.id, eventId);
      audit(ctx, "system", "rsvp", next.id, "offered", { expires_at: expiresAt });
      emailOffer(ctx, event, next, expiresAt);
      free--;
      offered++;
    }
    return offered;
  });
}

/**
 * Moves an RSVP to the back of the queue. `lapsedAt` marks an offer that ran out unclaimed (see
 * REOFFER_AFTER_LAPSE_MS). Call inside a transaction.
 */
function requeue(
  ctx: Pick<Ctx, "db" | "clock">,
  rsvp: RsvpRow,
  from: RsvpRow["state"],
  actor: Actor,
  action: string,
  lapsedAt: number | null = null,
): boolean {
  const res = ctx.db
    .prepare(
      `UPDATE rsvps SET state = 'waitlisted', waitlist_position = ?, offer_expires_at = ?, seat_lease_expires_at = NULL,
         updated_at = ? WHERE id = ? AND state = ?`,
    )
    .run(nextWaitlistPosition(ctx, rsvp.event_id), lapsedAt, ctx.clock.now(), rsvp.id, from);
  if (res.changes !== 1) return false;
  touch(ctx, rsvp.id, rsvp.event_id);
  audit(ctx, actor, "rsvp", rsvp.id, action, {});
  return true;
}

/** Expires unclaimed offers (back to the end of the waitlist) and promotes again. */
export function expireOffers(ctx: Ctx): number {
  const now = ctx.clock.now();
  const due = ctx.db
    .prepare("SELECT * FROM rsvps WHERE state = 'offered' AND offer_expires_at IS NOT NULL AND offer_expires_at <= ?")
    .all(now) as RsvpRow[];
  let expired = 0;
  const events = new Set<string>();
  for (const rsvp of due) {
    const moved = tx(ctx.db, () => {
      const fresh = ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(rsvp.id) as RsvpRow | undefined;
      if (!fresh || fresh.state !== "offered" || fresh.offer_expires_at === null || fresh.offer_expires_at > now) return false;
      return requeue(ctx, fresh, "offered", "worker", "offer_expired", fresh.offer_expires_at);
    });
    if (moved) {
      expired++;
      events.add(rsvp.event_id);
    }
  }
  for (const eventId of events) promoteWaitlist(ctx, eventId);
  return expired;
}

/**
 * Frees seats whose 15-minute setup lease ran out without a hold, but only while someone is
 * waiting for one: with nobody in line there is no reason to take the seat away. The guest goes
 * to the back of the queue and the seat is offered to the next person.
 */
export function expireSeatLeases(ctx: Ctx): number {
  const now = ctx.clock.now();
  const due = ctx.db
    .prepare(
      `SELECT r.* FROM rsvps r WHERE r.state = 'reserved' AND r.seat_lease_expires_at IS NOT NULL AND r.seat_lease_expires_at <= ?
         AND EXISTS (SELECT 1 FROM rsvps w WHERE w.event_id = r.event_id AND w.state = 'waitlisted')`,
    )
    .all(now) as RsvpRow[];
  let freed = 0;
  const events = new Set<string>();
  for (const rsvp of due) {
    const moved = tx(ctx.db, () => {
      // Re-check inside the transaction: the web process may have moved or re-leased this seat
      // since the scan above.
      const cur = ctx.db.prepare("SELECT state, seat_lease_expires_at FROM rsvps WHERE id = ?").get(rsvp.id) as
        | { state: string; seat_lease_expires_at: number | null }
        | undefined;
      if (!cur || cur.state !== "reserved" || cur.seat_lease_expires_at === null || cur.seat_lease_expires_at > now) return false;
      const live = ctx.db
        .prepare("SELECT 1 FROM holds WHERE rsvp_id = ? AND state NOT IN ('failed', 'cancelled', 'settled')")
        .get(rsvp.id);
      if (live) return false;
      return requeue(ctx, rsvp, "reserved", "worker", "seat_lease_expired");
    });
    if (moved) {
      freed++;
      events.add(rsvp.event_id);
    }
  }
  for (const eventId of events) promoteWaitlist(ctx, eventId);
  return freed;
}

/** offered -> reserved with a fresh seat lease (none before holds open). Call inside a transaction. */
function reserve(ctx: Pick<Ctx, "db" | "clock">, rsvp: RsvpRow, now: number, action: string, startsAt: number): boolean {
  const res = ctx.db
    .prepare(
      `UPDATE rsvps SET state = 'reserved', seat_lease_expires_at = ?, offer_expires_at = NULL, waitlist_position = NULL,
         updated_at = ? WHERE id = ? AND state = 'offered'`,
    )
    .run(now >= lockWindowOpensAt(startsAt) ? now + SEAT_LEASE_MS : null, now, rsvp.id);
  if (res.changes !== 1) return false;
  touch(ctx, rsvp.id, rsvp.event_id);
  audit(ctx, `guest:${rsvp.id}`, "rsvp", rsvp.id, action, {});
  return true;
}

/**
 * Claims an exclusive offer: offered and unexpired -> reserved with a fresh seat lease. Anyone
 * else gets "This seat was just taken" with their place in line. Claiming twice is harmless.
 */
export function claimOffer(ctx: Ctx, rsvpId: string): void {
  const outcome = tx(ctx.db, (): { ok: true } | { ok: false; eventId: string; requeued: boolean } => {
    const rsvp = ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(rsvpId) as RsvpRow | undefined;
    if (!rsvp) throw new HttpError(404, "not_found", "Ticket not found");
    if (["reserved", "locking", "held", "checked_in"].includes(rsvp.state)) return { ok: true };
    const event = ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(rsvp.event_id) as EventRow;
    const now = ctx.clock.now();
    if (rsvp.state === "offered" && rsvp.offer_expires_at !== null && rsvp.offer_expires_at > now && event.status === "published") {
      // The offer already holds the seat; re-check capacity in this same write in case it shrank.
      if (seatsTaken(ctx, event.id, rsvp.id) < event.capacity && reserve(ctx, rsvp, now, "offer_claimed", event.starts_at)) return { ok: true };
    }
    if (rsvp.state === "offered" && rsvp.offer_expires_at !== null && event.status === "published" && now < event.ends_at) {
      // Too late, but if nobody else is waiting and the seat is still free, a guest who is here
      // right now trying to claim it should simply get it.
      const othersWaiting = ctx.db
        .prepare("SELECT 1 FROM rsvps WHERE event_id = ? AND state = 'waitlisted' AND id != ? LIMIT 1")
        .get(event.id, rsvp.id);
      if (!othersWaiting && seatsTaken(ctx, event.id, rsvp.id) < event.capacity && reserve(ctx, rsvp, now, "offer_claimed_late", event.starts_at)) {
        return { ok: true };
      }
    }
    const requeued =
      rsvp.state === "offered" && requeue(ctx, rsvp, "offered", `guest:${rsvp.id}`, "offer_claim_too_late", Math.min(rsvp.offer_expires_at ?? now, now));
    return { ok: false, eventId: rsvp.event_id, requeued };
  });
  if (outcome.ok) return;
  // The seat this offer held now goes to the next person in line.
  if (outcome.requeued) promoteWaitlist(ctx, outcome.eventId);
  const fresh = ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(rsvpId) as RsvpRow;
  if (fresh.state !== "waitlisted") throw new HttpError(409, "offer_gone", "This offer is no longer open.");
  const rank = waitlistRank(ctx, fresh);
  throw new HttpError(
    409,
    "seat_taken",
    rank === null ? "This seat was just taken." : `This seat was just taken; you are still number ${rank}`,
    { waitlistPosition: rank },
  );
}
