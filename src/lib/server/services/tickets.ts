// The guest's ticket view. One builder feeds GET, the SSE stream and every mutation response, so
// the ticket page never sees two different shapes of the same ticket.
import type { ApprovalDto, HoldDto, TicketDto, TicketStatus } from "@/lib/shared/api";
import { WAIVED_QR_HASH } from "@/lib/shared/bond";
import type { HoldState } from "@/lib/shared/domain";
import { decodeTicketQr } from "@/lib/shared/signing";
import type { Ctx } from "../context";
import { safeEqual, sha256Hex } from "../crypto";
import type { CheckinRow, EventRow, GuestRow, HoldRow, LateAdmitRow, RsvpRow } from "../db/rows";
import { HttpError, RSVP_SECRET_HEADER, StreamSlots, requireRsvp } from "../http";
import { badgeDto } from "./badges";
import { latestAttempt, releaseFreeUntil } from "./holds";
import { quorumDto } from "./quorum";
import { termsDto } from "./terms";
import { eventAsset } from "./stablecoin";

export const PAYMENTS_PAUSED_NOTICE = "Payments paused, your hold is safe.";
export const NO_CHECKINS_NOTICE = "No check-ins were recorded, so nothing will be kept.";

type DbCtx = Pick<Ctx, "db" | "clock" | "config">;

/**
 * Guest auth by the RSVP secret. EventSource cannot set headers, so the stream may pass the
 * secret as `?s=`; that path hashes first and compares fixed-length digests, so it takes the
 * same time whether or not the ticket exists.
 */
export function authRsvp(ctx: Pick<Ctx, "db">, req: Request, rsvpId: string, opts: { allowQuery?: boolean } = {}): RsvpRow {
  if (!opts.allowQuery || req.headers.get(RSVP_SECRET_HEADER)) return requireRsvp(ctx, req, rsvpId);
  const secret = new URL(req.url).searchParams.get("s") ?? "";
  const rsvp = ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(rsvpId) as RsvpRow | undefined;
  const matches = safeEqual(sha256Hex(secret), rsvp?.secret_hash ?? "0".repeat(64));
  if (!rsvp || !secret || !matches) throw new HttpError(404, "not_found", "Ticket not found");
  return rsvp;
}

export function getRsvp(ctx: Pick<Ctx, "db">, rsvpId: string): RsvpRow {
  const rsvp = ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(rsvpId) as RsvpRow | undefined;
  if (!rsvp) throw new HttpError(404, "not_found", "Ticket not found");
  return rsvp;
}

export function getEventById(ctx: Pick<Ctx, "db">, eventId: string): EventRow {
  const event = ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(eventId) as EventRow | undefined;
  if (!event) throw new HttpError(404, "not_found", "Event not found");
  return event;
}

export function systemFlag(ctx: Pick<Ctx, "db">, key: string): boolean {
  const row = ctx.db.prepare("SELECT value FROM system_state WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value === "1";
}

/** How far a hold has come; the least advanced part of a two-part bond speaks for the bond. */
const HOLD_PROGRESS: Record<HoldState, number> = {
  invoice_pending: 0,
  invoice_open: 1,
  unknown: 2,
  held: 3,
  cancel_requested: 4,
  settle_requested: 4,
  cancelled: 5,
  settled: 5,
  failed: 6,
};

/**
 * The hold that stands for a lock attempt in status decisions: the only one for a whole bond;
 * for a two-part bond the least advanced part (share held but rest still open is "securing").
 */
export function leadHold<T extends Pick<HoldRow, "state">>(parts: T[]): T | null {
  let lead: T | null = null;
  for (const h of parts) if (!lead || HOLD_PROGRESS[h.state] < HOLD_PROGRESS[lead.state]) lead = h;
  return lead;
}

/** Maps the RSVP state (plus its hold and event) to the status chip the guest sees. */
export function ticketStatus(
  rsvp: Pick<RsvpRow, "state" | "late_release"> & Partial<Pick<RsvpRow, "bond_waived">>,
  hold: Pick<HoldRow, "state"> | null,
  event: Pick<EventRow, "status">,
): TicketStatus {
  const eventCancelled = event.status === "cancelled";
  switch (rsvp.state) {
    case "waitlisted":
      return eventCancelled ? "event_cancelled" : "waitlisted";
    case "offered":
      return eventCancelled ? "event_cancelled" : "offered";
    case "reserved":
      return eventCancelled ? "event_cancelled" : "needs_setup";
    case "locking":
      return "securing";
    case "held":
      return "held";
    case "released":
      // A late release keeps the hold for settlement; once the host waives it the hold is cancelled.
      return rsvp.late_release === 1 && hold?.state !== "cancelled" ? "released_late" : "released";
    case "checked_in":
      return "checked_in";
    case "kept":
      return "kept";
    case "returned":
      return "returned";
    case "cancelled":
      // Without a cancelled event this is a guest who left the waitlist.
      return eventCancelled ? "event_cancelled" : "released";
    case "admitted_late":
      return "admitted_late";
    case "requested":
      // A request: needs its bond (or has it locked, or waived) and waits for the host.
      if (eventCancelled) return "event_cancelled";
      if (rsvp.bond_waived === 1 || hold?.state === "held") return "requested";
      if (hold && ["invoice_pending", "invoice_open", "unknown"].includes(hold.state)) return "securing";
      return "needs_setup";
    case "declined":
      return "declined";
    case "waived":
      return eventCancelled ? "event_cancelled" : "waived";
    case "no_show":
      return "no_show";
  }
}

export function holdStatusSource(receiver: "host" | "hub"): string {
  return receiver === "host" ? "get_invoice on host node" : "get_invoice on hub (fallback)";
}

export function holdDto(hold: HoldRow): HoldDto {
  return {
    holdId: hold.id,
    paymentHash: hold.payment_hash,
    state: hold.state,
    amountShannons: hold.amount_shannons,
    receiver: hold.receiver,
    invoiceStatus: hold.invoice_status,
    invoiceStatusAt: hold.invoice_status_at,
    statusSource: holdStatusSource(hold.receiver),
    tlcExpiry: hold.tlc_expiry,
    guardAt: hold.guard_at,
    receivedAt: hold.received_at,
    resolvedAt: hold.resolved_at,
    cancelReason: hold.cancel_reason,
    releaseLatencyMs: hold.release_latency_ms,
    part: hold.part,
  };
}

/** Where a request stands, for the guest's ticket and the host's dashboard. */
export function approvalDto(
  rsvp: Pick<RsvpRow, "needs_approval" | "state" | "approved_at" | "declined_at">,
  event: Pick<EventRow, "approval_decide_at">,
  holds: Pick<HoldRow, "cancel_reason">[],
): ApprovalDto | null {
  if (rsvp.needs_approval !== 1) return null;
  const declinedBy =
    rsvp.declined_at === null
      ? null
      : holds.some((h) => h.cancel_reason === "request_expired") ||
          (!holds.some((h) => h.cancel_reason === "declined") && event.approval_decide_at !== null && rsvp.declined_at >= event.approval_decide_at)
        ? "expired"
        : "host";
  return {
    state: rsvp.approved_at !== null ? "approved" : rsvp.declined_at !== null ? "declined" : "pending",
    decideAt: event.approval_decide_at,
    at: rsvp.approved_at ?? rsvp.declined_at,
    declinedBy,
  };
}

/** The guest's place in line (1 = next), counting only people still waiting. */
export function waitlistRank(ctx: Pick<Ctx, "db">, rsvp: Pick<RsvpRow, "event_id" | "state" | "waitlist_position">): number | null {
  if (rsvp.state !== "waitlisted" || rsvp.waitlist_position === null) return null;
  const row = ctx.db
    .prepare("SELECT COUNT(*) AS n FROM rsvps WHERE event_id = ? AND state = 'waitlisted' AND waitlist_position <= ?")
    .get(rsvp.event_id, rsvp.waitlist_position) as { n: number };
  return row.n;
}

/**
 * "Showed up N of M" across every host and every event of a series: only RSVPs with a resolved
 * attendance outcome count. A guest admitted after the doors closed did show up.
 */
export function reliability(ctx: Pick<Ctx, "db">, guestId: string): { attended: number; total: number } {
  const row = ctx.db
    .prepare(
      `SELECT COALESCE(SUM(state IN ('checked_in', 'admitted_late')), 0) AS attended,
         COALESCE(SUM(state IN ('checked_in', 'kept', 'admitted_late', 'no_show')), 0) AS total
       FROM rsvps WHERE guest_id = ?`,
    )
    .get(guestId) as { attended: number; total: number };
  return { attended: row.attended, total: row.total };
}

// A pending request has no QR and no call link until the host approves it.
const QR_STATES: readonly RsvpRow["state"][] = ["locking", "held", "checked_in", "waived"];

/**
 * The signed QR, but only while it names the latest hold (after a re-lock the old one is stale);
 * a ticket whose bond was waived signs WAIVED_QR_HASH instead of a payment hash.
 */
function currentQr(rsvp: RsvpRow, latest: HoldRow | null): string | null {
  if (!rsvp.ticket_token || !QR_STATES.includes(rsvp.state)) return null;
  const qr = decodeTicketQr(rsvp.ticket_token);
  if (qr && rsvp.bond_waived === 1) return qr.h === WAIVED_QR_HASH ? rsvp.ticket_token : null;
  return qr && latest && qr.h === latest.payment_hash ? rsvp.ticket_token : null;
}
const CALL_LINK_STATES: readonly RsvpRow["state"][] = ["held", "checked_in", "admitted_late", "waived"];

export function buildTicket(ctx: DbCtx, rsvpId: string): TicketDto {
  const rsvp = getRsvp(ctx, rsvpId);
  const event = getEventById(ctx, rsvp.event_id);
  const guest = ctx.db.prepare("SELECT * FROM guests WHERE id = ?").get(rsvp.guest_id) as GuestRow | undefined;
  const attempt = latestAttempt(ctx, rsvp.id);
  const latest = attempt[0] ?? null;
  // A failed attempt (invoice never paid) carries no information for the guest.
  const hold = latest && latest.state !== "failed" ? latest : null;
  const lead = hold ? leadHold(attempt) : null;
  const checkin = ctx.db.prepare("SELECT * FROM checkins WHERE rsvp_id = ?").get(rsvp.id) as CheckinRow | undefined;
  const late = ctx.db.prepare("SELECT * FROM late_admits WHERE rsvp_id = ?").get(rsvp.id) as LateAdmitRow | undefined;

  const notices: string[] = [];
  if (systemFlag(ctx, "payments_paused")) notices.push(PAYMENTS_PAUSED_NOTICE);
  if (event.no_checkin_alerted_at !== null) notices.push(NO_CHECKINS_NOTICE);

  return {
    rsvpId: rsvp.id,
    ticketId: rsvp.ticket_id,
    eventId: event.id,
    eventSlug: event.slug,
    eventTitle: event.title,
    startsAt: event.starts_at,
    endsAt: event.ends_at,
    timezone: event.timezone,
    kind: event.kind,
    place: event.place,
    callLink: event.kind === "online" && event.call_link && CALL_LINK_STATES.includes(rsvp.state) ? event.call_link : null,
    guestName: guest?.name ?? "",
    state: rsvp.state,
    status: ticketStatus(rsvp, lead, event),
    waitlistPosition: waitlistRank(ctx, rsvp),
    offerExpiresAt: rsvp.state === "offered" ? rsvp.offer_expires_at : null,
    seatLeaseExpiresAt: rsvp.state === "reserved" ? rsvp.seat_lease_expires_at : null,
    // This guest's free release time (an approval close to the cutoff extends it).
    releaseCutoffAt: releaseFreeUntil(event, rsvp),
    graceMinutes: event.grace_minutes,
    lateRelease: rsvp.late_release === 1,
    hold: hold ? holdDto(hold) : null,
    checkin: checkin ? { method: checkin.method, at: checkin.at, stayedAt: checkin.stayed_at } : null,
    lateAdmit: late ? { method: late.method, at: late.at } : null,
    quorum: quorumDto(ctx, event),
    doorsCloseAt: event.doors_close_at,
    ticketQr: currentQr(rsvp, latest),
    reliability: reliability(ctx, rsvp.guest_id),
    notices,
    badge: badgeDto(ctx, rsvp, event),
    approval: approvalDto(rsvp, event, attempt),
    bondWaived: rsvp.bond_waived === 1,
    walletOnFile: !!ctx.db.prepare("SELECT 1 FROM guest_nodes WHERE guest_id = ? AND state != 'failed' LIMIT 1").get(rsvp.guest_id),
    trustedWaiver: termsDto(event).trustedWaiver,
    lateShare: termsDto(event).lateShare,
    holdParts: hold && attempt.length > 1 ? attempt.map(holdDto) : [],
    ...(eventAsset(event).id !== "ckb" ? { bondAsset: eventAsset(event).id } : {}),
    version: rsvp.version,
    serverTime: ctx.clock.now(),
  };
}

/**
 * Everything that can change what the ticket shows, as one cheap string. The stream rebuilds the
 * ticket only when it changes. Returns null once the RSVP is gone.
 */
export function ticketFingerprint(ctx: Pick<Ctx, "db">, rsvpId: string): string | null {
  const row = ctx.db
    .prepare(
      `SELECT r.version AS v, r.state AS s, e.status AS es, e.no_checkin_alerted_at AS na, e.starts_at AS st, e.ends_at AS en,
         e.doors_close_at AS dc, e.quorum_min AS qm, e.quorum_decide_at AS qd, e.quorum_met_at AS qy, e.quorum_failed_at AS qf,
         (CASE WHEN e.quorum_min IS NOT NULL AND e.quorum_met_at IS NULL AND e.quorum_failed_at IS NULL
            THEN (SELECT COUNT(*) FROM rsvps q WHERE q.event_id = e.id AND q.state IN ('held', 'checked_in', 'admitted_late', 'waived')) END) AS qn,
         (SELECT group_concat(h.id || ':' || h.state || ':' || h.updated_at || ':' || COALESCE(h.invoice_status_at, 0) || ':' || COALESCE(h.release_latency_ms, -1), ';')
            FROM holds h WHERE h.rsvp_id = r.id AND h.attempt = (SELECT MAX(attempt) FROM holds WHERE rsvp_id = r.id)) AS h,
         (SELECT value FROM system_state WHERE key = 'payments_paused') AS pp,
         (SELECT b.state || ':' || COALESCE(b.tx_hash, '') FROM badges b WHERE b.rsvp_id = r.id) AS bd,
         (SELECT COUNT(*) FROM rsvps w WHERE r.state = 'waitlisted' AND w.event_id = r.event_id AND w.state = 'waitlisted'
            AND w.waitlist_position <= r.waitlist_position) AS rank
       FROM rsvps r JOIN events e ON e.id = r.event_id WHERE r.id = ?`,
    )
    .get(rsvpId) as Record<string, string | number | null> | undefined;
  if (!row) return null;
  return JSON.stringify(row);
}

export interface StreamOptions {
  pollMs?: number;
  heartbeatMs?: number;
}

/** Open ticket streams per RSVP in this process (a few tabs); one more closes the oldest. */
export const TICKET_STREAMS_PER_RSVP = 3;
const ticketStreams = new StreamSlots(TICKET_STREAMS_PER_RSVP);

/** Open ticket streams for an RSVP in this process. */
export function openTicketStreams(rsvpId: string): number {
  return ticketStreams.count(rsvpId);
}

/**
 * Server-sent events for one ticket: `event: ticket` with the TicketDto whenever it changes
 * (the worker and other processes write SQLite, so the stream polls), a heartbeat comment so
 * proxies keep the connection open, and a clean stop when the browser goes away. Each stream
 * polls the database, so an RSVP gets a few at a time and the oldest gives way to a new one.
 */
export function streamTicket(ctx: DbCtx, req: Request, rsvpId: string, opts: StreamOptions = {}): Response {
  const encoder = new TextEncoder();
  let stop: () => void = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let last: string | null = null;
      const release = ticketStreams.acquire(rsvpId, () => stop());
      const send = (chunk: string) => {
        if (!closed) controller.enqueue(encoder.encode(chunk));
      };
      const check = () => {
        try {
          const fp = ticketFingerprint(ctx, rsvpId);
          if (fp === null) return stop();
          if (fp === last) return;
          last = fp;
          send(`event: ticket\ndata: ${JSON.stringify(buildTicket(ctx, rsvpId))}\n\n`);
        } catch {
          stop();
        }
      };
      const poll = setInterval(check, opts.pollMs ?? 500);
      const beat = setInterval(() => send(": keep-alive\n\n"), opts.heartbeatMs ?? 15_000);
      stop = () => {
        if (closed) return;
        closed = true;
        release();
        clearInterval(poll);
        clearInterval(beat);
        req.signal.removeEventListener("abort", stop);
        try {
          controller.close();
        } catch {
          // The consumer already cancelled the stream.
        }
      };
      req.signal.addEventListener("abort", stop);
      send("retry: 2000\n\n");
      check();
      if (req.signal.aborted) stop();
    },
    cancel() {
      stop();
    },
  });
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}
