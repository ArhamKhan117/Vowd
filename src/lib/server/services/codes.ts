// Check-in by code. Online events show a rotating 6-digit code (a new one every minute, derived
// from a per-event secret). The fixed venue self check-in code exists only for the standing judge
// event, which publishes it; no other event shows one, so it is refused there rather than left to
// be guessed. Either way the guest's tab signs the ticket id, the code and a single-use server
// nonce with its ticket key.
import { createHmac, randomBytes, randomInt } from "node:crypto";
import { z } from "zod";
import type { CodeCheckinRequest, TicketDto } from "@/lib/shared/api";
import { codeCheckinMessage } from "@/lib/shared/signing";
import { MINUTE_MS } from "@/lib/shared/units";
import { audit, type Actor } from "../audit";
import type { Ctx } from "../context";
import { randomId, safeEqual, verifyGuestSignature } from "../crypto";
import { tx } from "../db";
import type { CheckinRow, EventRow, RsvpRow } from "../db/rows";
import { HttpError, assertFailuresBelow, clientIp, rateLimit, readJson, recordFailure } from "../http";
import { flushCheckinCancels, latestHold, recordCheckin, touch } from "./holds";
import { loadPublicEvent } from "./events-public";
import { appendReceipt } from "./receipts";
import { buildTicket, getEventById } from "./tickets";

export const CODE_WINDOW_MS = MINUTE_MS;
export const NONCE_TTL_MS = 5 * MINUTE_MS;
/** Code check-in opens this long before the start and closes at end plus grace. */
export const CHECKIN_OPENS_BEFORE_MS = 30 * MINUTE_MS;

type CodeCtx = Pick<Ctx, "db" | "box" | "clock">;
type Purpose = CodeCheckinRequest["purpose"];

// ---------- secrets (created lazily, sealed at rest) ----------

function sealedEventValue(ctx: CodeCtx, eventId: string, column: "code_secret_enc" | "venue_code_enc", aad: string, make: () => string): string {
  const read = () => (ctx.db.prepare(`SELECT ${column} AS v FROM events WHERE id = ?`).get(eventId) as { v: string | null } | undefined)?.v;
  let sealed = read();
  if (sealed === undefined) throw new HttpError(404, "not_found", "Event not found");
  if (sealed === null) {
    // Two processes may race here; the guarded UPDATE keeps whichever value landed first.
    ctx.db.prepare(`UPDATE events SET ${column} = ? WHERE id = ? AND ${column} IS NULL`).run(ctx.box.seal(make(), aad), eventId);
    sealed = read();
  }
  if (!sealed) throw new Error(`could not create ${column}`);
  return ctx.box.open(sealed, aad);
}

function codeSecret(ctx: CodeCtx, eventId: string): Buffer {
  const hex = sealedEventValue(ctx, eventId, "code_secret_enc", `code-secret:${eventId}`, () => randomBytes(32).toString("hex"));
  return Buffer.from(hex, "hex");
}

/** HOTP-style dynamic truncation (RFC 4226) of HMAC-SHA256(secret, window) to 6 digits. */
export function onlineCodeForWindow(secret: Buffer, window: number): string {
  const mac = createHmac("sha256", secret).update(String(window)).digest();
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const bin =
    (((mac[offset] ?? 0) & 0x7f) << 24) | ((mac[offset + 1] ?? 0) << 16) | ((mac[offset + 2] ?? 0) << 8) | (mac[offset + 3] ?? 0);
  return String(bin % 1_000_000).padStart(6, "0");
}

export function codeWindowAt(t: number): number {
  return Math.floor(t / CODE_WINDOW_MS);
}

/** The code the host shows right now for an online event. */
export function currentOnlineCode(ctx: CodeCtx, event: Pick<EventRow, "id">): { code: string; windowStartedAt: number; rotatesAt: number } {
  const window = codeWindowAt(ctx.clock.now());
  return {
    code: onlineCodeForWindow(codeSecret(ctx, event.id), window),
    windowStartedAt: window * CODE_WINDOW_MS,
    rotatesAt: (window + 1) * CODE_WINDOW_MS,
  };
}

/** The fixed venue self check-in code (6 digits). */
export function venueCode(ctx: CodeCtx, event: Pick<EventRow, "id">): string {
  return sealedEventValue(ctx, event.id, "venue_code_enc", `venue-code:${event.id}`, () => String(randomInt(0, 1_000_000)).padStart(6, "0"));
}

/** Returns the code window a submitted online code belongs to (current or previous), or null. */
export function matchOnlineCode(ctx: CodeCtx, event: Pick<EventRow, "id">, code: string): number | null {
  const secret = codeSecret(ctx, event.id);
  const now = codeWindowAt(ctx.clock.now());
  for (const w of [now, now - 1]) {
    if (safeEqual(onlineCodeForWindow(secret, w), code)) return w;
  }
  return null;
}

/**
 * GET /api/events/[slug]/venue-code: the venue code is published only for the standing judge
 * event, so a judge can try self check-in without a venue. Every other event keeps it private.
 */
export function judgeVenueCode(ctx: Ctx, req: Request, slug: string): { code: string } {
  const { event } = loadPublicEvent(ctx, slug);
  if (event.hold_profile !== "judge_sandbox" || event.status !== "published") throw new HttpError(404, "not_found", "Not found");
  rateLimit(ctx, `venue-code:ip:${clientIp(req, ctx.config)}`, 60, MINUTE_MS);
  return { code: venueCode(ctx, event) };
}

// ---------- nonces ----------

const nonceSchema = z.object({ purpose: z.enum(["online_code", "self_code", "stayed"]) });

export async function issueCodeNonce(ctx: Ctx, req: Request, rsvp: RsvpRow): Promise<{ nonce: string; expiresAt: number }> {
  const { purpose } = await readJson(req, nonceSchema);
  rateLimit(ctx, `code-nonce:rsvp:${rsvp.id}`, 30, 5 * MINUTE_MS);
  rateLimit(ctx, `code-nonce:ip:${clientIp(req, ctx.config)}`, 120, 5 * MINUTE_MS);
  const nonce = randomId(16);
  const expiresAt = ctx.clock.now() + NONCE_TTL_MS;
  ctx.db.prepare("INSERT INTO code_nonces (nonce, rsvp_id, purpose, expires_at) VALUES (?, ?, ?, ?)").run(nonce, rsvp.id, purpose, expiresAt);
  return { nonce, expiresAt };
}

/** Single use: the nonce is spent by any attempt, right or wrong, so one nonce cannot be used to guess codes. */
function consumeNonce(ctx: Pick<Ctx, "db" | "clock">, rsvpId: string, nonce: string, purpose: Purpose): boolean {
  const now = ctx.clock.now();
  const res = ctx.db
    .prepare("UPDATE code_nonces SET used_at = ? WHERE nonce = ? AND rsvp_id = ? AND purpose = ? AND used_at IS NULL AND expires_at > ?")
    .run(now, nonce, rsvpId, purpose, now);
  return res.changes === 1;
}

// ---------- code check-in ----------

const codeSchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/, "code must be 6 digits"),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  signature: z.string().regex(/^[A-Za-z0-9_-]{80,100}$/),
  purpose: z.enum(["online_code", "self_code", "stayed"]),
});

function assertCheckinWindow(ctx: Pick<Ctx, "clock">, event: EventRow): void {
  const now = ctx.clock.now();
  if (now < event.starts_at - CHECKIN_OPENS_BEFORE_MS) {
    throw new HttpError(409, "outside_checkin_window", "Check-in opens 30 minutes before the start.", {
      opensAt: event.starts_at - CHECKIN_OPENS_BEFORE_MS,
    });
  }
  if (now > event.ends_at + event.grace_minutes * MINUTE_MS) {
    throw new HttpError(409, "outside_checkin_window", "Check-in has closed for this event.");
  }
}

/** Wrong venue codes allowed per event before a 10-minute lockout. */
export const SELF_CODE_FAILURES = 30;
const SELF_CODE_WINDOW_MS = 10 * MINUTE_MS;

// admitted_late is here so a repeat entry gets the same idempotent answer as a repeat check-in.
const ADMISSIBLE: readonly RsvpRow["state"][] = ["held", "locking", "reserved", "released", "checked_in", "admitted_late", "waived"];

/**
 * Refuses a ticket that could not check in anyway, before any code is compared: otherwise a
 * guest without a seat could still learn whether a code is right. The same rules as recordCheckin.
 */
function assertCanUseCode(ctx: Pick<Ctx, "db">, rsvpId: string, purpose: Purpose): void {
  const rsvp = ctx.db.prepare("SELECT state FROM rsvps WHERE id = ?").get(rsvpId) as Pick<RsvpRow, "state"> | undefined;
  if (!rsvp) throw new HttpError(404, "not_found", "Ticket not found");
  if (purpose === "stayed") {
    if (!ctx.db.prepare("SELECT 1 FROM checkins WHERE rsvp_id = ?").get(rsvpId)) {
      throw new HttpError(409, "not_checked_in", "Check in with the code on screen before confirming you stayed.");
    }
    return;
  }
  const settling = ctx.db.prepare("SELECT 1 FROM holds WHERE rsvp_id = ? AND state IN ('settle_requested', 'settled')").get(rsvpId);
  if (rsvp.state === "kept" || (settling && rsvp.state !== "checked_in")) {
    throw new HttpError(409, "already_kept", "This hold was already kept by the host.");
  }
  if (!ADMISSIBLE.includes(rsvp.state)) throw new HttpError(409, "not_admissible", "This ticket has no seat to check in with.");
}

/** POST /api/rsvps/[id]/code: online code check-in, "stayed", or the venue code. */
export async function submitCode(ctx: Ctx, req: Request, rsvp: RsvpRow, route: "code" | "self-checkin"): Promise<TicketDto> {
  const body = await readJson(req, codeSchema);
  if (route === "self-checkin" && body.purpose !== "self_code") {
    throw new HttpError(400, "invalid", "purpose: self check-in uses the venue code (self_code)");
  }
  rateLimit(ctx, `code:rsvp:${rsvp.id}`, 12, 5 * MINUTE_MS);
  rateLimit(ctx, `code:ip:${clientIp(req, ctx.config)}`, 60, 5 * MINUTE_MS);
  const event = getEventById(ctx, rsvp.event_id);
  if (event.status !== "published") throw new HttpError(409, "event_closed", "This event is not open for check-in.");
  const selfCode = body.purpose === "self_code";
  // Only the standing judge event publishes a venue code; it works whenever that event is open.
  if (selfCode && event.hold_profile !== "judge_sandbox") {
    throw new HttpError(409, "self_checkin_off", "This event has no self check-in. Check in at the door.");
  }
  if (!selfCode && event.kind !== "online") {
    throw new HttpError(409, "not_online", "This event has no on-screen code; check in at the door.");
  }
  if (!selfCode) assertCheckinWindow(ctx, event);
  assertCanUseCode(ctx, rsvp.id, body.purpose);
  const failBucket = `self-code-fail:${event.id}`;
  if (selfCode) {
    assertFailuresBelow(ctx, failBucket, SELF_CODE_FAILURES, SELF_CODE_WINDOW_MS, "Too many wrong codes were entered for this event. Wait 10 minutes and try again.");
  }
  if (!consumeNonce(ctx, rsvp.id, body.nonce, body.purpose)) {
    throw new HttpError(400, "bad_nonce", "This code entry expired. Please enter the code again.");
  }
  const signedMessage = codeCheckinMessage({ ticketId: rsvp.ticket_id, code: body.code, nonce: body.nonce, purpose: body.purpose });
  if (!verifyGuestSignature(rsvp.ticket_pubkey, signedMessage, body.signature)) {
    throw new HttpError(400, "bad_signature", "The ticket signature did not verify. Open the ticket in the browser you used to RSVP.");
  }
  const actor: Actor = `guest:${rsvp.id}`;
  if (selfCode) {
    if (!safeEqual(venueCode(ctx, event), body.code)) {
      recordFailure(ctx, failBucket, SELF_CODE_WINDOW_MS);
      throw wrongCode();
    }
    await checkIn(ctx, rsvp, "self_code", body.signature, signedMessage, actor);
    return buildTicket(ctx, rsvp.id);
  }
  const window = matchOnlineCode(ctx, event, body.code);
  if (window === null) throw wrongCode();
  if (body.purpose === "online_code") await checkIn(ctx, rsvp, "online_code", body.signature, signedMessage, actor);
  else recordStayed(ctx, rsvp, window, body.signature, signedMessage, actor);
  return buildTicket(ctx, rsvp.id);
}

function wrongCode(): HttpError {
  return new HttpError(400, "wrong_code", "That code did not match. Check the code and try again.");
}

async function checkIn(
  ctx: Ctx,
  rsvp: RsvpRow,
  method: "online_code" | "self_code",
  guestSignature: string,
  signedMessage: string,
  actor: Actor,
): Promise<void> {
  const res = recordCheckin(ctx, { rsvpId: rsvp.id, method, guestSignature, signedMessage }, actor);
  if (!res.ok) {
    if (res.reason === "already_kept") throw new HttpError(409, "already_kept", "This hold was already kept by the host.");
    if (res.reason === "not_admissible") throw new HttpError(409, "not_admissible", "This ticket has no seat to check in with.");
    throw new HttpError(404, "not_found", "Ticket not found");
  }
  // A second entry is idempotent: one check-in per ticket, no second cancel.
  if (!res.duplicate) await flushCheckinCancels(ctx, res.holdIds, actor);
}

/** "Stayed" needs an earlier check-in and a later code than the one used to check in. */
function recordStayed(ctx: Ctx, rsvp: RsvpRow, window: number, signature: string, signedMessage: string, actor: Actor): void {
  tx(ctx.db, () => {
    const checkin = ctx.db.prepare("SELECT * FROM checkins WHERE rsvp_id = ?").get(rsvp.id) as CheckinRow | undefined;
    if (!checkin) throw new HttpError(409, "not_checked_in", "Check in with the code on screen before confirming you stayed.");
    if (checkin.stayed_at !== null) return;
    if (window <= codeWindowAt(checkin.at)) {
      throw new HttpError(409, "too_soon", "Stayed is recorded with the later code the host shows.");
    }
    const now = ctx.clock.now();
    const res = ctx.db
      .prepare("UPDATE checkins SET stayed_at = ?, stayed_signature = ? WHERE id = ? AND stayed_at IS NULL")
      .run(now, signature, checkin.id);
    if (res.changes !== 1) return;
    appendReceipt(ctx, {
      eventId: rsvp.event_id,
      rsvpId: rsvp.id,
      ticketId: rsvp.ticket_id,
      paymentHash: latestHold(ctx, rsvp.id)?.payment_hash ?? null,
      method: "online_code",
      outcome: "stayed",
      guestPubkey: rsvp.ticket_pubkey,
      guestSignature: signature,
      signedMessage,
    });
    touch(ctx, rsvp.id, rsvp.event_id);
    audit(ctx, actor, "rsvp", rsvp.id, "stayed", {});
  });
}
