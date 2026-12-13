// The guest's RSVP over HTTP: reserve a seat or join the waitlist, lock the refundable hold,
// release, dispute and release latency. Hold transitions themselves live in holds.ts; every
// mutation answers with the same TicketDto the ticket page renders.
import { createPublicKey, randomBytes } from "node:crypto";
import { z } from "zod";
import type { CreateRsvpResponse, LockPlanDto, LockResponse, TicketDto } from "@/lib/shared/api";
import { encodeTicketQr, ticketTokenMessage } from "@/lib/shared/signing";
import { lockWindowOpensAt } from "@/lib/shared/timing";
import { HOUR_MS, MINUTE_MS } from "@/lib/shared/units";
import { bondFootnote, networkInfo } from "@/lib/shared/network";
import { audit, raiseAlarm, type Actor } from "../audit";
import type { Ctx } from "../context";
import { randomId, sha256Hex, ticketId as newTicketId, verifyGuestSignature } from "../crypto";
import { tx } from "../db";
import type { EventRow, GuestRow, HoldRow } from "../db/rows";
import { clientIp, HttpError, rateLimit, readJson, readOptionalJson, requireRsvp } from "../http";
import { requestsClosed } from "./holds";
import {
  flushCheckinCancels,
  liveHoldsForRsvp,
  markPaymentSent,
  observeHold,
  recordRelease,
  startLock,
  touch,
  type SendPlan,
  type StartLockResult,
} from "./holds";
import { SETUP_BUSY_MESSAGE, getGuestNodeRow, hasReadyWallet } from "./guest-nodes";
import { loadPublicEvent } from "./events-public";
import { publicFirstName } from "./guest-names";
import { noShowSentence } from "./destinations";
import { queueEmail } from "./mail";
import { buildTicket, getEventById, getRsvp, systemFlag, waitlistRank } from "./tickets";
import { SEAT_LEASE_MS, nextWaitlistPosition, promoteWaitlist, publicBase, seatsTaken } from "./waitlist";
import { assertInvite, assertLiveHoldRoom, assertNotPaused, liveHoldRoomFull } from "./network-limits";
import { eventAsset } from "./stablecoin";
import { bondPhrase } from "@/lib/shared/assets";

const actorFor = (rsvpId: string): Actor => `guest:${rsvpId}`;

function utcLabel(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** WebCrypto ECDSA P-256 public key exported as SPKI. */
export function isP256Spki(b64u: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(b64u, "base64url"), format: "der", type: "spki" });
    return key.asymmetricKeyType === "ec" && key.asymmetricKeyDetails?.namedCurve === "prime256v1";
  } catch {
    return false;
  }
}

// ---------- create ----------

const createSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\p{Cc}]+$/u, "must not contain control characters"),
  email: z.string().trim().toLowerCase().max(254).pipe(z.email()),
  commitment: z.literal(true),
  ticketPubkey: z.string().regex(/^[A-Za-z0-9_-]{40,200}$/, "must be base64url"),
  deviceId: z.string().regex(/^[A-Za-z0-9_-]{8,128}$/),
  /** The code from the host's invite link, on invite-only events. */
  invite: z.string().max(64).optional(),
  showFirstName: z.boolean().optional(),
});

function confirmationEmail(
  ctx: Ctx,
  event: EventRow,
  a: { to: string; name: string; rsvpId: string; secret: string; state: "reserved" | "waitlisted" | "requested"; rank: number | null },
): void {
  const base = publicBase(ctx);
  const link = `${base}/t/${a.rsvpId}#s=${a.secret}`;
  const when = utcLabel(event.starts_at);
  const calendar = `${base}/api/events/${event.slug}/ics`;
  const bond = bondPhrase(event.bond_shannons, eventAsset(event).id, networkInfo(ctx.config.FIBER_MODE).assetWords);
  // Reserved before holds open (72 hours ahead): the guest comes back then, and the T-72h reminder says so.
  const opensAt = lockWindowOpensAt(event.starts_at);
  const early = ctx.clock.now() < opensAt;
  if (a.state === "requested") {
    queueEmail(ctx, {
      to: a.to,
      kind: "rsvp_requested",
      subject: `Your request for ${event.title}`,
      text: [
        `Hi ${a.name},`,
        "",
        `Your request to join ${event.title} on ${when} is in. The host approves each guest.`,
        "",
        `Your ticket: ${link}`,
        "",
        `${early ? `Holds open ${utcLabel(opensAt)}, 72 hours before the start. Open the ticket in this browser then` : "Open the ticket in this browser"} to hold ${bond} with your request. The host decides by ${utcLabel(event.approval_decide_at ?? event.starts_at)}. If they decline, or do not answer by then, the hold is released and nothing moves. You can withdraw the request for free until they answer.`,
        "",
        "Keep this link private: it manages your ticket.",
        bondFootnote(ctx.config.FIBER_MODE),
      ].join("\n"),
    });
    return;
  }
  const reserved = a.state === "reserved";
  const holdLine =
    early
      ? `Holds open ${utcLabel(opensAt)}, 72 hours before the start. Open the ticket in this browser then to hold ${bond} for your seat; we email you a reminder. Show up and the hold is released.`
      : `Open the ticket in this browser to hold ${bond} for your seat. Show up and the hold is released.`;
  queueEmail(ctx, {
    to: a.to,
    kind: reserved ? "rsvp_reserved" : "rsvp_waitlisted",
    subject: reserved ? `Your seat at ${event.title}` : `You are on the waitlist for ${event.title}`,
    text: [
      `Hi ${a.name},`,
      "",
      reserved
        ? `You have a seat at ${event.title} on ${when}.`
        : `${event.title} (${when}) is full, so you are number ${a.rank ?? "?"} on the waitlist. If a seat opens up we email you and keep it for you for 2 hours.`,
      "",
      `Your ticket: ${link}`,
      "",
      reserved
        ? `${holdLine} ${noShowSentence(ctx, event)} Can't come? Release your seat from the ticket before ${utcLabel(event.release_cutoff_at)}.`
        : "Nothing is held while you wait.",
      "",
      `Add to calendar: ${calendar}`,
      "",
      "Keep this link private: it manages your ticket.",
      bondFootnote(ctx.config.FIBER_MODE),
    ].join("\n"),
  });
}

/** POST /api/events/[slug]/rsvps */
export async function createRsvp(ctx: Ctx, req: Request, slug: string): Promise<CreateRsvpResponse> {
  const { event } = loadPublicEvent(ctx, slug);
  // Generous per address: a venue's Wi-Fi, or every local test run, shares one.
  rateLimit(ctx, `rsvp:ip:${clientIp(req, ctx.config)}`, 60, 10 * MINUTE_MS);
  const body = await readJson(req, createSchema);
  assertNotPaused(ctx);
  assertInvite(event, body.invite);
  rateLimit(ctx, `rsvp:email:${sha256Hex(body.email).slice(0, 32)}`, 10, HOUR_MS);
  if (!isP256Spki(body.ticketPubkey)) {
    throw new HttpError(400, "invalid", "ticketPubkey: must be an ECDSA P-256 public key (SPKI, base64url)");
  }
  const secret = randomBytes(32).toString("base64url");
  const rsvpId = randomId();
  const ticketId = newTicketId();

  // Capacity check and insert happen in one IMMEDIATE transaction, so two guests racing for the
  // last seat serialise: one gets it, the other joins the waitlist.
  const result = tx(ctx.db, () => {
    const ev = getEventById(ctx, event.id);
    const now = ctx.clock.now();
    if (ev.status !== "published" || now >= ev.ends_at) {
      throw new HttpError(409, "event_closed", "This event is no longer taking RSVPs.");
    }
    const existing = ctx.db.prepare("SELECT * FROM guests WHERE email = ?").get(body.email) as GuestRow | undefined;
    if (systemFlag(ctx, "treasury_low") && !hasReadyWallet(ctx, existing?.id ?? null, body.deviceId)) {
      throw new HttpError(503, "setup_busy", SETUP_BUSY_MESSAGE);
    }
    let guest = existing;
    if (!guest) {
      guest = { id: randomId(), email: body.email, name: body.name, created_at: now };
      ctx.db.prepare("INSERT INTO guests (id, email, name, created_at) VALUES (@id, @email, @name, @created_at)").run(guest);
    }
    if (ctx.db.prepare("SELECT 1 FROM rsvps WHERE event_id = ? AND guest_id = ?").get(ev.id, guest.id)) {
      throw new HttpError(409, "already_rsvped", "You already have a ticket for this event. Use the link in your confirmation email.");
    }
    // Approval events take requests, not seats: capacity is enforced when the host approves.
    const request = ev.approval_required === 1;
    if (request && requestsClosed(ev, now)) {
      throw new HttpError(409, "requests_closed", "The host has stopped taking requests for this event.");
    }
    // Free seats go to people already waiting before a newcomer can take one.
    if (!request) promoteWaitlist(ctx, ev.id);
    const seat = request || seatsTaken(ctx, ev.id) < ev.capacity;
    const state = request ? ("requested" as const) : seat ? ("reserved" as const) : ("waitlisted" as const);
    // The lease protects a seat while its guest sets up and holds. Before holds open there is
    // nothing to set up yet: the seat stays reserved, and the reminders job returns it to the
    // waitlist only if it is still not held a day after holds open.
    const lease = seat && !request && now >= lockWindowOpensAt(ev.starts_at) ? now + SEAT_LEASE_MS : null;
    ctx.db
      .prepare(
        `INSERT INTO rsvps (id, event_id, guest_id, ticket_id, secret_hash, ticket_pubkey, state, commitment_answered_at,
           seat_lease_expires_at, waitlist_position, device_id, public_first_name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rsvpId,
        ev.id,
        guest.id,
        ticketId,
        sha256Hex(secret),
        body.ticketPubkey,
        state,
        now,
        lease,
        seat ? null : nextWaitlistPosition(ctx, ev.id),
        body.deviceId,
        // Opt-in only: the first word of the name typed for this RSVP, normalised and capped.
        body.showFirstName === true ? publicFirstName(body.name) : null,
        now,
        now,
      );
    if (request) ctx.db.prepare("UPDATE rsvps SET needs_approval = 1 WHERE id = ?").run(rsvpId);
    touch(ctx, rsvpId, ev.id);
    audit(ctx, actorFor(rsvpId), "rsvp", rsvpId, "created", { state, device: body.deviceId });
    const rank = waitlistRank(ctx, getRsvp(ctx, rsvpId));
    confirmationEmail(ctx, ev, { to: guest.email, name: guest.name, rsvpId, secret, state, rank });
    return { state, rank, lease };
  });

  return {
    rsvpId,
    ticketId,
    rsvpSecret: secret,
    state: result.state,
    waitlistPosition: result.rank,
    seatLeaseExpiresAt: result.lease,
  };
}

// ---------- ticket ----------

/** GET /api/rsvps/[id] */
export function getTicket(ctx: Ctx, req: Request, rsvpId: string): TicketDto {
  const rsvp = requireRsvp(ctx, req, rsvpId);
  return buildTicket(ctx, rsvp.id);
}

// ---------- lock ----------

type LockRefusal = Extract<StartLockResult, { ok: false }>["reason"];

const LOCK_REFUSALS: Record<LockRefusal, { status: number; message: string }> = {
  outside_lock_window: { status: 423, message: "Holds open 72 hours before the start" },
  event_too_long: { status: 409, message: "Holds are only available for events up to 24 hours long" },
  event_already_over: { status: 409, message: "This event is over" },
  final_delta_too_small: { status: 409, message: "This hold window is too short to be safe" },
  tlc_limit_too_large: { status: 409, message: "This event is too far away for a hold; try again closer to the start" },
  window_too_short: { status: 409, message: "There is not enough time left to hold a seat safely for this event" },
  bad_state: { status: 409, message: "This ticket cannot be held right now" },
  event_not_open: { status: 409, message: "This event is not taking holds" },
  host_cap_reached: { status: 503, message: "This host has too many live holds right now; try again shortly" },
  host_capacity: { status: 503, message: "Vowd cannot carry another hold to this host right now; try again shortly" },
  node_unavailable: { status: 503, message: "Payments paused, try again shortly" },
  host_not_ready: { status: 503, message: "The host's node is not connected yet; try again shortly" },
  requests_closed: { status: 409, message: "The host has stopped taking requests for this event" },
  network_full: { status: 503, message: "Vowd is holding as many bonds as this demo allows. Try again after the current events end." },
  no_new_attempt: { status: 503, message: "Vowd is not taking new holds right now. Holds already taken are not affected." },
};

/** A lock refused because the event or the host's node changed while it was being prepared. */
const LOCK_RETRY_MESSAGE = "The host just updated this event. Hold your seat again to lock it under the new terms.";

function planDto(plan: SendPlan): LockPlanDto {
  const hints = plan.sendPayment.hop_hints?.map((h) => ({
    pubkey: h.pubkey,
    channel_outpoint: h.channel_outpoint,
    fee_rate: h.fee_rate,
    tlc_expiry_delta: h.tlc_expiry_delta,
  }));
  return {
    holdId: plan.holdId,
    paymentHash: plan.paymentHash,
    invoice: plan.invoice,
    amountShannons: plan.amountShannons,
    receiver: plan.receiver,
    sendPayment: {
      invoice: plan.sendPayment.invoice,
      tlc_expiry_limit: plan.sendPayment.tlc_expiry_limit,
      max_fee_amount: plan.sendPayment.max_fee_amount,
      ...(hints ? { hop_hints: hints } : {}),
    },
    tlcExpiryLimitMs: plan.tlcExpiryLimitMs,
    finalExpiryDeltaMs: plan.finalExpiryDeltaMs,
    expectedTlcExpiry: plan.expectedTlcExpiry,
    expectedGuardAt: plan.expectedGuardAt,
    hubPubkey: plan.hubPubkey,
    receiverPubkey: plan.receiverPubkey,
    ...(plan.asset !== "ckb" ? { asset: plan.asset } : {}),
    // A partial-forfeit bond is two holds: the guest pays the parts in order.
    ...(plan.part !== "whole" ? { part: plan.part, partIndex: plan.partIndex ?? 0, partCount: plan.partCount ?? 1 } : {}),
  };
}

/** POST /api/rsvps/[id]/lock: pre-flight guard, hold invoice and the exact send_payment params. */
/** Optional: the guest's node reported this earlier attempt as Failed; replace it at once. */
const lockBodySchema = z.object({ abandonPaymentHash: z.string().regex(/^0x[0-9a-f]{64}$/).optional() });

export async function lockRsvp(ctx: Ctx, req: Request, rsvpId: string): Promise<LockResponse> {
  const rsvp = requireRsvp(ctx, req, rsvpId);
  rateLimit(ctx, `lock:rsvp:${rsvp.id}`, 10, MINUTE_MS);
  rateLimit(ctx, `lock:ip:${clientIp(req, ctx.config)}`, 60, MINUTE_MS);
  if (rsvp.state === "waitlisted") {
    throw new HttpError(409, "waitlisted", "You are on the waitlist; you can hold a seat once one is offered to you.");
  }
  if (rsvp.state === "offered") throw new HttpError(409, "offer_not_claimed", "Claim the offered seat before holding it.");
  if (systemFlag(ctx, "payments_paused")) throw new HttpError(503, "payments_paused", "Payments paused, try again shortly");
  // Deployment limits only gate a new lock attempt: one already under way is never refused, but
  // startLock may not start a fresh attempt (new holds) for it while paused or full. The live-hold
  // cap itself is checked again where the holds are created, counting every part.
  const allowNewAttempt = !ctx.config.limits.paused && !liveHoldRoomFull(ctx);
  if (liveHoldsForRsvp(ctx, rsvp.id).length === 0) {
    assertNotPaused(ctx);
    assertLiveHoldRoom(ctx);
  }
  // The simulator's wallet pays from a ready-made channel, so only testnet waits for a ready wallet.
  if (ctx.config.FIBER_MODE !== "sim" && (rsvp.state === "reserved" || rsvp.state === "locking" || rsvp.state === "requested")) {
    const node = rsvp.guest_node_id ? getGuestNodeRow(ctx, rsvp.guest_node_id) : undefined;
    if (node?.state !== "ready") throw new HttpError(409, "wallet_not_ready", "Your wallet is still being set up.");
  }
  const raw = await readOptionalJson(req);
  const parsed = lockBodySchema.safeParse(raw ?? {});
  const abandonPaymentHash = parsed.success ? parsed.data.abandonPaymentHash : undefined;
  const res = await startLock(ctx, rsvp.id, actorFor(rsvp.id), { abandonPaymentHash, allowNewAttempt });
  if (!res.ok) {
    if (res.reason === "no_new_attempt") {
      // The same answers a first lock gets.
      assertNotPaused(ctx);
      assertLiveHoldRoom(ctx);
    }
    const refusal = LOCK_REFUSALS[res.reason];
    if (res.retry) throw new HttpError(409, res.reason, LOCK_RETRY_MESSAGE, { retry: true });
    const extra =
      res.reason === "outside_lock_window" ? { opensAt: lockWindowOpensAt(getEventById(ctx, rsvp.event_id).starts_at) } : {};
    throw new HttpError(refusal.status, res.reason, refusal.message, extra);
  }
  if ("awaiting" in res) return { status: "awaiting", holdId: res.holdId, paymentHash: res.paymentHash };
  return { status: "ready", plan: planDto(res.plan), reused: res.reused };
}

const hash32 = z.string().regex(/^0x[0-9a-f]{64}$/, "must be a 0x-prefixed 32-byte hash");

const lockSentSchema = z.object({
  paymentHash: hash32,
  ticketSignature: z.string().regex(/^[A-Za-z0-9_-]{80,100}$/),
});

function holdFor(ctx: Pick<Ctx, "db">, rsvpId: string, paymentHash: string): HoldRow {
  const hold = ctx.db.prepare("SELECT * FROM holds WHERE rsvp_id = ? AND payment_hash = ?").get(rsvpId, paymentHash) as HoldRow | undefined;
  if (!hold) throw new HttpError(404, "unknown_payment", "We have no hold with that payment hash for this ticket.");
  return hold;
}

/**
 * POST /api/rsvps/[id]/lock-sent: the guest's send_payment returned. The guest's ticket key signs
 * event, ticket and payment hash once; that signature becomes the QR the door scans.
 */
export async function lockSent(ctx: Ctx, req: Request, rsvpId: string): Promise<TicketDto> {
  const rsvp = requireRsvp(ctx, req, rsvpId);
  rateLimit(ctx, `lock-sent:rsvp:${rsvp.id}`, 20, MINUTE_MS);
  const body = await readJson(req, lockSentSchema);
  const hold = holdFor(ctx, rsvp.id, body.paymentHash);
  const message = ticketTokenMessage({ eventId: rsvp.event_id, ticketId: rsvp.ticket_id, paymentHash: body.paymentHash });
  if (!verifyGuestSignature(rsvp.ticket_pubkey, message, body.ticketSignature)) {
    throw new HttpError(400, "bad_signature", "The ticket signature did not verify. Open the ticket in the browser you used to RSVP.");
  }
  if (hold.state === "failed" || hold.state === "cancelled" || hold.state === "settled") {
    throw new HttpError(409, "stale_payment", "This payment attempt is no longer open. Hold your seat again.");
  }
  const actor = actorFor(rsvp.id);
  markPaymentSent(ctx, rsvp.id, body.paymentHash, actor);
  tx(ctx.db, () => {
    // The QR signs the primary hold (the whole bond, or the share of a two-part bond); the rest's
    // own signature is checked above but does not replace it.
    if (hold.part !== "rest") {
      const token = encodeTicketQr({ e: rsvp.event_id, t: rsvp.ticket_id, h: body.paymentHash, s: body.ticketSignature });
      ctx.db.prepare("UPDATE rsvps SET ticket_token = ? WHERE id = ?").run(token, rsvp.id);
    }
    touch(ctx, rsvp.id, rsvp.event_id);
  });
  // Fast path: the payment usually reached the receiver already; the poller covers the rest.
  try {
    await observeHold(ctx, hold.id, actor);
  } catch (err) {
    console.warn("[vowd] observeHold after lock-sent failed:", err instanceof Error ? err.message : String(err));
  }
  return buildTicket(ctx, rsvp.id);
}

// ---------- release ----------

/** POST /api/rsvps/[id]/release: free before the cutoff; after it the hold stays for settlement. */
export async function releaseRsvp(ctx: Ctx, req: Request, rsvpId: string): Promise<TicketDto> {
  const rsvp = requireRsvp(ctx, req, rsvpId);
  rateLimit(ctx, `release:rsvp:${rsvp.id}`, 10, MINUTE_MS);
  const actor = actorFor(rsvp.id);
  if (rsvp.state === "waitlisted") {
    tx(ctx.db, () => {
      const res = ctx.db
        .prepare("UPDATE rsvps SET state = 'cancelled', waitlist_position = NULL, updated_at = ? WHERE id = ? AND state = 'waitlisted'")
        .run(ctx.clock.now(), rsvp.id);
      if (res.changes === 1) {
        touch(ctx, rsvp.id, rsvp.event_id);
        audit(ctx, actor, "rsvp", rsvp.id, "left_waitlist", {});
      }
    });
    return buildTicket(ctx, rsvp.id);
  }
  const res = recordRelease(ctx, rsvp.id, actor);
  if (!res.ok) {
    const now = getRsvp(ctx, rsvp.id);
    // A second tap on Release is harmless.
    if (now.state === "released" || now.state === "cancelled") return buildTicket(ctx, rsvp.id);
    throw new HttpError(409, "not_releasable", "This ticket can no longer be released.");
  }
  if (res.holdIds.length > 0) await flushCheckinCancels(ctx, res.holdIds, actor);
  promoteWaitlist(ctx, rsvp.event_id);
  return buildTicket(ctx, rsvp.id);
}

// ---------- dispute and latency ----------

const disputeSchema = z.object({ reason: z.string().trim().min(1).max(1000) });

/** POST /api/rsvps/[id]/dispute: "I was there". The host decides before end plus grace. */
export async function openDispute(ctx: Ctx, req: Request, rsvpId: string): Promise<TicketDto> {
  const rsvp = requireRsvp(ctx, req, rsvpId);
  rateLimit(ctx, `dispute:rsvp:${rsvp.id}`, 5, HOUR_MS);
  const body = await readJson(req, disputeSchema);
  const event = getEventById(ctx, rsvp.event_id);
  if (ctx.clock.now() < event.starts_at - 30 * MINUTE_MS) {
    throw new HttpError(409, "too_early", "You can report attendance once the event has started.");
  }
  const disputable = rsvp.state === "held" || rsvp.state === "kept" || (rsvp.state === "released" && rsvp.late_release === 1);
  if (!disputable) throw new HttpError(409, "nothing_to_dispute", "There is no hold to dispute on this ticket.");
  const actor = actorFor(rsvp.id);
  tx(ctx.db, () => {
    if (ctx.db.prepare("SELECT 1 FROM disputes WHERE rsvp_id = ? AND resolution IS NULL").get(rsvp.id)) return;
    const id = randomId();
    ctx.db.prepare("INSERT INTO disputes (id, rsvp_id, opened_at, reason) VALUES (?, ?, ?, ?)").run(id, rsvp.id, ctx.clock.now(), body.reason);
    raiseAlarm(ctx, "event", event.id, "warn", `Ticket ${rsvp.ticket_id} disputes its outcome`);
    touch(ctx, rsvp.id, event.id);
    audit(ctx, actor, "rsvp", rsvp.id, "dispute_opened", { dispute: id });
  });
  return buildTicket(ctx, rsvp.id);
}

const amountString = z.string().regex(/^(0x[0-9a-fA-F]{1,32}|\d{1,30})$/);

const latencySchema = z.object({
  paymentHash: hash32,
  latencyMs: z.number().min(0).max(HOUR_MS).transform(Math.round),
  balanceBefore: amountString.optional(),
  balanceAfter: amountString.optional(),
});

/** POST /api/rsvps/[id]/latency: how long the release took as measured in the guest's browser. */
export async function reportLatency(ctx: Ctx, req: Request, rsvpId: string): Promise<TicketDto> {
  const rsvp = requireRsvp(ctx, req, rsvpId);
  rateLimit(ctx, `latency:rsvp:${rsvp.id}`, 20, MINUTE_MS);
  const body = await readJson(req, latencySchema);
  const hold = holdFor(ctx, rsvp.id, body.paymentHash);
  if (hold.state !== "cancelled") throw new HttpError(409, "not_released", "This hold has not been released yet.");
  tx(ctx.db, () => {
    const now = ctx.clock.now();
    // First report wins; a reload must not overwrite the measured number.
    const res = ctx.db
      .prepare("UPDATE holds SET release_latency_ms = ?, updated_at = ? WHERE id = ? AND state = 'cancelled' AND release_latency_ms IS NULL")
      .run(body.latencyMs, now, hold.id);
    if (res.changes !== 1) return;
    ctx.db
      .prepare("INSERT INTO funnel_events (event_id, session, kind, at, duration_ms) VALUES (?, ?, 'release_latency', ?, ?)")
      .run(rsvp.event_id, `lat-${sha256Hex(rsvp.id).slice(0, 16)}`, now, body.latencyMs);
    touch(ctx, rsvp.id, rsvp.event_id);
    audit(ctx, actorFor(rsvp.id), "hold", hold.id, "release_latency", {
      ms: body.latencyMs,
      balance_before: body.balanceBefore ?? null,
      balance_after: body.balanceAfter ?? null,
    });
  });
  return buildTicket(ctx, rsvp.id);
}
