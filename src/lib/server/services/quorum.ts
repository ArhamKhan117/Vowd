// Minimum seats (quorum). A host may require N held seats by a decision time; once N are held the
// event is confirmed for good, and if fewer were held at the decision time the worker cancels it
// (jobs/quorum.ts) through the same path as a host cancel. Server time decides: a seat counts only
// if it was held at the decision time, so neither worker lag nor a payment that lands a moment
// later can change the outcome.
import type { QuorumDto } from "@/lib/shared/api";
import { LOCK_WINDOW_LEAD_MS } from "@/lib/shared/timing";
import { audit, type Actor } from "../audit";
import type { Ctx } from "../context";
import type { EventRow } from "../db/rows";
import { HttpError } from "../http";

/**
 * When a received hold was actually paid, not when Vowd noticed it (a worker restart or a node
 * outage across the decision time must not drop seats that were paid in time): the earliest of
 * the observation, the guest's server-stamped "payment sent" report, and the send time implied by
 * the hub-reported TLC expiry (pinned, so exact), never before the hold was created.
 */
const paidAt = (h: string) => `MAX(${h}.created_at, MIN(
    ${h}.received_at,
    COALESCE(${h}.payment_sent_at, ${h}.received_at),
    CASE WHEN ${h}.tlc_expiry_observed = 1 AND ${h}.tlc_expiry IS NOT NULL THEN ${h}.created_at + (${h}.tlc_expiry - ${h}.expected_tlc_expiry) ELSE ${h}.received_at END))`;
const PAID_AT = paidAt("h");

/**
 * Seats held at time `at`: an RSVP not released by then whose hold had been paid by then and was
 * still in place (a check-in's cancel still counts: that guest came), or that was checked in or
 * admitted late by then. On approval events a request counts only from the moment the host
 * approved it: a pending request holds a bond but no seat. A seat whose bond was waived for the
 * guest's record counts from the waiver: it is as committed as a held one (no hold to pay).
 */
export function quorumCount(ctx: Pick<Ctx, "db">, eventId: string, at: number): number {
  const row = ctx.db
    .prepare(
      `SELECT COUNT(*) AS n FROM rsvps r WHERE r.event_id = @event
         AND (r.released_at IS NULL OR r.released_at > @at)
         AND (r.needs_approval = 0 OR (r.approved_at IS NOT NULL AND r.approved_at <= @at))
         AND (
           EXISTS (SELECT 1 FROM holds h WHERE h.rsvp_id = r.id AND h.received_at IS NOT NULL AND ${PAID_AT} <= @at
                     AND (h.resolved_at IS NULL OR h.resolved_at > @at OR h.cancel_reason = 'check_in')
                     -- a two-part bond is a seat only once both parts were paid
                     AND NOT EXISTS (SELECT 1 FROM holds s WHERE s.rsvp_id = h.rsvp_id AND s.attempt = h.attempt AND s.id != h.id
                                       AND (s.received_at IS NULL OR ${paidAt("s")} > @at)))
           OR (r.bond_waived = 1 AND r.waived_at IS NOT NULL AND r.waived_at <= @at)
           OR EXISTS (SELECT 1 FROM checkins c WHERE c.rsvp_id = r.id AND c.at <= @at)
           OR EXISTS (SELECT 1 FROM late_admits l WHERE l.rsvp_id = r.id AND l.at <= @at))`,
    )
    .get({ event: eventId, at }) as { n: number };
  return row.n;
}

/** The quorum as guests and the host see it; null when the event has no minimum. */
export function quorumDto(ctx: Pick<Ctx, "db" | "clock">, ev: EventRow): QuorumDto | null {
  if (ev.quorum_min === null || ev.quorum_decide_at === null) return null;
  const at = Math.min(ctx.clock.now(), ev.quorum_decide_at);
  return {
    min: ev.quorum_min,
    decideAt: ev.quorum_decide_at,
    held: quorumCount(ctx, ev.id, at),
    metAt: ev.quorum_met_at,
    failedAt: ev.quorum_failed_at,
  };
}

/**
 * Confirms the event if the minimum is reached before the decision time. Call inside the
 * transaction that made a seat held. Sticky: once confirmed, later releases do not undo it.
 */
export function markQuorumIfMet(ctx: Pick<Ctx, "db" | "clock">, eventId: string, actor: Actor): boolean {
  const ev = ctx.db
    .prepare("SELECT quorum_min, quorum_decide_at, quorum_met_at, quorum_failed_at, status FROM events WHERE id = ?")
    .get(eventId) as Pick<EventRow, "quorum_min" | "quorum_decide_at" | "quorum_met_at" | "quorum_failed_at" | "status"> | undefined;
  if (!ev || ev.quorum_min === null || ev.quorum_decide_at === null || ev.quorum_met_at !== null || ev.quorum_failed_at !== null) return false;
  if (ev.status !== "published") return false;
  const now = ctx.clock.now();
  if (now > ev.quorum_decide_at) return false;
  if (quorumCount(ctx, eventId, now) < ev.quorum_min) return false;
  const res = ctx.db
    .prepare(
      `UPDATE events SET quorum_met_at = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND status = 'published' AND quorum_met_at IS NULL AND quorum_failed_at IS NULL`,
    )
    .run(now, now, eventId);
  if (res.changes !== 1) return false;
  audit(ctx, actor, "event", eventId, "quorum_met", { min: ev.quorum_min });
  return true;
}

/** True while new holds are refused because the decision time passed without the minimum. */
export function quorumClosed(ev: Pick<EventRow, "quorum_min" | "quorum_decide_at" | "quorum_met_at">, now: number): boolean {
  return ev.quorum_min !== null && ev.quorum_decide_at !== null && ev.quorum_met_at === null && now >= ev.quorum_decide_at;
}

// ---------- host rules for the minimum and the doors ----------

export interface ExtraRulesInput {
  startsAt: number;
  endsAt: number;
  releaseCutoffAt: number;
  capacity: number;
  holdProfile: EventRow["hold_profile"];
  quorumMin: number | null;
  quorumDecideAt: number | null;
  doorsCloseAt: number | null;
}

/** The decision time when the host sets none: the free release time. */
export function defaultDecideAt(i: Pick<ExtraRulesInput, "releaseCutoffAt">): number {
  return i.releaseCutoffAt;
}

/**
 * Throws a 400 with plain words when the minimum or the doors time do not fit the event.
 * `checkDecideFuture` is false for events whose minimum is already decided or unchanged.
 */
export function checkExtraRules(i: ExtraRulesInput, opts: { now: number; checkDecideFuture: boolean }): void {
  const standard = i.holdProfile === "standard";
  if (i.doorsCloseAt !== null) {
    if (!standard) throw new HttpError(400, "invalid", "Doors close only applies to the standard hold profile.");
    if (i.doorsCloseAt < i.startsAt || i.doorsCloseAt >= i.endsAt) {
      throw new HttpError(400, "invalid", "Doors must close between the start and the end.");
    }
  }
  if (i.quorumMin === null) return;
  if (!standard) throw new HttpError(400, "invalid", "A minimum number of seats only applies to the standard hold profile.");
  if (!Number.isInteger(i.quorumMin) || i.quorumMin < 1) throw new HttpError(400, "invalid", "The minimum is at least 1 seat.");
  if (i.quorumMin > i.capacity) throw new HttpError(400, "invalid", "The minimum cannot be more than the seats.");
  const decideAt = i.quorumDecideAt ?? defaultDecideAt(i);
  if (decideAt >= i.startsAt) throw new HttpError(400, "invalid", "Decide on the minimum before the event starts.");
  if (opts.checkDecideFuture && decideAt <= opts.now) throw new HttpError(400, "invalid", "The decision time has already passed.");
  // Holds open 72 hours before the start; a decision before that could never be met.
  if (decideAt <= i.startsAt - LOCK_WINDOW_LEAD_MS) {
    throw new HttpError(400, "invalid", "Decide on the minimum within the 72 hours before the start, when guests can hold seats.");
  }
}
