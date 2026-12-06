// Domain vocabulary shared by server, worker and browser.

export type HostMode = "host_node" | "fallback";
export type EventKind = "in_person" | "online";
export type EventStatus = "draft" | "published" | "cancelled" | "completed";
export type HoldProfile = "standard" | "expiry_demo" | "judge_sandbox";
export type ForfeitDestination = "host" | "charity";

export type RsvpState =
  | "waitlisted" // in the queue with a position
  | "offered" // a freed seat is offered exclusively until offer_expires_at
  | "reserved" // seat taken, hold not locked yet (seat lease while setting up)
  | "locking" // invoice issued, waiting for the payment to reach the receiver
  | "held" // hold is Received on the receiving node
  | "released" // released before the cutoff, nothing moved
  | "checked_in" // checked in, hold cancelled (or being cancelled)
  | "kept" // no-show, hold settled to the host
  | "returned" // hold returned automatically (guard, judge sandbox, no check-ins)
  | "cancelled" // event cancelled or RSVP withdrawn without a hold
  | "admitted_late" // arrived after the doors closed: let in, hold kept per the host's rule (not a check-in)
  | "requested" // approval events: asked for a seat (bond locked or being locked), waiting for the host
  | "declined" // approval events: the host declined, or nobody answered by the decision time; hold released
  | "waived" // seat confirmed with no hold: the bond was waived for a guest with a good record
  | "no_show"; // a guest whose bond was waived did not come; nothing to settle, logged

/** RSVP states that occupy a seat. */
export const SEAT_STATES: readonly RsvpState[] = ["offered", "reserved", "locking", "held", "checked_in", "kept", "admitted_late", "waived", "no_show"];

export type HoldState =
  | "invoice_pending" // preimage stored, new_invoice not yet confirmed
  | "invoice_open" // invoice exists, waiting for the guest's payment
  | "held" // invoice Received, TLC pending on the receiver
  | "cancel_requested"
  | "cancelled"
  | "settle_requested"
  | "settled"
  | "failed" // invoice never received (expired, abandoned attempt)
  | "unknown"; // node state could not be read; reconciliation decides

export const TERMINAL_HOLD_STATES: readonly HoldState[] = ["cancelled", "settled", "failed"];

/** Why a hold was cancelled; drives the guest-facing wording. */
export type CancelReason =
  | "check_in" // checked in at the door or by code
  | "free_release" // guest released before the cutoff
  | "event_cancelled"
  | "event_moved"
  | "guard" // deadline guard fired before the fail-back point
  | "judge_sandbox" // judge event auto-release after 2 h
  | "no_checkins" // event had no check-ins and no host confirmation
  | "host_waived"
  | "relock" // post-Received guard failed; re-locking with a fresh hash
  | "stuck_payment" // payment never reached Received in time
  | "quorum_not_met" // fewer than the minimum seats were held at the decision time
  | "declined" // the host declined the guest's request
  | "request_expired" // the request was not answered by the host's decision time
  | "late_rest"; // partial forfeit: the part of a late arrival's bond that is not kept

/**
 * Which part of a bond a hold carries: the whole bond, or (partial forfeit) the late-arrival
 * share and the rest, locked as two hold invoices in one attempt.
 */
export type HoldPart = "whole" | "share" | "rest";

export type CheckinMethod = "door_scan" | "name" | "online_code" | "self_code";

export type ReceiptOutcome = "released" | "kept" | "returned" | "checked_in" | "stayed";

export type FiberInvoiceStatus = "Open" | "Cancelled" | "Expired" | "Received" | "Paid";
export type FiberPaymentStatus = "Created" | "Inflight" | "Success" | "Failed";
