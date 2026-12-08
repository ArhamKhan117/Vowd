// Bond arithmetic shared by server and browser. Amounts are shannons (bigint, exact).
import type { LateShareDto } from "./api";

/** A late-arrival share is a whole percent between these bounds (both parts must be non-zero). */
export const LATE_SHARE_MIN_PCT = 1;
export const LATE_SHARE_MAX_PCT = 99;

/**
 * Splits a bond for a partial forfeit. The share rounds down; the rest gets the remainder, so
 * share + rest is always exactly the bond.
 */
export function splitBond(bond: bigint, pct: number): { share: bigint; rest: bigint } {
  if (!Number.isInteger(pct) || pct < LATE_SHARE_MIN_PCT || pct > LATE_SHARE_MAX_PCT) throw new Error(`late share must be ${LATE_SHARE_MIN_PCT}-${LATE_SHARE_MAX_PCT} percent`);
  if (bond <= 0n) throw new Error("bond must be positive");
  const share = (bond * BigInt(pct)) / 100n;
  return { share, rest: bond - share };
}

export function lateShareDto(bondShannons: string, pct: number | null): LateShareDto | null {
  if (pct === null) return null;
  const { share, rest } = splitBond(BigInt(bondShannons), pct);
  return { pct, shareShannons: share.toString(), restShannons: rest.toString() };
}

/**
 * The QR of a ticket whose bond was waived signs this in place of a payment hash: there is no
 * hold, and the door accepts it only for an RSVP whose bond was waived.
 */
export const WAIVED_QR_HASH = `0x${"0".repeat(64)}`;

/**
 * What an earlier ticket's key signs to prove this browser holds the wallet's attendance record:
 * the RSVP asking for the waiver and the earlier RSVP whose key signs. Only the browser that made
 * the earlier RSVP has that key (non-extractable, in IndexedDB).
 */
export function waiverProofMessage(a: { rsvpId: string; priorRsvpId: string }): string {
  return `vowd-waiver:v1:${a.rsvpId}:${a.priorRsvpId}`;
}
