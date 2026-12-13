// Read-only tokens for the ticket stream. EventSource cannot send headers, so the stream URL
// carries this token instead of the RSVP secret: it is bound to one RSVP, expires, and can only
// read ticket status (it cannot release, claim or check in).
import type { Config } from "../config";
import { hmacHex, safeEqual } from "../crypto";

export const STREAM_TOKEN_TTL_MS = 12 * 60 * 60_000;

function mac(config: Pick<Config, "VOWD_SESSION_SECRET">, rsvpId: string, expiresAt: number): string {
  return hmacHex(config.VOWD_SESSION_SECRET, `stream:v1:${rsvpId}:${expiresAt}`);
}

export function mintStreamToken(config: Pick<Config, "VOWD_SESSION_SECRET">, rsvpId: string, now: number): { token: string; expiresAt: number } {
  const expiresAt = now + STREAM_TOKEN_TTL_MS;
  return { token: `${expiresAt}.${mac(config, rsvpId, expiresAt)}`, expiresAt };
}

export function verifyStreamToken(config: Pick<Config, "VOWD_SESSION_SECRET">, rsvpId: string, token: string, now: number): boolean {
  const [exp, sig] = token.split(".");
  const expiresAt = Number(exp);
  if (!sig || !Number.isInteger(expiresAt) || expiresAt < now || expiresAt > now + STREAM_TOKEN_TTL_MS) return false;
  return safeEqual(sig, mac(config, rsvpId, expiresAt));
}
