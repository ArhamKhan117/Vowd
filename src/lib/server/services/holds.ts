// The hold state machine. Every transition is a single guarded UPDATE (WHERE state = expected)
// inside a transaction, so a check-in and a settle can never both win:
//   invoice_pending -> invoice_open -> held -> cancel_requested -> cancelled
//                                          \-> settle_requested -> settled
//   plus failed (never received) and unknown (node unreadable; reconciliation decides).
// A check-in writes its row and moves the hold to cancel_requested in one transaction; the
// settle path only takes holds still `held` with no check-in row. A check-in recorded after the
// event's doors closed is not a check-in: it writes a late_admits row, the RSVP becomes
// admitted_late, the hold stays held and is settled through requestLateSettle, its own guarded
// transition (which also refuses any hash with a check-in).
import { splitBond } from "@/lib/shared/bond";
import type { CancelReason, HoldPart, HoldState, RsvpState } from "@/lib/shared/domain";
import { lockWindowOpensAt, postReceivedGuard, preflightGuard, type GuardRefusal } from "@/lib/shared/timing";
import { fromHex, toHex } from "@/lib/shared/units";
import { isInvoiceOn, networkInfo } from "@/lib/shared/network";
import { audit, clearAlarm, raiseAlarm, type Actor } from "../audit";
import type { Ctx } from "../context";
import { newPreimage, randomId, sha256Hex } from "../crypto";
import { tx } from "../db";
import type { EventRow, HoldRow, HostRow, RsvpRow } from "../db/rows";
import { FiberNode, channelAsset, findPendingTlc, hopHint, outpointString } from "../fiber/node";
import { ASSETS, isAssetId, udtTypeScript, type AssetId } from "@/lib/shared/assets";
import { FiberRpcError, type Priority } from "../fiber/rpc";
import { channelStateName, type Channel, type HopHint, type InvoiceStatus } from "../fiber/types";
import { hostForEvent, hostForHold, liveHoldsOnNode } from "./destinations";
import { liveHoldCount } from "./network-limits";
import { markQuorumIfMet, quorumClosed } from "./quorum";
import { appendReceipt, type LogMethod } from "./receipts";

export const LIVE_HOLD_STATES: HoldState[] = ["invoice_pending", "invoice_open", "held", "cancel_requested", "settle_requested", "unknown"];
/** A payment that has not reached the receiver this long after send_payment returned is stuck. */
export const STUCK_PAYMENT_MS = 120_000;
/** A pending hold younger than this still belongs to the startLock call creating its invoice. */
export const PENDING_GRACE_MS = 60_000;

export interface SendPlan {
  holdId: string;
  paymentHash: string;
  invoice: string;
  amountShannons: string;
  receiver: "host" | "hub";
  /** Exact `send_payment` params for the guest's browser node. */
  sendPayment: {
    invoice: string;
    tlc_expiry_limit: string;
    max_fee_amount: string;
    hop_hints?: HopHint[];
  };
  tlcExpiryLimitMs: number;
  finalExpiryDeltaMs: number;
  expectedTlcExpiry: number;
  expectedGuardAt: number;
  hubPubkey: string;
  receiverPubkey: string | null;
  /** What the bond is paid in; the guest's node pays over its channel for this asset. */
  asset: AssetId;
  /** "whole", or which of the two holds of a partial-forfeit bond this plan pays. */
  part: HoldPart;
  /** 0-based position of this part and how many parts the bond has; the guest pays them in order. */
  partIndex?: number;
  partCount?: number;
}

export type LockRefusalReason =
  | GuardRefusal
  | "bad_state"
  | "event_not_open"
  | "host_cap_reached"
  | "host_capacity"
  | "node_unavailable"
  | "host_not_ready"
  | "requests_closed"
  /** The deployment carries VOWD_MAX_LIVE_HOLDS live holds (checked where the holds are created). */
  | "network_full"
  /** The caller allows no new lock attempt now (paused deployment, or no room for more holds). */
  | "no_new_attempt";

export type StartLockResult =
  | { ok: true; plan: SendPlan; reused: boolean }
  | { ok: true; awaiting: true; holdId: string; paymentHash: string }
  /** `retry`: the event or its receiving node changed while this lock was being prepared; locking again uses the new terms. */
  | { ok: false; reason: LockRefusalReason; retry?: true };

// ---------- loading helpers ----------

export function getHold(ctx: Pick<Ctx, "db">, id: string): HoldRow | undefined {
  return ctx.db.prepare("SELECT * FROM holds WHERE id = ?").get(id) as HoldRow | undefined;
}

export function getHoldByHash(ctx: Pick<Ctx, "db">, hash: string): HoldRow | undefined {
  return ctx.db.prepare("SELECT * FROM holds WHERE payment_hash = ?").get(hash) as HoldRow | undefined;
}

/** SQL order of the parts of one attempt: the whole bond or the share first, then the rest. */
export const PART_ORDER = "CASE part WHEN 'rest' THEN 1 ELSE 0 END";

/**
 * The primary hold of the latest lock attempt: the whole bond, or the share of a two-part bond
 * (its payment hash is the one the ticket QR signs). Deterministic with two holds per attempt.
 */
export function latestHold(ctx: Pick<Ctx, "db">, rsvpId: string): HoldRow | undefined {
  return ctx.db.prepare(`SELECT * FROM holds WHERE rsvp_id = ? ORDER BY attempt DESC, ${PART_ORDER} LIMIT 1`).get(rsvpId) as
    | HoldRow
    | undefined;
}

/** Every hold of the latest lock attempt, primary first (one for a whole bond, two for a split one). */
export function latestAttempt(ctx: Pick<Ctx, "db">, rsvpId: string): HoldRow[] {
  return ctx.db
    .prepare(
      `SELECT * FROM holds WHERE rsvp_id = ? AND attempt = (SELECT MAX(attempt) FROM holds WHERE rsvp_id = ?) ORDER BY ${PART_ORDER}`,
    )
    .all(rsvpId, rsvpId) as HoldRow[];
}

/** The other holds of a hold's attempt (the sibling part of a two-part bond; none for a whole bond). */
export function siblingHolds(ctx: Pick<Ctx, "db">, hold: Pick<HoldRow, "id" | "rsvp_id" | "attempt">): HoldRow[] {
  return ctx.db
    .prepare(`SELECT * FROM holds WHERE rsvp_id = ? AND attempt = ? AND id != ? ORDER BY ${PART_ORDER}`)
    .all(hold.rsvp_id, hold.attempt, hold.id) as HoldRow[];
}

/** True when every part of the latest attempt is held: the whole bond is locked. */
export function bondLocked(ctx: Pick<Ctx, "db">, rsvpId: string): boolean {
  const parts = latestAttempt(ctx, rsvpId);
  return parts.length > 0 && parts.every((h) => h.state === "held");
}

export function liveHoldsForRsvp(ctx: Pick<Ctx, "db">, rsvpId: string): HoldRow[] {
  return ctx.db
    .prepare(`SELECT * FROM holds WHERE rsvp_id = ? AND state IN (${LIVE_HOLD_STATES.map(() => "?").join(",")})`)
    .all(rsvpId, ...LIVE_HOLD_STATES) as HoldRow[];
}

interface HoldContext {
  hold: HoldRow;
  rsvp: RsvpRow;
  event: EventRow;
  host: HostRow;
}

function loadHoldContext(ctx: Pick<Ctx, "db">, holdId: string): HoldContext {
  const row = ctx.db
    .prepare(
      `SELECT h.id AS hold_id, r.id AS rsvp_id, e.id AS event_id, e.host_id AS host_id
       FROM holds h JOIN rsvps r ON r.id = h.rsvp_id JOIN events e ON e.id = r.event_id WHERE h.id = ?`,
    )
    .get(holdId) as { hold_id: string; rsvp_id: string; event_id: string; host_id: string } | undefined;
  if (!row) throw new Error(`hold ${holdId} not found`);
  return {
    hold: getHold(ctx, row.hold_id)!,
    rsvp: ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(row.rsvp_id) as RsvpRow,
    event: ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(row.event_id) as EventRow,
    // The node this hold was created on (its destination, or the host's own node).
    host: hostForHold(ctx, ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(row.host_id) as HostRow, row.hold_id),
  };
}

export function receiverNode(ctx: Pick<Ctx, "fiber">, host: HostRow, receiver: "host" | "hub"): FiberNode {
  return ctx.fiber.receiverFor(host, receiver);
}

/** Bumps version counters so SSE streams pick the change up. Call inside the transaction. */
export function touch(ctx: Pick<Ctx, "db" | "clock">, rsvpId: string, eventId: string): void {
  const t = ctx.clock.now();
  ctx.db.prepare("UPDATE rsvps SET version = version + 1, updated_at = ? WHERE id = ?").run(t, rsvpId);
  ctx.db.prepare("UPDATE events SET version = version + 1, updated_at = ? WHERE id = ?").run(t, eventId);
}

function setHold(ctx: Pick<Ctx, "db" | "clock">, id: string, from: HoldState[], patch: Partial<HoldRow>): boolean {
  const keys = Object.keys(patch);
  const sets = keys.map((k) => `${k} = @${k}`).join(", ");
  const res = ctx.db
    .prepare(
      `UPDATE holds SET ${sets}${sets ? ", " : ""}updated_at = @__now WHERE id = @__id AND state IN (${from
        .map((_, i) => `@__from${i}`)
        .join(",")})`,
    )
    .run({
      ...patch,
      __now: ctx.clock.now(),
      __id: id,
      ...Object.fromEntries(from.map((s, i) => [`__from${i}`, s])),
    });
  return res.changes === 1;
}

function setRsvpState(ctx: Pick<Ctx, "db" | "clock">, rsvpId: string, from: RsvpState[], to: RsvpState, extra: Partial<RsvpRow> = {}): boolean {
  const patch = { state: to, ...extra } as Record<string, unknown>;
  const sets = Object.keys(patch).map((k) => `${k} = @${k}`).join(", ");
  const res = ctx.db
    .prepare(
      `UPDATE rsvps SET ${sets}, updated_at = @__now WHERE id = @__id AND state IN (${from.map((_, i) => `@__f${i}`).join(",")})`,
    )
    .run({ ...patch, __now: ctx.clock.now(), __id: rsvpId, ...Object.fromEntries(from.map((s, i) => [`__f${i}`, s])) });
  return res.changes === 1;
}

// ---------- lock ----------

/**
 * The ready hub channel to `nodePubkey` with the most free hub-side balance (local minus what is
 * already held on it), as a stored outpoint string; "full" when none can carry `amount`; null when
 * the hub cannot be read (the stored channel is used and the payment itself will fail if short).
 */
async function pickRouteChannel(ctx: Ctx, nodePubkey: string, amount: bigint, asset: AssetId = "ckb"): Promise<string | "full" | null> {
  let channels: Channel[];
  try {
    channels = await ctx.fiber.hub.listChannels(nodePubkey);
  } catch {
    return null;
  }
  const free = (c: Channel) => fromHex(c.local_balance) - fromHex(c.offered_tlc_balance);
  // Only channels of the bond's asset can carry it (a stablecoin channel holds no CKB to route).
  const ready = channels.filter((c) => channelStateName(c.state) === "ChannelReady" && c.channel_outpoint && channelAsset(c) === asset);
  ready.sort((a, b) => (free(b) > free(a) ? 1 : free(b) < free(a) ? -1 : 0));
  const best = ready[0];
  // The stored outpoint is a CKB channel: with no stablecoin channel at all, nothing can carry it.
  if (!best) return asset === "ckb" ? null : "full";
  if (free(best) < amount) return "full";
  return outpointString(best.channel_outpoint);
}

/** True once an approval event's decision time has passed: requests no longer lock bonds. */
export function requestsClosed(ev: Pick<EventRow, "approval_required" | "approval_decide_at">, now: number): boolean {
  return ev.approval_required === 1 && ev.approval_decide_at !== null && now >= ev.approval_decide_at;
}

/** A seat moves to locking; a request stays a request while its bond is locked. Inside the transaction. */
function lockingState(ctx: Pick<Ctx, "db" | "clock">, rsvpId: string, state: RsvpState): boolean {
  return state === "requested" ? setRsvpState(ctx, rsvpId, ["requested"], "requested") : setRsvpState(ctx, rsvpId, ["reserved", "locking"], "locking");
}

/** The event fields a hold is built from: a lock prepared with other values must not create holds. */
const LOCK_TERMS = [
  "bond_shannons",
  "bond_asset",
  "late_share_pct",
  "doors_close_at",
  "starts_at",
  "ends_at",
  "grace_minutes",
  "hold_profile",
  "receiver",
  "destination_id",
] as const satisfies readonly (keyof EventRow)[];

/** The host's receiving node fields a lock routes by. */
const LOCK_NODE = ["mode", "node_rpc_url", "node_pubkey"] as const satisfies readonly (keyof HostRow)[];

/**
 * Re-checks, inside a transaction, what startLock read before awaiting the hub or the receiving
 * node: the event is still open, its terms and destination are the ones the holds were built
 * from, and the host still points at the node the holds go to. Null when the lock may go on.
 */
function lockStillValid(ctx: Ctx, read: { event: EventRow; host: HostRow }): Extract<StartLockResult, { ok: false }> | null {
  const ev = ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(read.event.id) as EventRow | undefined;
  if (!ev || ev.status !== "published" || quorumClosed(ev, ctx.clock.now())) return { ok: false, reason: "event_not_open" };
  if (LOCK_TERMS.some((k) => (ev[k] ?? null) !== (read.event[k] ?? null))) return { ok: false, reason: "event_not_open", retry: true };
  // A destination's node never changes (a new node is a new destination); the host's own node can.
  if (read.event.destination_id) return null;
  const host = ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(read.host.id) as HostRow | undefined;
  if (!host || LOCK_NODE.some((k) => (host[k] ?? null) !== (read.host[k] ?? null))) return { ok: false, reason: "event_not_open", retry: true };
  return null;
}

/**
 * Starts (or resumes) the lock for an RSVP: pre-flight guard, preimage first (sealed and stored
 * before new_invoice is called), hold invoice on the receiving node, and the exact send_payment
 * parameters for the guest's page.
 */
export async function startLock(
  ctx: Ctx,
  rsvpId: string,
  actor: Actor,
  opts: {
    abandonPaymentHash?: string;
    /**
     * False when no new lock attempt may start (the deployment is paused or has no room for more
     * holds): an attempt already under way still continues, and a broken one is still released.
     */
    allowNewAttempt?: boolean;
  } = {},
): Promise<StartLockResult> {
  if (opts.abandonPaymentHash) {
    // The guest's own node reports this attempt as definitively Failed (for example no route).
    // Check the receiver first: only an attempt that never arrived is cancelled and replaced.
    // Either part of a two-part bond may be the one the guest's node gave up on.
    const prior = latestAttempt(ctx, rsvpId).find((h) => h.payment_hash === opts.abandonPaymentHash);
    if (prior && prior.state === "invoice_open") {
      const seen = await observeHold(ctx, prior.id, actor);
      if (seen.hold.state === "held") return { ok: true, awaiting: true, holdId: prior.id, paymentHash: prior.payment_hash };
      if (seen.hold.state === "invoice_open") await requestCancel(ctx, prior.id, "stuck_payment", actor);
    }
  }
  const rsvp = ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(rsvpId) as RsvpRow | undefined;
  // A request on an approval event locks its bond exactly like a seat, but stays a request.
  if (!rsvp || !["reserved", "locking", "requested"].includes(rsvp.state) || rsvp.bond_waived === 1) return { ok: false, reason: "bad_state" };
  const event = ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(rsvp.event_id) as EventRow;
  if (rsvp.state === "requested" && requestsClosed(event, ctx.clock.now())) return { ok: false, reason: "requests_closed" };
  // The node new holds go to: the event's destination, or the host's own node.
  const ownHost = ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(event.host_id) as HostRow;
  const host = hostForEvent(ctx, event, ownHost);
  if (event.status !== "published") return { ok: false, reason: "event_not_open" };
  // Past the minimum seats decision time without the minimum: the event is being cancelled.
  if (quorumClosed(event, ctx.clock.now())) return { ok: false, reason: "event_not_open" };
  const receiver = event.receiver === "host" && host.mode === "host_node" ? "host" : "hub";
  if (receiver === "host" && (!host.node_pubkey || !host.hub_channel_outpoint)) return { ok: false, reason: "host_not_ready" };

  // The hub may have several channels to the receiving node (several hosts can share Vowd's demo
  // node): route each new hold over the ready one with the most free balance on the hub's side.
  const asset = bondAsset(event);
  // Fallback mode forwards kept bonds by CKB keysend: a stablecoin bond needs a receiving node.
  if (asset !== "ckb" && receiver === "hub") return { ok: false, reason: "host_not_ready" };
  let routeOutpoint = asset === "ckb" ? host.hub_channel_outpoint : null;
  if (receiver === "host") {
    const route = await pickRouteChannel(ctx, host.node_pubkey!, BigInt(event.bond_shannons), asset);
    if (route === "full") return { ok: false, reason: "host_capacity" };
    if (route) routeOutpoint = route;
    else if (asset !== "ckb") return { ok: false, reason: "node_unavailable" };
  }

  const now = ctx.clock.now();
  const guard = preflightGuard({
    lockAt: now,
    eventStart: event.starts_at,
    eventEnd: event.ends_at,
    graceMs: event.grace_minutes * 60_000,
    profile: event.hold_profile,
    receiver,
    hubHopDeltaMs: ctx.fiber.hubTlcExpiryDeltaMs,
    lockWindowOpensAt: lockWindowOpensAt(event.starts_at),
  });

  // A lock attempt is one hold, or two for a partial-forfeit bond (the late-arrival share, then
  // the rest), paid one after the other. An attempt in progress is resumed part by part.
  let attempt = latestAttempt(ctx, rsvpId);
  const isLive = (h: HoldRow) => LIVE_HOLD_STATES.includes(h.state);
  let live = attempt.filter(isLive);
  if (live.length > 0 && live.length < attempt.length) {
    // One part of a two-part lock ended (failed or cancelled) without the other: release what is
    // left of it, so the guest starts again from nothing.
    for (const h of live) await requestCancel(ctx, h.id, "stuck_payment", actor);
    attempt = latestAttempt(ctx, rsvpId);
    if (attempt.some(isLive)) return { ok: false, reason: "bad_state" };
    live = [];
  }
  if (live.length > 0) {
    if (live.some((h) => !["invoice_open", "held"].includes(h.state) || (h.state === "invoice_open" && !h.invoice))) return { ok: false, reason: "bad_state" };
    if (live.every((h) => h.state === "held")) return { ok: false, reason: "bad_state" };
    const unpaid = attempt.find((h) => h.state === "invoice_open" && !h.payment_sent_at);
    if (!unpaid) {
      // Every part was sent: never pay again, wait for the receiver.
      const waiting = attempt.find((h) => h.state === "invoice_open")!;
      return { ok: true, awaiting: true, holdId: waiting.id, paymentHash: waiting.payment_hash };
    }
    const expiresAt = unpaid.created_at + unpaid.invoice_expiry_s * 1000;
    // An unpaid invoice is only reused while a fresh lock would also be allowed now: never after
    // the event is over, and never with a window that no longer covers end plus grace.
    if (guard.ok && expiresAt - now > 30 * 60_000) {
      const index = attempt.indexOf(unpaid);
      return { ok: true, reused: true, plan: withPart(await buildPlan(ctx, unpaid, host, receiver, routeOutpoint), index, attempt.length) };
    }
    for (const h of live) await requestCancel(ctx, h.id, "stuck_payment", actor);
    if (!guard.ok) return { ok: false, reason: guard.reason ?? "window_too_short" };
    if (latestAttempt(ctx, rsvpId).some(isLive)) return { ok: false, reason: "bad_state" };
  }
  // From here on this is a brand-new attempt (new holds).
  if (opts.allowNewAttempt === false) return { ok: false, reason: "no_new_attempt" };

  const split = lateSplit(event);
  const parts: { part: HoldPart; amount: bigint }[] = split
    ? [
        { part: "share", amount: split.share },
        { part: "rest", amount: split.rest },
      ]
    : [{ part: "whole", amount: BigInt(event.bond_shannons) }];

  if (!guard.ok || !guard.plan) return { ok: false, reason: guard.reason ?? "window_too_short" };
  const plan = guard.plan;

  const nextAttempt = (attempt[0]?.attempt ?? 0) + 1;
  const rows = parts.map((p) => ({ ...p, id: randomId(), ...newPreimage() }));
  const inserted = tx(ctx.db, (): Extract<StartLockResult, { ok: false }> | null => {
    // The route lookup above awaited the hub: re-check, before a hold can exist, that the event is
    // still open (a host or minimum-seats cancel may have committed meanwhile), that its terms and
    // destination are the ones the holds are built from, and that the host's node is the one routed.
    const changed = lockStillValid(ctx, { event, host: ownHost });
    if (changed) return changed;
    // Limits on live holds count every part, and are checked here so concurrent locks cannot both pass.
    const maxLive = ctx.config.limits.maxLiveHolds;
    if (maxLive > 0 && liveHoldCount(ctx) + parts.length > maxLive) return { ok: false, reason: "network_full" };
    // Per receiving node, across every host and destination that uses it; each part is a TLC.
    if (receiver === "host" && liveHoldsOnNode(ctx, host.node_pubkey!) + parts.length > host.live_hold_cap) return { ok: false, reason: "host_cap_reached" };
    if (!lockingState(ctx, rsvpId, rsvp.state)) return { ok: false, reason: "bad_state" };
    for (const r of rows) {
      ctx.db
        .prepare(
          `INSERT INTO holds (id, rsvp_id, attempt, payment_hash, preimage_enc, amount_shannons, receiver,
             final_expiry_delta_ms, tlc_expiry_limit_ms, invoice_expiry_s, state, expected_tlc_expiry, created_at, updated_at, destination_id, part,
             node_rpc_url, node_pubkey, node_token_enc)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'invoice_pending', ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          r.id,
          rsvpId,
          nextAttempt,
          r.paymentHash,
          ctx.box.seal(r.preimage, `preimage:${r.paymentHash}`),
          r.amount.toString(),
          receiver,
          plan.finalExpiryDeltaMs,
          plan.tlcExpiryLimitMs,
          plan.invoiceExpirySeconds,
          plan.expectedTlcExpiry,
          now,
          now,
          receiver === "host" ? (event.destination_id ?? null) : null,
          r.part,
          // The node the hold lives on, so it resolves there whatever the host points at later.
          receiver === "host" ? host.node_rpc_url : null,
          receiver === "host" ? host.node_pubkey : null,
          receiver === "host" ? host.node_token_enc : null,
        );
      audit(ctx, actor, "hold", r.id, "created", { payment_hash: r.paymentHash, receiver, part: r.part, F: plan.finalExpiryDeltaMs, T: plan.tlcExpiryLimitMs });
    }
    touch(ctx, rsvpId, event.id);
    return null;
  });
  if (inserted) return inserted;

  const node = receiverNode(ctx, host, receiver);
  const created: string[] = [];
  try {
    for (const r of rows) {
      const { invoiceAddress } = await node.newHoldInvoice({
        amount: r.amount,
        paymentHash: r.paymentHash,
        description: `vowd:${event.id}:${sha256Hex(rsvp.ticket_id).slice(0, 16)}${r.part === "whole" ? "" : `:${r.part}`}`,
        expirySeconds: plan.invoiceExpirySeconds,
        finalExpiryDeltaMs: plan.finalExpiryDeltaMs,
        currency: networkInfo(ctx.fiber.mode).invoiceCurrency,
        allowTrampolineRouting: receiver === "host",
        udtTypeScript: udtTypeScript(ASSETS[asset]),
      });
      created.push(r.paymentHash);
      if (!/^fib[tbd]/.test(invoiceAddress)) throw new Error("invoice is not on a Fiber network");
      if (ctx.fiber.mode !== "sim" && !isInvoiceOn(ctx.fiber.mode, invoiceAddress)) throw new Error(`invoice is not a ${ctx.fiber.mode} invoice`);
      const stored = tx(ctx.db, (): Extract<StartLockResult, { ok: false }> | null => {
        // Creating the invoice awaited the node too: never hand out a plan for an event that closed
        // or changed meanwhile.
        const changed = lockStillValid(ctx, { event, host: ownHost });
        if (changed) return changed;
        // The poller leaves young pending holds alone, but if anything moved this hold meanwhile
        // the invoice must not be handed out.
        const ok = setHold(ctx, r.id, ["invoice_pending"], { state: "invoice_open", invoice: invoiceAddress, invoice_status: "Open", invoice_status_at: ctx.clock.now() });
        if (ok) touch(ctx, rsvpId, event.id);
        return ok ? null : { ok: false, reason: "node_unavailable" };
      });
      if (stored) {
        // No part of this attempt is handed out: its invoices are cancelled and its holds end.
        for (const h of created) await node.cancelInvoice(h).catch(() => undefined);
        endAttempt(ctx, rows, rsvpId, event.id, stored.retry ? "event changed while locking" : "not handed out", actor);
        return stored;
      }
    }
  } catch (err) {
    // No part of this attempt is handed out: invoices already created are cancelled.
    for (const h of created) await node.cancelInvoice(h).catch(() => undefined);
    endAttempt(ctx, rows, rsvpId, event.id, errMsg(err), actor, "new_invoice_failed");
    return { ok: false, reason: "node_unavailable" };
  }
  return { ok: true, reused: false, plan: withPart(await buildPlan(ctx, getHold(ctx, rows[0]!.id)!, host, receiver, routeOutpoint), 0, rows.length) };
}

/** An attempt whose invoices were cancelled before any was handed out: its holds fail and the seat is reserved again. */
function endAttempt(ctx: Ctx, rows: { id: string }[], rsvpId: string, eventId: string, error: string, actor: Actor, action = "attempt_abandoned"): void {
  tx(ctx.db, () => {
    for (const r of rows) setHold(ctx, r.id, ["invoice_pending", "invoice_open"], { state: "failed", last_error: error, resolved_at: ctx.clock.now() });
    setRsvpState(ctx, rsvpId, ["locking"], "reserved");
    touch(ctx, rsvpId, eventId);
    audit(ctx, actor, "hold", rows[0]!.id, action, { error });
  });
}

/** The two amounts of a partial-forfeit bond, or null when a late arrival keeps the whole bond. */
export function lateSplit(event: Pick<EventRow, "late_share_pct" | "doors_close_at" | "bond_shannons">): { share: bigint; rest: bigint } | null {
  if (event.late_share_pct === null || event.doors_close_at === null) return null;
  return splitBond(BigInt(event.bond_shannons), event.late_share_pct);
}

function withPart(plan: SendPlan, index: number, count: number): SendPlan {
  return { ...plan, partIndex: index, partCount: count };
}

async function buildPlan(ctx: Ctx, hold: HoldRow, host: HostRow, receiver: "host" | "hub", routeOutpoint: string | null): Promise<SendPlan> {
  const hubPubkey = await ctx.fiber.hubPubkey();
  const amount = BigInt(hold.amount_shannons);
  // Fee is zeroed on the hub-to-host channel; allow 0.1% so a missed config fails loudly in
  // the UI's fee line rather than as "no route".
  const maxFee = receiver === "host" ? (amount + 999n) / 1000n : 0n;
  const hints =
    receiver === "host" && routeOutpoint
      ? [hopHint({ hubPubkey, outpoint: routeOutpoint, tlcExpiryDeltaMs: ctx.fiber.hubTlcExpiryDeltaMs })]
      : undefined;
  return {
    holdId: hold.id,
    paymentHash: hold.payment_hash,
    invoice: hold.invoice!,
    amountShannons: hold.amount_shannons,
    receiver,
    sendPayment: {
      invoice: hold.invoice!,
      tlc_expiry_limit: toHex(hold.tlc_expiry_limit_ms),
      max_fee_amount: toHex(maxFee),
      ...(hints ? { hop_hints: hints } : {}),
    },
    tlcExpiryLimitMs: hold.tlc_expiry_limit_ms,
    finalExpiryDeltaMs: hold.final_expiry_delta_ms,
    expectedTlcExpiry: hold.expected_tlc_expiry,
    expectedGuardAt: hold.expected_tlc_expiry - 191 * 60_000,
    hubPubkey,
    receiverPubkey: receiver === "host" ? host.node_pubkey : hubPubkey,
    asset: holdAsset(ctx, hold),
    part: hold.part,
  };
}

/** What an event's bond is paid in (fixed once published). */
export function bondAsset(event: Pick<EventRow, "bond_asset">): AssetId {
  return isAssetId(event.bond_asset) ? event.bond_asset : "ckb";
}

/** A hold is in its event's bond asset. */
export function holdAsset(ctx: Pick<Ctx, "db">, hold: Pick<HoldRow, "rsvp_id">): AssetId {
  const row = ctx.db.prepare("SELECT e.bond_asset FROM rsvps r JOIN events e ON e.id = r.event_id WHERE r.id = ?").get(hold.rsvp_id) as { bond_asset: string } | undefined;
  return row && isAssetId(row.bond_asset) ? row.bond_asset : "ckb";
}

/** The guest's page reports that send_payment returned. Never pay the same invoice twice. */
export function markPaymentSent(ctx: Ctx, rsvpId: string, paymentHash: string, actor: Actor): HoldRow | null {
  return tx(ctx.db, () => {
    const hold = ctx.db
      .prepare("SELECT * FROM holds WHERE rsvp_id = ? AND payment_hash = ?")
      .get(rsvpId, paymentHash) as HoldRow | undefined;
    if (!hold) return null;
    if (hold.state === "invoice_open" && !hold.payment_sent_at) {
      setHold(ctx, hold.id, ["invoice_open"], { payment_sent_at: ctx.clock.now() });
      audit(ctx, actor, "hold", hold.id, "payment_sent", {});
    }
    return getHold(ctx, hold.id)!;
  });
}

// ---------- observe (poller and reconciliation) ----------

export interface ObserveResult {
  hold: HoldRow;
  changed: boolean;
  status: InvoiceStatus | null;
  /** The RPC error when the receiving node could not be read (for backoff decisions). */
  error?: unknown;
}

/** Reads the receiving node (and the hub's pending TLCs) and applies whatever transition follows. */
export async function observeHold(ctx: Ctx, holdId: string, actor: Actor = "worker"): Promise<ObserveResult> {
  const hc = loadHoldContext(ctx, holdId);
  const { hold, host, event } = hc;
  const node = receiverNode(ctx, host, hold.receiver);
  let status: InvoiceStatus | null;
  try {
    status = await node.getInvoiceStatus(hold.payment_hash);
  } catch (err) {
    setHold(ctx, hold.id, [hold.state], { last_error: errMsg(err) });
    return { hold: getHold(ctx, hold.id)!, changed: false, status: null, error: err };
  }
  const now = ctx.clock.now();
  setHold(ctx, hold.id, [hold.state], { invoice_status: status, invoice_status_at: now });

  switch (hold.state) {
    case "invoice_pending":
      // startLock is still waiting on new_invoice for a young hold; only a pending hold left
      // behind by a crash is resolved here.
      if (now - hold.created_at < PENDING_GRACE_MS) return done(ctx, hold, status);
      if (status === null) {
        tx(ctx.db, () => {
          if (setHold(ctx, hold.id, ["invoice_pending"], { state: "failed", resolved_at: now, last_error: "invoice never created" })) {
            setRsvpState(ctx, hc.rsvp.id, ["locking"], "reserved");
            touch(ctx, hc.rsvp.id, event.id);
          }
        });
        await releaseSiblings(ctx, hold, "stuck_payment", actor);
        return done(ctx, hold, status);
      }
      if (status === "Received") {
        setHold(ctx, hold.id, ["invoice_pending"], { state: "invoice_open" });
        return observeHold(ctx, holdId, actor);
      }
      // The invoice exists but no guest ever received it: cancel it so a fresh lock can follow.
      await requestCancel(ctx, hold.id, "stuck_payment", actor);
      return done(ctx, hold, status);
    case "invoice_open":
      if (status === "Received") return onReceived(ctx, hc, actor);
      if (status === "Expired" || status === "Cancelled" || status === null) {
        tx(ctx.db, () => {
          if (setHold(ctx, hold.id, ["invoice_open"], { state: "failed", resolved_at: now, last_error: `invoice ${status ?? "missing"}` })) {
            setRsvpState(ctx, hc.rsvp.id, ["locking"], "reserved");
            touch(ctx, hc.rsvp.id, event.id);
          }
        });
        // The other part of a two-part bond cannot stand alone: release it too.
        await releaseSiblings(ctx, hold, "stuck_payment", actor);
        return done(ctx, hold, status);
      }
      if (status === "Paid") return onSettled(ctx, hc, actor, false);
      if (hold.payment_sent_at && now - hold.payment_sent_at > STUCK_PAYMENT_MS) {
        // Outcome unknown: cancel this invoice (a late TLC then fails back) and let the guest re-lock.
        await requestCancel(ctx, hold.id, "stuck_payment", actor);
        return done(ctx, hold, status);
      }
      return done(ctx, hold, status);
    case "held":
    case "unknown":
      if (status === "Received") {
        if (hold.state === "unknown" || hold.tlc_expiry === null || hold.tlc_expiry_observed === 0) {
          return onReceived(ctx, hc, actor);
        }
        return done(ctx, hold, status);
      }
      if (status === "Paid") return onSettled(ctx, hc, actor, false);
      if (status === "Cancelled" || status === "Expired") return onCancelled(ctx, hc, hold.cancel_reason ?? "guard", actor);
      if (status === "Open" && hold.state === "unknown") {
        setHold(ctx, hold.id, ["unknown"], { state: "invoice_open" });
      }
      return done(ctx, hold, status);
    case "cancel_requested":
      if (status === "Cancelled" || status === "Expired" || status === null) return onCancelled(ctx, hc, hold.cancel_reason ?? "guard", actor);
      if (status === "Paid") return onSettled(ctx, hc, actor, false);
      await sendCancel(ctx, hc, "normal", actor);
      return done(ctx, hold, status);
    case "settle_requested":
      if (status === "Paid") return onSettled(ctx, hc, actor, true);
      if (status === "Cancelled" || status === "Expired") {
        raiseAlarm(ctx, "hold", hold.id, "warn", "Settle was requested but the hold had already failed back");
        return onCancelled(ctx, hc, "guard", actor);
      }
      if (status === "Received") await sendSettle(ctx, hc, actor);
      return done(ctx, hold, status);
    default:
      return done(ctx, hold, status);
  }
}

function done(ctx: Ctx, before: HoldRow, status: InvoiceStatus | null): ObserveResult {
  const hold = getHold(ctx, before.id)!;
  return { hold, changed: hold.state !== before.state, status };
}

/** Reads the real TLC expiry from the hub and applies the post-Received guard. */
async function onReceived(ctx: Ctx, hc: HoldContext, actor: Actor): Promise<ObserveResult> {
  const { hold, host, event, rsvp } = hc;
  let tlcExpiry: number | null = null;
  try {
    const channels = hold.receiver === "host" && host.node_pubkey ? await ctx.fiber.hub.listChannels(host.node_pubkey) : await ctx.fiber.hub.listChannels();
    tlcExpiry = findPendingTlc(channels, hold.payment_hash)?.expiry ?? null;
  } catch (err) {
    setHold(ctx, hold.id, [hold.state], { last_error: errMsg(err) });
  }
  // Until the hub reports the TLC, use the earlier of expected and observed (conservative).
  const effective = tlcExpiry === null ? hold.expected_tlc_expiry : Math.min(tlcExpiry, hold.expected_tlc_expiry + 60_000);
  const check = postReceivedGuard({ tlcExpiry: effective, eventEnd: event.ends_at, graceMs: event.grace_minutes * 60_000, profile: event.hold_profile });
  const now = ctx.clock.now();
  const moved = tx(ctx.db, () => {
    const ok = setHold(ctx, hold.id, ["invoice_open", "held", "unknown"], {
      state: "held",
      received_at: hold.received_at ?? now,
      tlc_expiry: tlcExpiry ?? hold.expected_tlc_expiry,
      tlc_expiry_observed: tlcExpiry === null ? 0 : 1,
      fail_back_at: check.timeline.failBackAt,
      guard_at: check.timeline.guardAt,
      alarm_at: check.timeline.alarmAt,
    });
    // Only when this hold really became held: a concurrent cancel must win over a stale read.
    if (!ok) return false;
    // A two-part bond is held once both parts are: until then the RSVP stays locking.
    if (siblingHolds(ctx, hold).every((h) => h.state === "held")) {
      setRsvpState(ctx, rsvp.id, ["locking", "reserved"], "held", { seat_lease_expires_at: null });
      markQuorumIfMet(ctx, event.id, actor);
    }
    touch(ctx, rsvp.id, event.id);
    audit(ctx, actor, "hold", hold.id, "received", { tlc_expiry: tlcExpiry, observed: tlcExpiry !== null, guard_at: check.timeline.guardAt });
    return true;
  });
  if (moved && !check.ok) {
    audit(ctx, actor, "hold", hold.id, "post_received_guard_failed", { tlc_expiry: effective });
    await requestCancel(ctx, hold.id, "relock", actor);
  }
  return done(ctx, hold, "Received");
}

// ---------- cancel ----------

/**
 * Moves a hold to cancel_requested (if it is still live) and asks the receiving node to cancel.
 * Safe to call repeatedly; the worker retries holds left in cancel_requested.
 */
export async function requestCancel(
  ctx: Ctx,
  holdId: string,
  reason: CancelReason,
  actor: Actor,
  priority: Priority = "normal",
): Promise<HoldRow> {
  const moved = tx(ctx.db, () => {
    const ok = setHold(ctx, holdId, ["invoice_pending", "invoice_open", "held", "unknown"], {
      state: "cancel_requested",
      cancel_reason: reason,
      resolve_requested_at: ctx.clock.now(),
    });
    if (ok) {
      const hc = loadHoldContext(ctx, holdId);
      touch(ctx, hc.rsvp.id, hc.event.id);
      audit(ctx, actor, "hold", holdId, "cancel_requested", { reason });
    }
    return ok;
  });
  const hc = loadHoldContext(ctx, holdId);
  if (!moved && hc.hold.state !== "cancel_requested") return hc.hold;
  await sendCancel(ctx, hc, priority, actor);
  return getHold(ctx, holdId)!;
}

/**
 * Releases the other part of a two-part bond when one part ends without the rule saying so (a
 * failed or abandoned payment, the guard, an event cancel or move): a share or a rest is never
 * left standing alone. Parts already on their way (cancel or settle requested) are left alone.
 */
async function releaseSiblings(ctx: Ctx, hold: Pick<HoldRow, "id" | "rsvp_id" | "attempt" | "part">, reason: CancelReason, actor: Actor): Promise<void> {
  if (hold.part === "whole") return;
  for (const s of siblingHolds(ctx, hold)) {
    if (["invoice_pending", "invoice_open", "held", "unknown"].includes(s.state)) await requestCancel(ctx, s.id, reason, actor);
  }
}

/**
 * Repairs two-part bonds left half-locked (one part failed or cancelled, the other still open or
 * held, for example after a crash between the two): the remaining part is released with the
 * same reason as its sibling. A late arrival's released rest is not a broken pair. Returns how
 * many holds were sent a cancel. Run by the worker after reconciliation and on the seats timer.
 */
export async function repairSplitAttempts(ctx: Ctx, actor: Actor = "worker"): Promise<number> {
  const broken = ctx.db
    .prepare(
      `SELECT h.id, d.state AS dead_state, d.cancel_reason AS dead_reason FROM holds h
       JOIN holds d ON d.rsvp_id = h.rsvp_id AND d.attempt = h.attempt AND d.id != h.id
       WHERE h.part != 'whole' AND h.state IN ('invoice_open', 'held', 'unknown')
         AND (d.state = 'failed' OR (d.state = 'cancelled' AND COALESCE(d.cancel_reason, '') != 'late_rest'))`,
    )
    .all() as { id: string; dead_state: string; dead_reason: CancelReason | null }[];
  let n = 0;
  for (const b of broken) {
    const reason: CancelReason = b.dead_state === "cancelled" && b.dead_reason ? b.dead_reason : "stuck_payment";
    await requestCancel(ctx, b.id, reason, actor);
    n++;
  }
  // The guest paid the share and left before paying the rest: after SPLIT_ABANDON_MS both parts
  // are released (nothing moves) and the seat goes back to `reserved`, so the share is never kept
  // locked until the guard.
  const abandoned = ctx.db
    .prepare(
      `SELECT r.id AS rest_id, s.id AS share_id FROM holds r JOIN holds s ON s.rsvp_id = r.rsvp_id AND s.attempt = r.attempt AND s.part = 'share'
       WHERE r.part = 'rest' AND r.state IN ('invoice_open', 'invoice_pending') AND r.payment_sent_at IS NULL AND r.created_at <= ?
         AND s.state IN ('held', 'invoice_open', 'unknown')`,
    )
    .all(ctx.clock.now() - SPLIT_ABANDON_MS) as { rest_id: string; share_id: string }[];
  for (const a of abandoned) {
    await requestCancel(ctx, a.rest_id, "stuck_payment", actor);
    await requestCancel(ctx, a.share_id, "stuck_payment", actor);
    n++;
  }
  return n;
}

/** A two-part lock whose rest is still unpaid this long after it was issued is abandoned. */
export const SPLIT_ABANDON_MS = 10 * 60_000;

/**
 * Moves a live hold to cancel_requested inside the caller's transaction (the caller writes the
 * RSVP state and log entry with it); send it with flushCheckinCancels after the commit.
 */
export function requestCancelInTx(ctx: Pick<Ctx, "db" | "clock">, holdId: string, reason: CancelReason): boolean {
  return setHold(ctx, holdId, ["invoice_pending", "invoice_open", "held", "unknown"], {
    state: "cancel_requested",
    cancel_reason: reason,
    resolve_requested_at: ctx.clock.now(),
  });
}

async function sendCancel(ctx: Ctx, hc: HoldContext, priority: Priority, actor: Actor): Promise<void> {
  const node = receiverNode(ctx, hc.host, hc.hold.receiver);
  setHold(ctx, hc.hold.id, ["cancel_requested"], { resolve_attempts: hc.hold.resolve_attempts + 1 });
  try {
    const status = await node.cancelInvoice(hc.hold.payment_hash, priority, priority === "high" ? 4_000 : undefined);
    if (status === "Cancelled" || status === null) {
      await onCancelled(ctx, loadHoldContext(ctx, hc.hold.id), hc.hold.cancel_reason ?? "guard", actor);
    }
  } catch (err) {
    const msg = errMsg(err);
    // fnn v0.10.1 (invoice/store.rs CancelInvoiceError): "invoice not found",
    // "invoice can not be canceled, current status: Cancelled" / "...: Paid",
    // "invoice can not be canceled because payment preimage already exists".
    if (/current status: Cancelled|invoice not found/i.test(msg)) {
      await onCancelled(ctx, loadHoldContext(ctx, hc.hold.id), hc.hold.cancel_reason ?? "guard", actor);
      return;
    }
    if (/current status: Paid|preimage already exists/i.test(msg)) {
      await onSettled(ctx, loadHoldContext(ctx, hc.hold.id), actor, false);
      return;
    }
    setHold(ctx, hc.hold.id, ["cancel_requested"], { last_error: msg });
    audit(ctx, actor, "hold", hc.hold.id, "cancel_rpc_failed", { error: msg });
    if (err instanceof FiberRpcError && err.unreachable) {
      raiseAlarm(ctx, "node", hc.hold.receiver === "host" ? hc.host.id : "hub", "warn", "Receiving node unreachable; cancel queued");
    }
  }
}

function cancelOutcome(reason: CancelReason): { rsvpTo: RsvpState | null; from: RsvpState[]; log: { method: LogMethod; outcome: "released" | "returned" } | null } {
  switch (reason) {
    case "check_in":
      return { rsvpTo: null, from: [], log: null }; // check-in already wrote rsvp state and the log entry
    case "free_release":
      return { rsvpTo: null, from: [], log: null }; // release wrote both
    case "host_waived":
      return { rsvpTo: "released", from: ["released", "held"], log: { method: "late_release_waived", outcome: "released" } };
    case "event_cancelled":
      return { rsvpTo: "cancelled", from: ["held", "locking", "reserved", "released", "cancelled", "requested"], log: { method: "event_cancelled", outcome: "returned" } };
    case "event_moved":
      return { rsvpTo: "reserved", from: ["held", "locking"], log: null };
    case "relock":
    case "stuck_payment":
      return { rsvpTo: "reserved", from: ["held", "locking"], log: null };
    case "judge_sandbox":
      return { rsvpTo: "returned", from: ["held", "locking", "released"], log: { method: "judge_sandbox", outcome: "returned" } };
    case "no_checkins":
      return { rsvpTo: "returned", from: ["held", "released", "requested"], log: { method: "no_checkins", outcome: "returned" } };
    case "quorum_not_met":
      return { rsvpTo: "cancelled", from: ["held", "locking", "reserved", "released", "cancelled", "requested"], log: { method: "quorum_not_met", outcome: "returned" } };
    case "declined":
    case "request_expired":
      return { rsvpTo: null, from: [], log: null }; // the decision wrote the RSVP state and the log entry
    case "late_rest":
      // Partial forfeit: the guest came late; the rest of the bond is released, the state stays.
      return { rsvpTo: null, from: [], log: { method: "late_arrival", outcome: "released" } };
    case "guard":
    default:
      return { rsvpTo: "returned", from: ["held", "locking", "released", "requested"], log: { method: "guard", outcome: "returned" } };
  }
}

async function onCancelled(ctx: Ctx, hc: HoldContext, reason: CancelReason, actor: Actor): Promise<ObserveResult> {
  const { hold, rsvp, event } = hc;
  // A hold that never reached the receiver held nothing: its RSVP goes back to "reserved" (the
  // guest can lock again) rather than "returned".
  const outcome = !hold.received_at && ["guard", "event_moved", "relock", "stuck_payment"].includes(reason)
    ? { rsvpTo: "reserved" as RsvpState, from: ["locking"] as RsvpState[], log: null }
    : cancelOutcome(reason);
  const cancelled = tx(ctx.db, () => {
    const ok = setHold(ctx, hold.id, ["cancel_requested", "held", "unknown", "invoice_open", "settle_requested"], {
      state: "cancelled",
      cancel_reason: reason,
      resolved_at: ctx.clock.now(),
      invoice_status: "Cancelled",
      last_error: null,
    });
    if (!ok) return false;
    const moved = outcome.rsvpTo !== null && setRsvpState(ctx, rsvp.id, outcome.from, outcome.rsvpTo);
    const nowState = (ctx.db.prepare("SELECT state FROM rsvps WHERE id = ?").get(rsvp.id) as Pick<RsvpRow, "state">).state;
    // A guest admitted after the doors closed keeps that state (they came), but a kept hold
    // that is released after all (event cancelled, guard) is still logged.
    const lateAdmit = !moved && outcome.rsvpTo !== null && nowState === "admitted_late";
    // The second part of a two-part bond finds the RSVP already moved by the first: log it too.
    const secondPart = !moved && hold.part !== "whole" && outcome.rsvpTo !== null && nowState === outcome.rsvpTo;
    const always = outcome.rsvpTo === null && reason === "late_rest";
    if ((moved || lateAdmit || secondPart || always) && outcome.log && hold.received_at) {
      appendReceipt(ctx, {
        eventId: event.id,
        rsvpId: rsvp.id,
        ticketId: rsvp.ticket_id,
        paymentHash: hold.payment_hash,
        method: outcome.log.method,
        outcome: outcome.log.outcome,
      });
    }
    touch(ctx, rsvp.id, event.id);
    clearAlarm(ctx, "hold", hold.id, "Hold is close to its deadline");
    audit(ctx, actor, "hold", hold.id, "cancelled", { reason });
    return true;
  });
  // A share or a rest never stands alone (a late arrival's rest is released on purpose).
  if (cancelled && reason !== "late_rest") await releaseSiblings(ctx, hold, reason, actor);
  return done(ctx, hold, "Cancelled");
}

// ---------- settle ----------

export type SettleRefusal = "has_checkin" | "not_held" | "rsvp_not_settleable";

/** Settles a no-show's hold. Never settles a hash whose RSVP has a check-in. */
export async function requestSettle(ctx: Ctx, holdId: string, actor: Actor): Promise<{ ok: boolean; reason?: SettleRefusal; hold: HoldRow }> {
  // A no-show keeps the whole bond: both parts of a two-part bond move to settle_requested in
  // this one transaction (so a crash between the two settles finishes both on restart).
  const result = tx(ctx.db, (): SettleRefusal | string[] => {
    const hc = loadHoldContext(ctx, holdId);
    const checkin = ctx.db.prepare("SELECT 1 FROM checkins WHERE rsvp_id = ?").get(hc.rsvp.id);
    if (checkin) return "has_checkin";
    const settleable = hc.rsvp.state === "held" || (hc.rsvp.state === "released" && hc.rsvp.late_release === 1);
    if (!settleable) return "rsvp_not_settleable";
    const group = [hc.hold, ...siblingHolds(ctx, hc.hold)];
    if (group.some((h) => h.state !== "held")) return "not_held";
    const moved: string[] = [];
    for (const h of group) {
      const res = ctx.db
        .prepare(
          `UPDATE holds SET state = 'settle_requested', resolve_requested_at = ?, updated_at = ?
           WHERE id = ? AND state = 'held' AND NOT EXISTS (SELECT 1 FROM checkins c WHERE c.rsvp_id = holds.rsvp_id)`,
        )
        .run(ctx.clock.now(), ctx.clock.now(), h.id);
      if (res.changes !== 1) throw new Error(`hold ${h.id} moved while settling`);
      audit(ctx, actor, "hold", h.id, "settle_requested", {});
      moved.push(h.id);
    }
    touch(ctx, hc.rsvp.id, hc.event.id);
    return moved;
  });
  if (typeof result === "string") return { ok: false, reason: result, hold: getHold(ctx, holdId)! };
  for (const id of result) await sendSettle(ctx, loadHoldContext(ctx, id), actor);
  return { ok: true, hold: getHold(ctx, holdId)! };
}

/**
 * Settles the hold of a guest admitted after the doors closed, per the host's rule. A separate
 * guarded transition from the no-show settle: it takes only a `held` hold whose RSVP is
 * admitted_late with a late_admits row, and, like every settle, never a hash with a check-in.
 * With a partial forfeit only the share is ever settled here (the guard is in the UPDATE); the
 * rest was released at the door.
 */
export async function requestLateSettle(ctx: Ctx, holdId: string, actor: Actor): Promise<{ ok: boolean; reason?: SettleRefusal; hold: HoldRow }> {
  const result = tx(ctx.db, (): SettleRefusal | null => {
    const hc = loadHoldContext(ctx, holdId);
    if (ctx.db.prepare("SELECT 1 FROM checkins WHERE rsvp_id = ?").get(hc.rsvp.id)) return "has_checkin";
    if (hc.rsvp.state !== "admitted_late") return "rsvp_not_settleable";
    const now = ctx.clock.now();
    const res = ctx.db
      .prepare(
        `UPDATE holds SET state = 'settle_requested', resolve_requested_at = ?, updated_at = ?
         WHERE id = ? AND state = 'held' AND part != 'rest'
           AND NOT EXISTS (SELECT 1 FROM checkins c WHERE c.rsvp_id = holds.rsvp_id)
           AND EXISTS (SELECT 1 FROM late_admits l WHERE l.rsvp_id = holds.rsvp_id)
           AND EXISTS (SELECT 1 FROM rsvps r WHERE r.id = holds.rsvp_id AND r.state = 'admitted_late')`,
      )
      .run(now, now, holdId);
    if (res.changes !== 1) return "not_held";
    touch(ctx, hc.rsvp.id, hc.event.id);
    audit(ctx, actor, "hold", holdId, "late_settle_requested", {});
    return null;
  });
  if (result) return { ok: false, reason: result, hold: getHold(ctx, holdId)! };
  await sendSettle(ctx, loadHoldContext(ctx, holdId), actor);
  return { ok: true, hold: getHold(ctx, holdId)! };
}

async function sendSettle(ctx: Ctx, hc: HoldContext, actor: Actor): Promise<void> {
  const node = receiverNode(ctx, hc.host, hc.hold.receiver);
  setHold(ctx, hc.hold.id, ["settle_requested"], { resolve_attempts: hc.hold.resolve_attempts + 1 });
  try {
    const preimage = ctx.box.open(hc.hold.preimage_enc, `preimage:${hc.hold.payment_hash}`);
    await node.settleInvoice(hc.hold.payment_hash, preimage);
    // Once settle_invoice succeeds the receiver holds the preimage and the outcome is final.
    // The invoice can stay `Received` until an offline payer reconnects (seen on testnet when
    // the hub receives); with a host node behind the hub it turns `Paid` at once because the
    // hub fronts the amount and collects from the guest later.
    await onSettled(ctx, loadHoldContext(ctx, hc.hold.id), actor, true);
  } catch (err) {
    const msg = errMsg(err);
    // fnn v0.10.1 (SettleInvoiceError): a repeat after a crash may find the invoice paid.
    if (/already paid/i.test(msg)) {
      await onSettled(ctx, loadHoldContext(ctx, hc.hold.id), actor, true);
      return;
    }
    if (/already cancelled|already expired/i.test(msg)) {
      raiseAlarm(ctx, "hold", hc.hold.id, "warn", "Settle was requested but the hold had already failed back");
      await onCancelled(ctx, loadHoldContext(ctx, hc.hold.id), "guard", actor);
      return;
    }
    setHold(ctx, hc.hold.id, ["settle_requested"], { last_error: msg });
    audit(ctx, actor, "hold", hc.hold.id, "settle_rpc_failed", { error: msg });
  }
}

/**
 * Records a settled hold. `authorized` is true only when Vowd itself requested the settle; a
 * receiving node that reports Paid otherwise is recorded as settled with a critical alarm, and
 * nothing is written against the guest (no "kept" state, no log entry).
 */
async function onSettled(ctx: Ctx, hc: HoldContext, actor: Actor, authorized: boolean): Promise<ObserveResult> {
  const { hold, rsvp, event } = hc;
  if (!authorized) {
    tx(ctx.db, () => {
      const ok = setHold(ctx, hold.id, ["held", "unknown", "invoice_open", "cancel_requested", "invoice_pending"], {
        state: "settled",
        resolved_at: ctx.clock.now(),
        invoice_status: "Paid",
        last_error: "the receiving node reports this hold as paid without a settle from Vowd",
      });
      if (!ok) return;
      raiseAlarm(ctx, "hold", hold.id, "critical", "The receiving node reports a hold as paid that Vowd never settled");
      touch(ctx, rsvp.id, event.id);
      audit(ctx, actor, "hold", hold.id, "paid_without_settle", {});
    });
    return done(ctx, hold, "Paid");
  }
  tx(ctx.db, () => {
    const ok = setHold(ctx, hold.id, ["settle_requested", "held", "unknown", "invoice_open", "cancel_requested"], {
      state: "settled",
      resolved_at: ctx.clock.now(),
      invoice_status: "Paid",
      last_error: null,
    });
    if (!ok) return;
    const nowState = () => (ctx.db.prepare("SELECT state FROM rsvps WHERE id = ?").get(rsvp.id) as Pick<RsvpRow, "state">).state;
    if (setRsvpState(ctx, rsvp.id, ["held", "released", "locking"], "kept")) {
      appendReceipt(ctx, { eventId: event.id, rsvpId: rsvp.id, ticketId: rsvp.ticket_id, paymentHash: hold.payment_hash, method: "no_show", outcome: "kept" });
    } else if (hold.part !== "whole" && nowState() === "kept") {
      // The second part of a no-show's two-part bond: one log entry per hold kept.
      appendReceipt(ctx, { eventId: event.id, rsvpId: rsvp.id, ticketId: rsvp.ticket_id, paymentHash: hold.payment_hash, method: "no_show", outcome: "kept" });
    } else if (nowState() === "admitted_late") {
      // The guest came, after the doors closed: they stay admitted late, and the log says why the hold was kept.
      appendReceipt(ctx, { eventId: event.id, rsvpId: rsvp.id, ticketId: rsvp.ticket_id, paymentHash: hold.payment_hash, method: "late_arrival", outcome: "kept" });
    }
    touch(ctx, rsvp.id, event.id);
    clearAlarm(ctx, "hold", hold.id, "Hold is close to its deadline");
    audit(ctx, actor, "hold", hold.id, "settled", {});
  });
  return done(ctx, hold, "Paid");
}

// ---------- check-in and release (called by routes; decisions are atomic here) ----------

export interface CheckinInput {
  rsvpId: string;
  method: "door_scan" | "name" | "online_code" | "self_code";
  guestSignature?: string | null;
  signedMessage?: string | null;
  payload?: string;
  doorTokenId?: string | null;
}

export type CheckinResult =
  | { ok: true; duplicate: false; late: false; checkinAt: number; holdIds: string[] }
  /**
   * Recorded after the doors closed: admitted, the hold is kept. With a partial forfeit holdIds
   * names the rest part, released now (send it with flushCheckinCancels); otherwise it is empty.
   */
  | { ok: true; duplicate: false; late: true; checkinAt: number; holdIds: string[]; holdKept: boolean }
  | { ok: true; duplicate: true; late: boolean; checkinAt: number; method: string; doorTokenId: string | null }
  | { ok: false; reason: "not_found" | "already_kept" | "not_admissible" };

/**
 * Records a check-in and moves every live hold to cancel_requested in the same transaction. If
 * the event's doors have closed (server time now, strictly after doors_close_at) the guest is
 * admitted late instead: a late_admits row, RSVP admitted_late, holds left as they are.
 */
export function recordCheckin(ctx: Ctx, input: CheckinInput, actor: Actor): CheckinResult {
  return tx(ctx.db, (): CheckinResult => {
    const rsvp = ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(input.rsvpId) as RsvpRow | undefined;
    if (!rsvp) return { ok: false, reason: "not_found" };
    const prior = ctx.db.prepare("SELECT * FROM checkins WHERE rsvp_id = ?").get(rsvp.id) as
      | { at: number; method: string; door_token_id: string | null }
      | undefined;
    if (prior) return { ok: true, duplicate: true, late: false, checkinAt: prior.at, method: prior.method, doorTokenId: prior.door_token_id };
    const priorLate = ctx.db.prepare("SELECT * FROM late_admits WHERE rsvp_id = ?").get(rsvp.id) as
      | { at: number; method: string; door_token_id: string | null }
      | undefined;
    if (priorLate) return { ok: true, duplicate: true, late: true, checkinAt: priorLate.at, method: priorLate.method, doorTokenId: priorLate.door_token_id };
    if (rsvp.state === "kept") return { ok: false, reason: "already_kept" };
    // A free release gave the seat away; only a late release (hold still on) stays admissible.
    // A waived seat is admissible like a held one (nothing to release); a pending request is not.
    const admissible = ["held", "locking", "reserved", "waived"].includes(rsvp.state) || (rsvp.state === "released" && rsvp.late_release === 1);
    if (!admissible) return { ok: false, reason: "not_admissible" };
    // Once a settle has started the preimage is on its way to the node: the settle wins.
    const settling = ctx.db
      .prepare("SELECT 1 FROM holds WHERE rsvp_id = ? AND state IN ('settle_requested', 'settled')")
      .get(rsvp.id);
    if (settling) return { ok: false, reason: "already_kept" };
    // One clock read decides on time or late, inside the transaction that records it.
    const now = ctx.clock.now();
    const doors = ctx.db.prepare("SELECT doors_close_at FROM events WHERE id = ?").get(rsvp.event_id) as Pick<EventRow, "doors_close_at">;
    if (doors.doors_close_at !== null && now > doors.doors_close_at) {
      ctx.db
        .prepare(
          `INSERT INTO late_admits (id, rsvp_id, method, at, guest_signature, payload, door_token_id)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(randomId(), rsvp.id, input.method, now, input.guestSignature ?? null, input.payload ?? "", input.doorTokenId ?? null);
      setRsvpState(ctx, rsvp.id, ["held", "locking", "reserved", "released", "waived"], "admitted_late");
      const live = liveHoldsForRsvp(ctx, rsvp.id);
      // Partial forfeit: only the share is kept. The rest is released at the door, right now.
      const restIds = live.filter((h) => h.part === "rest" && requestCancelInTx(ctx, h.id, "late_rest")).map((h) => h.id);
      appendReceipt(ctx, {
        eventId: rsvp.event_id,
        rsvpId: rsvp.id,
        ticketId: rsvp.ticket_id,
        paymentHash: latestHold(ctx, rsvp.id)?.payment_hash ?? null,
        method: input.method,
        outcome: "admitted_late",
        guestPubkey: rsvp.ticket_pubkey,
        guestSignature: input.guestSignature ?? null,
        signedMessage: input.signedMessage ?? null,
      });
      touch(ctx, rsvp.id, rsvp.event_id);
      audit(ctx, actor, "rsvp", rsvp.id, "admitted_late", { method: input.method, doors_close_at: doors.doors_close_at, holds: live.map((h) => h.id), rest_released: restIds });
      return { ok: true, duplicate: false, late: true, checkinAt: now, holdIds: restIds, holdKept: live.length > 0 };
    }
    ctx.db
      .prepare(
        `INSERT INTO checkins (id, rsvp_id, method, at, guest_signature, payload, door_token_id)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(randomId(), rsvp.id, input.method, now, input.guestSignature ?? null, input.payload ?? "", input.doorTokenId ?? null);
    setRsvpState(ctx, rsvp.id, ["held", "locking", "reserved", "released", "waived"], "checked_in");
    const holds = liveHoldsForRsvp(ctx, rsvp.id).filter((h) => h.state !== "settle_requested");
    for (const h of holds) {
      setHold(ctx, h.id, ["invoice_pending", "invoice_open", "held", "unknown"], {
        state: "cancel_requested",
        cancel_reason: "check_in",
        resolve_requested_at: now,
      });
    }
    const hold = latestHold(ctx, rsvp.id);
    appendReceipt(ctx, {
      eventId: rsvp.event_id,
      rsvpId: rsvp.id,
      ticketId: rsvp.ticket_id,
      paymentHash: hold?.payment_hash ?? null,
      method: input.method,
      outcome: "released",
      guestPubkey: rsvp.ticket_pubkey,
      guestSignature: input.guestSignature ?? null,
      signedMessage: input.signedMessage ?? null,
    });
    touch(ctx, rsvp.id, rsvp.event_id);
    audit(ctx, actor, "rsvp", rsvp.id, "checked_in", { method: input.method, holds: holds.map((h) => h.id) });
    return { ok: true, duplicate: false, late: false, checkinAt: now, holdIds: holds.map((h) => h.id) };
  });
}

/** Sends the cancels a check-in queued; door actions go to the front of the RPC queue. */
export async function flushCheckinCancels(ctx: Ctx, holdIds: string[], actor: Actor): Promise<HoldRow[]> {
  const out: HoldRow[] = [];
  for (const id of holdIds) {
    const hc = loadHoldContext(ctx, id);
    if (hc.hold.state === "cancel_requested") await sendCancel(ctx, hc, "high", actor);
    out.push(getHold(ctx, id)!);
  }
  return out;
}

/** A guest approved this close to (or after) the cutoff still gets this long to release for free. */
export const APPROVED_RELEASE_WINDOW_MS = 60 * 60_000;

/**
 * Until when releasing is free: the event's cutoff, or for a guest approved late an hour after
 * the approval (never past the start), so nobody is approved straight into a no-show penalty.
 */
export function releaseFreeUntil(event: Pick<EventRow, "release_cutoff_at" | "starts_at">, rsvp: Pick<RsvpRow, "approved_at">): number {
  if (rsvp.approved_at === null) return event.release_cutoff_at;
  return Math.max(event.release_cutoff_at, Math.min(rsvp.approved_at + APPROVED_RELEASE_WINDOW_MS, event.starts_at));
}

export type ReleaseResult =
  | { ok: true; late: boolean; holdIds: string[] }
  | { ok: false; reason: "not_found" | "not_releasable" };

/**
 * Guest releases their seat. Before the cutoff the hold is cancelled (nothing moves); after the
 * cutoff the seat still goes to the waitlist but the hold stays and is settled at end plus grace
 * unless the host waives it.
 */
export function recordRelease(ctx: Ctx, rsvpId: string, actor: Actor): ReleaseResult {
  return tx(ctx.db, (): ReleaseResult => {
    const rsvp = ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(rsvpId) as RsvpRow | undefined;
    if (!rsvp) return { ok: false, reason: "not_found" };
    const event = ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(rsvp.event_id) as EventRow;
    // A pending request can always be withdrawn for free: the seat was never the guest's.
    if (!["held", "locking", "reserved", "offered", "requested", "waived"].includes(rsvp.state)) return { ok: false, reason: "not_releasable" };
    const now = ctx.clock.now();
    // A waived seat released late keeps nothing, but the settle job logs it against the record.
    const late = (rsvp.state === "held" || rsvp.state === "waived") && now > releaseFreeUntil(event, rsvp);
    setRsvpState(ctx, rsvp.id, ["held", "locking", "reserved", "offered", "requested", "waived"], "released", {
      released_at: now,
      late_release: late ? 1 : 0,
      seat_lease_expires_at: null,
      offer_expires_at: null,
    });
    const holdIds: string[] = [];
    if (!late) {
      for (const h of liveHoldsForRsvp(ctx, rsvp.id)) {
        if (setHold(ctx, h.id, ["invoice_pending", "invoice_open", "held", "unknown"], { state: "cancel_requested", cancel_reason: "free_release", resolve_requested_at: now })) {
          holdIds.push(h.id);
        }
      }
      const hold = latestHold(ctx, rsvp.id);
      if (hold?.received_at) {
        appendReceipt(ctx, { eventId: event.id, rsvpId: rsvp.id, ticketId: rsvp.ticket_id, paymentHash: hold.payment_hash, method: "free_release", outcome: "released" });
      }
    }
    touch(ctx, rsvp.id, event.id);
    audit(ctx, actor, "rsvp", rsvp.id, late ? "released_late" : "released", { holds: holdIds });
    return { ok: true, late, holdIds };
  });
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500);
}
