// The signed attendance log: an append-only, hash-chained list of outcomes per event, each entry
// signed with Vowd's Ed25519 log key. It never contains names or emails.
import { LogSigner, randomId, sha256Hex } from "../crypto";
import type { Ctx } from "../context";
import type { ReceiptRow } from "../db/rows";

/** "no_bond": the rule would keep the bond, but it was waived for the guest's record (nothing held). */
export type LogOutcome = "released" | "kept" | "returned" | "stayed" | "admitted_late" | "no_bond";
export type LogMethod =
  | "door_scan"
  | "name"
  | "online_code"
  | "self_code"
  | "free_release"
  | "late_release_waived"
  | "no_show"
  | "guard"
  | "judge_sandbox"
  | "no_checkins"
  | "event_cancelled"
  | "event_moved"
  | "late_arrival" // the hold of a guest admitted after the doors closed, kept per the host's rule
  | "quorum_not_met" // the event missed its minimum seats and every hold was released
  | "declined" // the host declined the guest's request; its hold was released
  | "request_expired" // nobody answered the request by the decision time; its hold was released
  | "late_release"; // a guest whose bond was waived released after the cutoff (nothing held)

export interface LogEntryBody {
  v: 1;
  event_id: string;
  seq: number;
  ticket_id: string;
  payment_hash: string | null;
  method: LogMethod;
  outcome: LogOutcome;
  at: number;
  guest_pubkey: string | null;
  guest_signature: string | null;
  signed_message: string | null;
  prev_hash: string;
}

export const GENESIS = "genesis";

export function entryHash(r: Pick<ReceiptRow, "body" | "signature">): string {
  return sha256Hex(`${r.body}.${r.signature}`);
}

/** Appends a log entry. Must run inside the caller's transaction so it commits with the state change. */
export function appendReceipt(
  ctx: Pick<Ctx, "db" | "log" | "clock">,
  a: {
    eventId: string;
    rsvpId: string;
    ticketId: string;
    paymentHash: string | null;
    method: LogMethod;
    outcome: LogOutcome;
    guestPubkey?: string | null;
    guestSignature?: string | null;
    signedMessage?: string | null;
  },
): ReceiptRow {
  const last = ctx.db
    .prepare("SELECT * FROM receipts WHERE event_id = ? ORDER BY seq DESC LIMIT 1")
    .get(a.eventId) as ReceiptRow | undefined;
  const body: LogEntryBody = {
    v: 1,
    event_id: a.eventId,
    seq: (last?.seq ?? 0) + 1,
    ticket_id: a.ticketId,
    payment_hash: a.paymentHash,
    method: a.method,
    outcome: a.outcome,
    at: ctx.clock.now(),
    guest_pubkey: a.guestSignature ? (a.guestPubkey ?? null) : null,
    guest_signature: a.guestSignature ?? null,
    signed_message: a.guestSignature ? (a.signedMessage ?? null) : null,
    prev_hash: last ? entryHash(last) : GENESIS,
  };
  const bodyStr = JSON.stringify(body);
  const row: ReceiptRow = {
    id: randomId(),
    event_id: a.eventId,
    rsvp_id: a.rsvpId,
    seq: body.seq,
    outcome: a.outcome,
    body: bodyStr,
    signature: ctx.log.sign(bodyStr),
    prev_hash: body.prev_hash,
    created_at: body.at,
  };
  ctx.db
    .prepare(
      `INSERT INTO receipts (id, event_id, rsvp_id, seq, outcome, body, signature, prev_hash, created_at)
       VALUES (@id, @event_id, @rsvp_id, @seq, @outcome, @body, @signature, @prev_hash, @created_at)`,
    )
    .run(row);
  return row;
}

export function listReceipts(ctx: Pick<Ctx, "db">, eventId: string): ReceiptRow[] {
  return ctx.db.prepare("SELECT * FROM receipts WHERE event_id = ? ORDER BY seq").all(eventId) as ReceiptRow[];
}

/** Verifies signatures and the hash chain. Used by tests, the verify command and the log page. */
export function verifyLog(publicKey: string, rows: Pick<ReceiptRow, "body" | "signature" | "seq">[]): { ok: boolean; badSeq?: number } {
  let prev = GENESIS;
  for (const r of rows) {
    const body = JSON.parse(r.body) as LogEntryBody;
    if (body.prev_hash !== prev || !LogSigner.verify(publicKey, r.body, r.signature)) return { ok: false, badSeq: r.seq };
    prev = entryHash(r);
  }
  return { ok: true };
}
