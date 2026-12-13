// Live ticket updates: Server-Sent Events from /api/rsvps/:id/stream, with polling as a safety
// net (SSE can stall behind proxies) and a version guard so an older snapshot never overwrites a
// newer one.
import type { TicketDto } from "@/lib/shared/api";
import { api, noteServerTime, paths } from "./api";

export type StreamState = "connecting" | "live" | "polling";

function unwrap(raw: unknown, rsvpId: string): TicketDto | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const t = (typeof r.ticket === "object" && r.ticket !== null ? r.ticket : r) as Partial<TicketDto>;
  return t.rsvpId === rsvpId && typeof t.status === "string" ? (t as TicketDto) : null;
}

/** Keeps the newest snapshot by `version` (falls back to serverTime when versions tie). */
export function newer(prev: TicketDto | null, next: TicketDto): boolean {
  if (!prev) return true;
  if (next.version !== prev.version) return next.version > prev.version;
  return next.serverTime >= prev.serverTime;
}

export function subscribeTicket(
  rsvpId: string,
  secret: string,
  onTicket: (t: TicketDto) => void,
  onState?: (s: StreamState) => void,
): () => void {
  let closed = false;
  let last: TicketDto | null = null;
  let es: EventSource | null = null;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let state: StreamState = "connecting";

  const setState = (s: StreamState) => {
    if (s !== state) {
      state = s;
      onState?.(s);
    }
  };

  const accept = (t: TicketDto | null) => {
    if (!t || closed || !newer(last, t)) return;
    last = t;
    onTicket(t);
  };

  const poll = async () => {
    if (closed) return;
    try {
      accept(await api.getTicket(rsvpId, secret));
    } catch {
      // Keep trying; the screen shows the last known state.
    }
    if (!closed) pollTimer = setTimeout(poll, state === "live" ? 20_000 : 5_000);
  };

  const onMessage = (ev: MessageEvent<string>) => {
    try {
      const data = JSON.parse(ev.data) as unknown;
      const st = (data as { serverTime?: unknown }).serverTime;
      if (typeof st === "number") noteServerTime(st, Date.now(), Date.now());
      accept(unwrap(data, rsvpId));
    } catch {
      // Heartbeats and comments are not JSON.
    }
  };

  if (typeof EventSource !== "undefined") {
    // Fetch a read-only stream token first (secret in a header), then open the stream with it.
    void api
      .streamToken(rsvpId, secret)
      .then(({ token }) => {
        if (closed) return;
        es = new EventSource(paths.stream(rsvpId, token));
        es.addEventListener("open", () => setState("live"));
        es.addEventListener("message", onMessage);
        es.addEventListener("ticket", onMessage as EventListener);
        es.addEventListener("error", () => {
          // EventSource reconnects by itself unless the server refused the stream.
          if (es?.readyState === EventSource.CLOSED) setState("polling");
          else setState("connecting");
        });
      })
      .catch(() => setState("polling"));
  } else {
    setState("polling");
  }
  pollTimer = setTimeout(poll, 5_000);

  return () => {
    closed = true;
    es?.close();
    if (pollTimer) clearTimeout(pollTimer);
  };
}
