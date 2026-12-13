// Event terms that change the hold and RSVP state machine: approve each guest, skip the bond for
// guests with a good record, and the late-arrival share (partial forfeit). The settings are
// validated here and shown to guests through termsDto; the behaviour lives in approvals.ts,
// trusted.ts and holds.ts.
import type { LateShareDto, TrustedWaiverDto } from "@/lib/shared/api";
import { LATE_SHARE_MAX_PCT, LATE_SHARE_MIN_PCT, lateShareDto } from "@/lib/shared/bond";
import { LOCK_WINDOW_LEAD_MS } from "@/lib/shared/timing";
import { HOUR_MS } from "@/lib/shared/units";
import type { EventRow } from "../db/rows";
import { HttpError } from "../http";

/** Requests are decided this long before the start unless the host picks another time. */
export const DEFAULT_APPROVAL_LEAD_MS = 2 * HOUR_MS;
export const DEFAULT_TRUSTED_MIN_CHECKINS = 2;
export const MAX_TRUSTED_MIN_CHECKINS = 20;

export function defaultApprovalDecideAt(startsAt: number): number {
  return startsAt - DEFAULT_APPROVAL_LEAD_MS;
}

export interface TermsInput {
  startsAt: number;
  endsAt: number;
  holdProfile: EventRow["hold_profile"];
  doorsCloseAt: number | null;
  approvalRequired: boolean;
  approvalDecideAt: number | null;
  trustedWaiver: boolean;
  trustedMinCheckins: number;
  lateSharePct: number | null;
}

/** The stored decision time for an input: null when approval is off, else the given or default time. */
export function approvalDecideAtOf(i: Pick<TermsInput, "approvalRequired" | "approvalDecideAt" | "startsAt">): number | null {
  if (!i.approvalRequired) return null;
  return i.approvalDecideAt ?? defaultApprovalDecideAt(i.startsAt);
}

/**
 * Throws a 400 with plain words when the terms do not fit the event. `checkDecideFuture` is
 * false when the approval time is unchanged (an edit of something else must not fail on it).
 */
export function checkTerms(i: TermsInput, opts: { now: number; checkDecideFuture: boolean }): void {
  const standard = i.holdProfile === "standard";
  if (i.approvalRequired) {
    if (!standard) throw new HttpError(400, "invalid", "Approving each guest only applies to the standard hold profile.");
    const decideAt = approvalDecideAtOf(i)!;
    // A pending request is never admissible at the door, so every request is decided by the start.
    if (decideAt > i.startsAt) throw new HttpError(400, "invalid", "Decide on requests no later than the start.");
    if (opts.checkDecideFuture && decideAt <= opts.now) throw new HttpError(400, "invalid", "The time to decide on requests has already passed.");
    // Bonds can be locked from 72 hours before the start; a decision before that finds none.
    if (decideAt <= i.startsAt - LOCK_WINDOW_LEAD_MS) {
      throw new HttpError(400, "invalid", "Decide on requests within the 72 hours before the start, when guests can lock their bond.");
    }
  }
  if (i.trustedWaiver) {
    if (!standard) throw new HttpError(400, "invalid", "Skipping the bond only applies to the standard hold profile.");
    if (!Number.isInteger(i.trustedMinCheckins) || i.trustedMinCheckins < 1 || i.trustedMinCheckins > MAX_TRUSTED_MIN_CHECKINS) {
      throw new HttpError(400, "invalid", `A good record is between 1 and ${MAX_TRUSTED_MIN_CHECKINS} checked-in events.`);
    }
  }
  if (i.lateSharePct !== null) {
    if (i.doorsCloseAt === null) throw new HttpError(400, "invalid", "Set when the doors close before choosing what a late arrival keeps.");
    if (!Number.isInteger(i.lateSharePct) || i.lateSharePct < LATE_SHARE_MIN_PCT || i.lateSharePct > LATE_SHARE_MAX_PCT) {
      throw new HttpError(400, "invalid", `What a late arrival keeps is a whole percent from ${LATE_SHARE_MIN_PCT} to ${LATE_SHARE_MAX_PCT}.`);
    }
  }
}

export interface TermsDto {
  approval: { decideAt: number } | null;
  trustedWaiver: TrustedWaiverDto | null;
  lateShare: LateShareDto | null;
}

export function termsDto(ev: Pick<EventRow, "approval_required" | "approval_decide_at" | "trusted_waiver" | "trusted_min_checkins" | "late_share_pct" | "bond_shannons" | "doors_close_at">): TermsDto {
  return {
    approval: ev.approval_required === 1 && ev.approval_decide_at !== null ? { decideAt: ev.approval_decide_at } : null,
    trustedWaiver: ev.trusted_waiver === 1 ? { minCheckins: ev.trusted_min_checkins } : null,
    lateShare: ev.doors_close_at !== null ? lateShareDto(ev.bond_shannons, ev.late_share_pct) : null,
  };
}

// ---------- event create, edit and move ----------

/** The terms columns for an input (create or the merged result of an edit). */
export interface TermsColumns {
  approval_required: number;
  approval_decide_at: number | null;
  trusted_waiver: number;
  trusted_min_checkins: number;
  late_share_pct: number | null;
}

export interface TermsEventInput {
  startsAt: number;
  endsAt: number;
  holdProfile?: EventRow["hold_profile"];
  doorsCloseAt?: number | null;
  approvalRequired?: boolean;
  approvalDecideAt?: number | null;
  trustedWaiver?: boolean;
  trustedMinCheckins?: number;
  lateSharePct?: number | null;
}

export function termsInputOf(i: TermsEventInput): TermsInput {
  return {
    startsAt: i.startsAt,
    endsAt: i.endsAt,
    holdProfile: i.holdProfile ?? "standard",
    doorsCloseAt: i.doorsCloseAt ?? null,
    approvalRequired: i.approvalRequired === true,
    approvalDecideAt: i.approvalDecideAt ?? null,
    trustedWaiver: i.trustedWaiver === true,
    trustedMinCheckins: i.trustedMinCheckins ?? DEFAULT_TRUSTED_MIN_CHECKINS,
    lateSharePct: i.lateSharePct ?? null,
  };
}

export function termsColumns(i: TermsInput): TermsColumns {
  return {
    approval_required: i.approvalRequired ? 1 : 0,
    approval_decide_at: approvalDecideAtOf(i),
    trusted_waiver: i.trustedWaiver ? 1 : 0,
    trusted_min_checkins: i.trustedMinCheckins,
    late_share_pct: i.lateSharePct,
  };
}

/** Validated columns for a new event. */
export function termsForCreate(i: TermsEventInput, now: number): TermsColumns {
  const t = termsInputOf(i);
  checkTerms(t, { now, checkDecideFuture: true });
  return termsColumns(t);
}

/** The event's terms as form input (the edit form and rowToInput). */
export function termsToInput(ev: EventRow): Required<Pick<TermsEventInput, "approvalRequired" | "approvalDecideAt" | "trustedWaiver" | "trustedMinCheckins" | "lateSharePct">> {
  return {
    approvalRequired: ev.approval_required === 1,
    approvalDecideAt: ev.approval_decide_at,
    trustedWaiver: ev.trusted_waiver === 1,
    trustedMinCheckins: ev.trusted_min_checkins,
    lateSharePct: ev.late_share_pct,
  };
}

/**
 * Validated columns for an edit. Once guests have RSVPed, approval can no longer be switched on
 * or off (each RSVP was made under one rule), and once any hold exists the late-arrival share is
 * frozen (it decides how a bond is locked). The decision time can move while it is still ahead.
 */
export function termsForUpdate(
  ev: EventRow,
  next: TermsEventInput,
  facts: { now: number; rsvps: number; holds: number },
): TermsColumns {
  const t = termsInputOf(next);
  const cols = termsColumns(t);
  const decideChanged = cols.approval_decide_at !== ev.approval_decide_at;
  checkTerms(t, { now: facts.now, checkDecideFuture: decideChanged });
  if (ev.status === "published") {
    if (cols.approval_required !== ev.approval_required && facts.rsvps > 0) {
      throw new HttpError(409, "terms_frozen", "Guests have already RSVPed, so approving each guest can't be switched on or off now.");
    }
    if (cols.late_share_pct !== ev.late_share_pct && facts.holds > 0) {
      throw new HttpError(409, "terms_frozen", "Guests already hold seats under these terms. What a late arrival keeps can't change now.");
    }
  }
  return cols;
}

/**
 * The approval decision time after a move: it moves with the start, stays in the future and no
 * later than the new start. Refused when the move would leave no time to decide pending requests.
 */
export function approvalDecideAfterMove(ev: EventRow, to: { startsAt: number }, now: number, pendingRequests: number): number | null {
  if (ev.approval_decide_at === null) return null;
  const moved = Math.min(Math.max(ev.approval_decide_at + (to.startsAt - ev.starts_at), now + 60_000), to.startsAt);
  if (moved < now + 60_000 && pendingRequests > 0) {
    throw new HttpError(400, "invalid", "The new start leaves no time to decide on the guests' requests. Choose a later start, or answer the requests first.");
  }
  return moved;
}
