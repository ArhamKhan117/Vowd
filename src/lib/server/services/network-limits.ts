// Limits a deployment puts on itself. Testnet runs without them by default; mainnet runs as a
// small, invite-only demo with real CKB: hosts are named in VOWD_HOST_ALLOWLIST, every event needs
// its invite link, bonds and seats are capped, live holds are capped across every node, the
// treasury has a total gift budget, and VOWD_PAUSED stops anything new at once. Holds already
// taken always resolve normally: none of these limits ever blocks a release or a settlement.
import { randomBytes } from "node:crypto";
import type { Ctx } from "../context";
import { HttpError } from "../http";
import { ckbToShannons, formatCkb } from "@/lib/shared/units";
import { networkInfo } from "@/lib/shared/network";
import { safeEqual } from "../crypto";

const LIVE_STATES = "('invoice_pending', 'invoice_open', 'held', 'cancel_requested', 'settle_requested', 'unknown')";

/** Refuses new RSVPs, holds and gifts while the deployment is paused. */
export function assertNotPaused(ctx: Pick<Ctx, "config">): void {
  if (ctx.config.limits.paused) {
    throw new HttpError(503, "paused", "Vowd is paused for new reservations right now. Holds already taken are not affected.");
  }
}

/** Host sign-in on a deployment with an allowlist (always on mainnet). */
export function hostAllowed(ctx: Pick<Ctx, "config">, email: string): boolean {
  const list = ctx.config.VOWD_HOST_ALLOWLIST;
  return list.length === 0 || list.includes(email.trim().toLowerCase());
}

/** Checks an event's bond and seats against the deployment's caps (0 means no cap). */
export function assertEventWithinLimits(ctx: Pick<Ctx, "config">, e: { bondShannons?: string | bigint; capacity?: number }): void {
  const { maxBondCkb, maxCapacity } = ctx.config.limits;
  if (maxBondCkb > 0 && e.bondShannons !== undefined && BigInt(e.bondShannons) > ckbToShannons(maxBondCkb)) {
    throw new HttpError(400, "invalid", `bond: at most ${formatCkb(ckbToShannons(maxBondCkb))} on ${networkInfo(ctx.config.FIBER_MODE).label.toLowerCase()}`);
  }
  if (maxCapacity > 0 && e.capacity !== undefined && e.capacity > maxCapacity) {
    throw new HttpError(400, "invalid", `capacity: at most ${maxCapacity} seats on ${networkInfo(ctx.config.FIBER_MODE).label.toLowerCase()}`);
  }
}

export function liveHoldCount(ctx: Pick<Ctx, "db">): number {
  return (ctx.db.prepare(`SELECT COUNT(*) AS n FROM holds WHERE state IN ${LIVE_STATES}`).get() as { n: number }).n;
}

/** True when the deployment already carries its maximum of live holds (0: no maximum). */
export function liveHoldRoomFull(ctx: Pick<Ctx, "db" | "config">): boolean {
  const max = ctx.config.limits.maxLiveHolds;
  return max > 0 && liveHoldCount(ctx) >= max;
}

/**
 * Refuses a new lock when the deployment already carries its maximum of live holds. A quick check
 * before any work; startLock checks again, counting every hold it creates, where it creates them.
 */
export function assertLiveHoldRoom(ctx: Pick<Ctx, "db" | "config">): void {
  if (liveHoldRoomFull(ctx)) {
    throw new HttpError(503, "network_full", "Vowd is holding as many bonds as this demo allows. Try again after the current events end.");
  }
}

/** Shannons the treasury has given to guest wallets so far (sent or on the way). */
export function giftedTotal(ctx: Pick<Ctx, "db">): bigint {
  const rows = ctx.db.prepare("SELECT amount_shannons FROM treasury_transfers WHERE guest_node_id IS NOT NULL AND state != 'failed'").all() as {
    amount_shannons: string;
  }[];
  return rows.reduce((sum, r) => sum + BigInt(r.amount_shannons), 0n);
}

/** Refuses a gift that would pass the deployment's total gift budget (0 means no total). */
export function assertGiftBudget(ctx: Pick<Ctx, "db" | "config">, amount: bigint): void {
  const budget = ctx.config.limits.giftBudgetCkb;
  if (budget <= 0) return;
  if (giftedTotal(ctx) + amount > ckbToShannons(budget)) {
    throw new HttpError(429, "gift_limit", "This demo's sponsored budget is used up. Guests who already have a Vowd wallet can still reserve.");
  }
}

/** A new event's invite code, or null when this deployment does not need invites. */
export function newInviteCode(ctx: Pick<Ctx, "config">): string | null {
  return ctx.config.limits.inviteOnly ? randomBytes(12).toString("base64url") : null;
}

/** Refuses an RSVP without the event's invite code (only when the event has one). */
export function assertInvite(event: { invite_code?: string | null }, invite: string | undefined): void {
  if (!event.invite_code) return;
  if (!invite) throw new HttpError(403, "invite_required", "This event is invite only. Use the invite link from the host.");
  if (!safeEqual(invite, event.invite_code)) throw new HttpError(403, "invite_invalid", "This invite link is not valid for this event. Ask the host for a new one.");
}
