// Hold-window maths for Fiber hold invoices (fnn v0.10.1). Pure functions, no clock reads.
//
// Facts from fnn source (crates/fiber-lib/src/fiber):
// - The receiver fails a held TLC back once `tlc.expiry < now + 160 min + 60 s` (channel.rs).
// - `final_expiry_delta` must be between 160 min and 14 days (config.rs MIN_TLC_EXPIRY_DELTA).
// - The payer adds R, a random multiple of 4 h between 4 h and `tlc_expiry_limit` minus hop
//   budgets; pinning `tlc_expiry_limit = F + 4 h (+ hop deltas)` makes R exactly 4 h (graph.rs).
// - Each routing hop adds its `tlc_expiry_delta` (we set 4 h on the hub explicitly).
// - Whole-route cap MAX_PAYMENT_TLC_EXPIRY_LIMIT is 14 days.
import { DAY_MS, HOUR_MS, MINUTE_MS } from "./units";

export const MIN_FINAL_EXPIRY_DELTA_MS = 160 * MINUTE_MS;
export const MAX_TLC_EXPIRY_LIMIT_MS = 14 * DAY_MS;
/** Payer-side random reserve, exactly 4 h once `tlc_expiry_limit` is pinned. */
export const PAYER_RESERVE_MS = 4 * HOUR_MS;
/** Receiver fails a held TLC back at expiry minus this (160 min plus the 60 s check tick). */
export const RECEIVER_FAILBACK_MS = 161 * MINUTE_MS;
/** We resolve every hold at least this long before its fail-back point. */
export const GUARD_MARGIN_MS = 30 * MINUTE_MS;
/** An alarm fires this long before the guard. */
export const GUARD_ALARM_LEAD_MS = 60 * MINUTE_MS;
/** Extra slack added to F on top of the receiver's fail-back window. */
export const F_SLACK_MS = 60 * MINUTE_MS;
/** Holds may be locked from this long before the event starts. */
export const LOCK_WINDOW_LEAD_MS = 72 * HOUR_MS;
/** Event duration cap in v1. */
export const MAX_EVENT_DURATION_MS = 24 * HOUR_MS;
/** Invoice `expiry` covers the whole hold plus this. */
export const INVOICE_EXPIRY_SLACK_MS = HOUR_MS;

export type HoldProfile = "standard" | "expiry_demo" | "judge_sandbox";
export type ReceiverKind = "host" | "hub";

export interface HoldPlanInput {
  /** Lock time L (server clock, ms). */
  lockAt: number;
  eventStart: number;
  eventEnd: number;
  graceMs: number;
  profile: HoldProfile;
  receiver: ReceiverKind;
  /** The hub's `tlc_expiry_delta` on the hub-to-host channel (host-node mode only). */
  hubHopDeltaMs: number;
}

export interface HoldPlan {
  /** Hold length H = (E + G) - L. */
  holdMs: number;
  /** Invoice `final_expiry_delta` F (ms). */
  finalExpiryDeltaMs: number;
  /** Payer `tlc_expiry_limit` T (ms). */
  tlcExpiryLimitMs: number;
  /** Invoice `expiry` (seconds). */
  invoiceExpirySeconds: number;
  /** Expected final-hop TLC expiry X = L + F + 4 h (real X comes from the hub after Received). */
  expectedTlcExpiry: number;
  /** Fail-back point P = X - 161 min. */
  expectedFailBackAt: number;
  /** Guard time = P - 30 min. */
  expectedGuardAt: number;
}

export type GuardRefusal =
  | "outside_lock_window"
  | "event_too_long"
  | "event_already_over"
  | "final_delta_too_small"
  | "tlc_limit_too_large"
  | "window_too_short";

export interface GuardResult {
  ok: boolean;
  reason?: GuardRefusal;
  plan?: HoldPlan;
}

export function lockWindowOpensAt(eventStart: number, rsvpAt?: number): number {
  const opens = eventStart - LOCK_WINDOW_LEAD_MS;
  return rsvpAt !== undefined ? Math.max(opens, rsvpAt) : opens;
}

/** Computes F, T and the expected timeline for a hold locked at `lockAt`. */
export function planHold(input: HoldPlanInput): HoldPlan {
  const settleBy = input.eventEnd + input.graceMs;
  const holdMs = Math.max(0, settleBy - input.lockAt);
  const finalExpiryDeltaMs =
    input.profile === "expiry_demo"
      ? MIN_FINAL_EXPIRY_DELTA_MS
      : Math.max(MIN_FINAL_EXPIRY_DELTA_MS, roundUpToMinute(holdMs + RECEIVER_FAILBACK_MS + F_SLACK_MS));
  const hop = input.receiver === "host" ? input.hubHopDeltaMs : 0;
  const tlcExpiryLimitMs = finalExpiryDeltaMs + PAYER_RESERVE_MS + hop;
  const expectedTlcExpiry = input.lockAt + finalExpiryDeltaMs + PAYER_RESERVE_MS;
  const expectedFailBackAt = expectedTlcExpiry - RECEIVER_FAILBACK_MS;
  const expectedGuardAt = expectedFailBackAt - GUARD_MARGIN_MS;
  const invoiceExpirySeconds = Math.ceil((expectedTlcExpiry - input.lockAt + INVOICE_EXPIRY_SLACK_MS) / 1000);
  return {
    holdMs,
    finalExpiryDeltaMs,
    tlcExpiryLimitMs,
    invoiceExpirySeconds,
    expectedTlcExpiry,
    expectedFailBackAt,
    expectedGuardAt,
  };
}

/**
 * Pre-flight check before `new_invoice`: L inside the lock window, F >= 160 min,
 * T <= 14 days, and the guard time falls after end plus grace.
 * The expiry-demo profile deliberately skips the last rule: its hold is meant to reach the guard.
 */
export function preflightGuard(input: HoldPlanInput & { lockWindowOpensAt: number }): GuardResult {
  if (input.eventEnd - input.eventStart > MAX_EVENT_DURATION_MS) return { ok: false, reason: "event_too_long" };
  if (input.lockAt < input.lockWindowOpensAt) return { ok: false, reason: "outside_lock_window" };
  if (input.lockAt >= input.eventEnd + input.graceMs) return { ok: false, reason: "event_already_over" };
  const plan = planHold(input);
  if (plan.finalExpiryDeltaMs < MIN_FINAL_EXPIRY_DELTA_MS) return { ok: false, reason: "final_delta_too_small" };
  if (plan.tlcExpiryLimitMs > MAX_TLC_EXPIRY_LIMIT_MS) return { ok: false, reason: "tlc_limit_too_large" };
  if (input.profile !== "expiry_demo" && plan.expectedGuardAt <= input.eventEnd + input.graceMs) {
    return { ok: false, reason: "window_too_short", plan };
  }
  return { ok: true, plan };
}

export interface ObservedTimeline {
  tlcExpiry: number;
  failBackAt: number;
  guardAt: number;
  alarmAt: number;
}

/** Timeline from the real TLC expiry the hub reports after the invoice is Received. */
export function timelineFromTlcExpiry(tlcExpiry: number): ObservedTimeline {
  const failBackAt = tlcExpiry - RECEIVER_FAILBACK_MS;
  const guardAt = failBackAt - GUARD_MARGIN_MS;
  return { tlcExpiry, failBackAt, guardAt, alarmAt: guardAt - GUARD_ALARM_LEAD_MS };
}

/** Post-Received check: the real guard time must fall after end plus grace. */
export function postReceivedGuard(args: {
  tlcExpiry: number;
  eventEnd: number;
  graceMs: number;
  profile: HoldProfile;
}): { ok: boolean; timeline: ObservedTimeline } {
  const timeline = timelineFromTlcExpiry(args.tlcExpiry);
  if (args.profile === "expiry_demo") return { ok: true, timeline };
  return { ok: timeline.guardAt > args.eventEnd + args.graceMs, timeline };
}

function roundUpToMinute(ms: number): number {
  return Math.ceil(ms / MINUTE_MS) * MINUTE_MS;
}
