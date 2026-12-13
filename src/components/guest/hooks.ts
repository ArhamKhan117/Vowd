"use client";
// Small hooks shared by the guest screens.
import { useEffect, useState, useSyncExternalStore } from "react";
import { useNow } from "@/components/ui";
import { api, onServerOffset, serverOffset } from "@/lib/client/api";
import type { PublicEventDto, TicketDto } from "@/lib/shared/api";
import { guestStorage, importSecretFromLocation, type StoredTicket } from "@/lib/client/ticket-store";
import { subscribeTicket, type StreamState } from "@/lib/client/ticket-stream";
import { onWalletChange, runningWallet } from "@/lib/client/wallet";

/** Server time, ticking. Guests' clocks drift; decisions and countdowns use the server's. */
export function useServerNow(intervalMs = 1000): number {
  const local = useNow(intervalMs);
  const offset = useSyncExternalStore(
    onServerOffset,
    () => serverOffset().offsetMs,
    () => 0,
  );
  return local + offset;
}

export type Loadable<T> = { status: "loading" } | { status: "ready"; data: T } | { status: "error"; error: unknown };

export function useEvent(slug: string | null): [Loadable<PublicEventDto>, () => void] {
  const [state, setState] = useState<Loadable<PublicEventDto>>({ status: "loading" });
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!slug) return;
    const ac = new AbortController();
    api
      .getEvent(slug, ac.signal)
      .then((data) => setState({ status: "ready", data }))
      .catch((error: unknown) => {
        if (!ac.signal.aborted) setState({ status: "error", error });
      });
    return () => ac.abort();
  }, [slug, n]);
  return [state, () => setN((x) => x + 1)];
}

/**
 * This browser's record for an RSVP. Imports `#s=` from an email link first (and strips it from
 * the address bar). `null` means this browser has no secret for the ticket.
 */
export function useStoredTicket(rsvpId: string): Loadable<StoredTicket | null> {
  const [state, setState] = useState<Loadable<StoredTicket | null>>({ status: "loading" });
  useEffect(() => {
    let live = true;
    (async () => {
      const s = guestStorage();
      const imported = await importSecretFromLocation(s, rsvpId, window.location, window.history);
      return imported ?? (await s.tickets.get(rsvpId)) ?? null;
    })()
      .then((data) => live && setState({ status: "ready", data }))
      .catch((error: unknown) => live && setState({ status: "error", error }));
    return () => {
      live = false;
    };
  }, [rsvpId]);
  return state;
}

/** When each ticket snapshot reached this tab (monotonic), so a release is timed from the push. */
export const ticketReceivedAt = new WeakMap<TicketDto, number>();

function stamp(t: TicketDto): TicketDto {
  ticketReceivedAt.set(t, performance.now());
  return t;
}

/** Ticket from the server, kept live by SSE. */
export function useLiveTicket(rsvpId: string, secret: string | null): { ticket: Loadable<TicketDto>; stream: StreamState; refresh: () => void } {
  const [ticket, setTicket] = useState<Loadable<TicketDto>>({ status: "loading" });
  const [stream, setStream] = useState<StreamState>("connecting");
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!secret) return;
    let live = true;
    api
      .getTicket(rsvpId, secret)
      .then((data) => live && setTicket((prev) => (prev.status === "ready" && prev.data.version > data.version ? prev : { status: "ready", data: stamp(data) })))
      .catch((error: unknown) => live && setTicket((prev) => (prev.status === "ready" ? prev : { status: "error", error })));
    const unsub = subscribeTicket(
      rsvpId,
      secret,
      (data) => live && setTicket({ status: "ready", data: stamp(data) }),
      (s) => live && setStream(s),
    );
    return () => {
      live = false;
      unsub();
    };
  }, [rsvpId, secret, n]);
  return { ticket, stream, refresh: () => setN((x) => x + 1) };
}

/** Re-renders when the tab's wallet starts or stops. */
export function useRunningWallet() {
  return useSyncExternalStore(onWalletChange, runningWallet, () => null);
}

/** True after the first client render (anything zone- or clock-dependent waits for it). */
export function useMounted(): boolean {
  return useSyncExternalStore(
    () => () => undefined,
    () => true,
    () => false,
  );
}
