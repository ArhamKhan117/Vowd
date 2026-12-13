"use client";
// G6: a freed seat offered to the next guest on the waitlist, with a 2-hour claim window (ending
// no later than the event).
// Claiming is atomic on the server; whoever loses a race keeps their place in line.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Bracketed, Button, Chip, Notice, Panel } from "@/components/ui";
import { ApiClientError, api, errorMessage } from "@/lib/client/api";
import { markJustReserved } from "@/lib/client/session-flags";
import { formatCountdown } from "@/lib/client/time";
import { formatBond } from "@/lib/shared/assets";
import { EventFacts } from "./EventFacts";
import { ProblemCard } from "./GuestProblem";
import { HeldNotCharged } from "./HeldNotCharged";
import { useEvent, useLiveTicket, useServerNow, useStoredTicket } from "./hooks";

const CLAIM_WINDOW_MS = 2 * 60 * 60_000;

export function OfferPage({ rsvpId }: { rsvpId: string }) {
  const router = useRouter();
  const stored = useStoredTicket(rsvpId);
  const secret = stored.status === "ready" ? (stored.data?.rsvpSecret ?? null) : null;
  const { ticket, refresh } = useLiveTicket(rsvpId, secret);
  const t = ticket.status === "ready" ? ticket.data : null;
  const [ev] = useEvent(t?.eventSlug ?? null);
  const now = useServerNow(1000);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lost, setLost] = useState<number | null | undefined>(undefined);

  // Already claimed elsewhere (or a past offer): the ticket page is the place to be. After a
  // claim from this page the guest goes straight on to holding instead.
  const [claimed, setClaimed] = useState(false);
  const moved = !!t && !["offered", "waitlisted"].includes(t.status);
  useEffect(() => {
    if (moved && !claimed) router.replace(`/t/${rsvpId}`);
  }, [moved, claimed, router, rsvpId]);

  if (stored.status === "ready" && stored.data === null) {
    return (
      <div className="mx-auto max-w-xl">
        <ProblemCard code="no_ticket_here" pageHeading />
      </div>
    );
  }
  if (ticket.status === "error") {
    return (
      <div className="mx-auto max-w-xl">
        <ProblemCard code="network" onRetry={refresh} />
      </div>
    );
  }
  if (!t || (moved && !claimed)) {
    return (
      <div className="mx-auto max-w-xl" role="status" aria-busy="true" aria-label="Loading offer">
        <div className="h-[360px] animate-pulse rounded-[var(--radius-card)] bg-sunken" />
      </div>
    );
  }

  const expiresAt = t.offerExpiresAt;
  const left = expiresAt ? Math.max(0, expiresAt - now) : 0;
  const expired = !claimed && (t.status !== "offered" || left <= 0);
  const progress = expiresAt ? Math.min(1, left / CLAIM_WINDOW_MS) : 0;
  const bond = ev.status === "ready" ? formatBond(ev.data.bondShannons, ev.data.bondAsset) : t.hold ? formatBond(t.hold.amountShannons, t.bondAsset) : null;

  const claim = async () => {
    if (!secret) return;
    setBusy(true);
    setError(null);
    try {
      setClaimed(true);
      await api.claimOffer(rsvpId, secret);
      markJustReserved(rsvpId);
      router.push(`/e/${encodeURIComponent(t.eventSlug)}/hold/${rsvpId}`);
    } catch (err) {
      setBusy(false);
      setClaimed(false);
      if (err instanceof ApiClientError && err.code === "offer_gone") {
        setError("This offer is no longer open.");
        refresh();
      } else if (err instanceof ApiClientError && (err.status === 409 || err.code === "seat_taken")) {
        const pos = typeof err.extra.position === "number" ? err.extra.position : typeof err.extra.waitlistPosition === "number" ? err.extra.waitlistPosition : null;
        setLost(pos ?? t.waitlistPosition);
        refresh();
      } else {
        setError(errorMessage(err));
      }
    }
  };

  return (
    <div className="mx-auto flex max-w-xl flex-col gap-4">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <Bracketed className="mr-1 text-accent">Waitlist</Bracketed>
          <Chip tone="accent">Seat offered</Chip>
          {ev.status === "ready" && ev.data.fiberMode === "sim" && <Chip tone="sim">SIMULATED wallet</Chip>}
        </div>
        <h1 className="mt-3 text-[28px] font-semibold leading-tight tracking-tight text-ink [overflow-wrap:anywhere] sm:text-[32px]">{t.eventTitle}</h1>
        <div className="mt-4 flex flex-col divide-y divide-line rounded-[var(--radius-card)] border border-line bg-surface [&>*]:px-4 [&>*]:py-3 sm:[&>*]:px-5">
          <EventFacts startsAt={t.startsAt} endsAt={t.endsAt} timezone={t.timezone} kind={t.kind} place={t.place} divided />
        </div>
      </div>
      <Panel title="Your offer" bodyClassName="flex flex-col gap-4">
        {lost !== undefined ? (
          <Notice tone="warn" title="This seat was just taken">
            {lost ? `You are still number ${lost} on the waitlist.` : "You are still on the waitlist."} If another seat frees up, it appears on your ticket with a Claim button.
          </Notice>
        ) : expired ? (
          <Notice tone="info" title="This offer has ended">
            {t.status === "waitlisted" && t.waitlistPosition ? `You are number ${t.waitlistPosition} on the waitlist.` : "The seat went to the next guest."}
          </Notice>
        ) : (
          <>
            <div>
              <p className="text-[14px] text-ink-2">A seat freed up and it is yours if you claim it in time.</p>
              <p className="tabular mt-3 font-mono text-[44px] font-semibold leading-none tracking-tight text-ink" aria-live="off">
                {formatCountdown(left)}
              </p>
              <p className="mt-1.5 font-mono text-[12.5px] text-ink-3">left to claim (2-hour window)</p>
              <div className="mt-3 h-1.5 overflow-hidden rounded-sm bg-line" aria-hidden="true">
                <div className="h-full rounded-sm bg-accent transition-[width] duration-1000 ease-linear" style={{ width: `${Math.round(progress * 100)}%` }} />
              </div>
            </div>
            <p className="text-[14px] text-ink-2">
              Claiming takes you straight to holding {bond ?? "the bond"} from this browser. Show up and it is released.
            </p>
            {error && <Notice tone="error">{error}</Notice>}
            <Button size="lg" onClick={() => void claim()} loading={busy}>
              Claim my seat
            </Button>
          </>
        )}
        <HeldNotCharged className="border-t border-line pt-4" />
      </Panel>
      <div className="flex justify-between text-[13px] text-ink-3">
        <Link href={`/t/${rsvpId}`} className="underline underline-offset-2 hover:text-ink">
          View ticket
        </Link>
        <Link href={`/e/${encodeURIComponent(t.eventSlug)}`} className="underline underline-offset-2 hover:text-ink">
          Event page
        </Link>
      </div>
    </div>
  );
}
