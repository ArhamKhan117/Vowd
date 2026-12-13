// Seat and channel capacity maths shown to guests.
import type { PublicEventDto } from "@/lib/shared/api";

export interface SeatCounter {
  /** "9 of 12 seats held" */
  label: string;
  full: boolean;
  left: number;
  /** 0..1 for the progress bar. */
  ratio: number;
}

export function seatCounter(e: Pick<PublicEventDto, "capacity" | "seatsHeld">): SeatCounter {
  const held = Math.max(0, Math.min(e.seatsHeld, e.capacity));
  const left = Math.max(0, e.capacity - e.seatsHeld);
  return {
    label: `${held} of ${e.capacity} ${e.capacity === 1 ? "seat" : "seats"} held`,
    full: left === 0,
    left,
    ratio: e.capacity > 0 ? held / e.capacity : 1,
  };
}

/** The position a new RSVP would take on the waitlist. */
export function nextWaitlistPosition(e: Pick<PublicEventDto, "waitlistCount">): number {
  return Math.max(0, e.waitlistCount) + 1;
}

/**
 * How many more holds of `bond` fit in the channel. `reserve` is what must stay behind on top of
 * the bonds (fnn's local_balance already excludes the channel's own 100 CKB reserve, so callers
 * pass the extra margin they want, if any).
 */
export function holdsThatFit(a: { localBalance: bigint; bond: bigint; reserve?: bigint }): number {
  if (a.bond <= 0n) return 0;
  const free = a.localBalance - (a.reserve ?? 0n);
  if (free <= 0n) return 0;
  return Number(free / a.bond);
}
