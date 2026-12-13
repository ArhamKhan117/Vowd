// Holds open 72 hours before the start (the server refuses an earlier lock with
// outside_lock_window). A guest may reserve before that: the seat waits, unheld, until the window
// opens. Pure helpers so the event page, the ticket and the hold page agree on one rule.
import type { TicketStatus } from "@/lib/shared/api";
import { formatDayTimeZone } from "@/lib/client/time";

/**
 * True for a reservation still to be held while its event's lock window is closed. "needs_setup"
 * never has a live hold (a released one may still be attached, e.g. after an event move), and the
 * server refuses every lock before the window, so the status alone decides.
 * Events that waive the bond for trusted guests are the exception: the hold page still runs, because
 * the waiver is claimed from the wallet and needs no lock (a guest without the record then sees when
 * holds open, from the refused lock).
 */
export function waitingForLockWindow(t: { status: TicketStatus }, event: { lockWindowOpensAt: number; trustedWaiver: unknown }, now: number): boolean {
  return t.status === "needs_setup" && now < event.lockWindowOpensAt && !event.trustedWaiver;
}

/** What the ticket and the hold page say while a reservation waits for the lock window. */
export function earlyReservationCopy(a: {
  opensAt: number;
  tz: string;
  amount: string;
  /** An approval event: the bond goes with the guest's request. */
  request: boolean;
  /** Email is delivered for real (the 72-hour reminder goes out as holds open). */
  emailLive: boolean;
}): { chip: string; headline: string; body: string } {
  const when = formatDayTimeZone(a.opensAt, a.tz);
  if (a.request) {
    return {
      chip: "Holds not open yet",
      headline: "Your request waits for holds to open",
      body: `Holds open ${when}, 72 hours before the start. Come back to this ticket then to hold ${a.amount} with your request.`,
    };
  }
  return {
    chip: "Reserved",
    headline: "Your seat is reserved",
    body:
      `Holds open ${when}, 72 hours before the start. Come back to this ticket then to hold ${a.amount}; a seat still not held a day later can go to the waitlist.` +
      (a.emailLive ? " We email you when holds open." : ""),
  };
}
