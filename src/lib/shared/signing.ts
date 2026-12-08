// Canonical messages that a guest's browser-held ticket key signs (ECDSA P-256) and the
// server verifies. Both sides build the exact same string from these functions.

/** Signed once at lock time; the QR carries this token. A static QR cannot sign the time. */
export function ticketTokenMessage(a: { eventId: string; ticketId: string; paymentHash: string }): string {
  return `vowd-ticket:v1:${a.eventId}:${a.ticketId}:${a.paymentHash}`;
}

/** Online code or venue self check-in: ticket id, the code and a server-issued nonce. */
export function codeCheckinMessage(a: {
  ticketId: string;
  code: string;
  nonce: string;
  purpose: "online_code" | "self_code" | "stayed";
}): string {
  return `vowd-checkin:v1:${a.purpose}:${a.ticketId}:${a.code}:${a.nonce}`;
}

/** Guest-initiated actions authenticated by the ticket key (release, dispute, lock-sent). */
export function guestActionMessage(a: { action: string; ticketId: string; nonce: string; body?: string }): string {
  return `vowd-action:v1:${a.action}:${a.ticketId}:${a.nonce}:${a.body ?? ""}`;
}

/** QR payload: compact, URL-safe. */
export interface TicketQr {
  v: 1;
  e: string; // event id
  t: string; // ticket id
  h: string; // payment hash
  s: string; // guest signature over ticketTokenMessage
}

export function encodeTicketQr(q: Omit<TicketQr, "v">): string {
  return `VOWD1.${q.e}.${q.t}.${q.h}.${q.s}`;
}

export function decodeTicketQr(raw: string): TicketQr | null {
  const parts = raw.trim().split(".");
  if (parts.length !== 5 || parts[0] !== "VOWD1") return null;
  const [, e, t, h, s] = parts as [string, string, string, string, string];
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(e) || !/^[0-9A-Z]{10}$/.test(t)) return null;
  if (!/^0x[0-9a-f]{64}$/.test(h) || !/^[A-Za-z0-9_-]{80,100}$/.test(s)) return null;
  return { v: 1, e, t, h, s };
}
