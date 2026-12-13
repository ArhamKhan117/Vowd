// Anonymous funnel events (page open, RSVP start, setup done, lock done) so the host side can see
// where guests drop off. Fire and forget: a failed beacon never blocks the guest.
import { api, type FunnelKind } from "./api";
import { funnelSession } from "./ticket-store";

const sent = new Set<string>();

export function sendFunnel(slug: string, kind: FunnelKind, durationMs?: number): void {
  if (typeof window === "undefined") return;
  // page_open once per page view; the other steps once per session.
  const key = `${slug}:${kind}`;
  if (kind !== "page_open" && sent.has(key)) return;
  sent.add(key);
  let session: string;
  try {
    session = funnelSession();
  } catch {
    session = "no-storage";
  }
  void api.funnel(slug, { kind, session, ...(durationMs !== undefined ? { durationMs: Math.round(durationMs) } : {}) }).catch(() => undefined);
}
