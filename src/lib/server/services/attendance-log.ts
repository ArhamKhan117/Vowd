// The public view of an event's signed attendance log: ticket ids, payment hashes, methods,
// outcomes and signatures. Never names or emails.
import { createHash } from "node:crypto";
import type { AttendanceLogDto, AttendanceLogEntryDto } from "@/lib/shared/api";
import type { Ctx } from "../context";
import type { ReceiptRow } from "../db/rows";
import { publicBadges } from "./badges";
import { loadPublicEvent } from "./events-public";
import { listReceipts, verifyLog, type LogEntryBody } from "./receipts";

// The page is public and every entry is an Ed25519 verification, so the result is kept per event
// until the log changes. The key covers every body and signature (a cheap hash, not a
// verification), so an entry edited in place is still caught on the next read.
const VERIFIED_CACHE_MAX = 500;
const verifiedCache = new Map<string, { key: string; ok: boolean }>();

function logKey(publicKey: string, rows: Pick<ReceiptRow, "seq" | "body" | "signature">[]): string {
  const h = createHash("sha256").update(publicKey);
  for (const r of rows) h.update(`\n${r.seq}\n${r.body}\n${r.signature}`);
  return `${rows.length}:${rows.at(-1)?.seq ?? 0}:${h.digest("hex")}`;
}

/** verifyLog, remembered per event while the log is unchanged. */
export function verifiedLog(eventId: string, publicKey: string, rows: Pick<ReceiptRow, "seq" | "body" | "signature">[]): boolean {
  const key = logKey(publicKey, rows);
  const hit = verifiedCache.get(eventId);
  if (hit && hit.key === key) return hit.ok;
  const ok = verifyLog(publicKey, rows).ok;
  verifiedCache.delete(eventId);
  if (verifiedCache.size >= VERIFIED_CACHE_MAX) {
    const oldest = verifiedCache.keys().next().value;
    if (oldest !== undefined) verifiedCache.delete(oldest);
  }
  verifiedCache.set(eventId, { key, ok });
  return ok;
}

export function attendanceLog(ctx: Pick<Ctx, "db" | "log" | "config">, slug: string): AttendanceLogDto {
  const { event, host } = loadPublicEvent(ctx, slug.replace(/\.json$/, ""));
  const rows = listReceipts(ctx, event.id);
  const counts = { released: 0, kept: 0, returned: 0, stayed: 0, admitted_late: 0, no_bond: 0 };
  // A bond in two parts (partial forfeit) logs one entry per hold; count each ticket's outcome once.
  const counted = new Set<string>();
  const entries: AttendanceLogEntryDto[] = rows.map((row) => {
    const body = JSON.parse(row.body) as LogEntryBody;
    const key = `${body.ticket_id}:${body.method}:${body.outcome}`;
    if (body.outcome in counts && !counted.has(key)) {
      counted.add(key);
      counts[body.outcome]++;
    }
    return {
      seq: row.seq,
      ticketId: body.ticket_id,
      paymentHash: body.payment_hash,
      method: body.method,
      outcome: body.outcome,
      at: body.at,
      guestSignature: body.guest_signature,
      guestPubkey: body.guest_pubkey,
      signedMessage: body.signed_message,
      prevHash: row.prev_hash,
      body: row.body,
      signature: row.signature,
    };
  });
  return {
    eventId: event.id,
    slug: event.slug,
    title: event.title,
    hostName: host.name,
    startsAt: event.starts_at,
    endsAt: event.ends_at,
    logPublicKey: ctx.log.publicKeyB64u,
    algorithm: "Ed25519",
    verified: verifiedLog(event.id, ctx.log.publicKeyB64u, rows),
    entries,
    counts,
    badges: publicBadges(ctx, event),
  };
}
