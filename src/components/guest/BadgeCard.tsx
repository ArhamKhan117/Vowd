"use client";
// The attendance badge on the ticket of a checked-in guest. Opt-in: a badge links the guest's
// wallet to the event in public, on chain, so nothing is minted until the guest taps Collect.
import Link from "next/link";
import { useState } from "react";
import { Button, Chip, Hash, MockLabel, Notice, Spinner } from "@/components/ui";
import { errorMessage, request } from "@/lib/client/api";
import type { BadgeDto, TicketDto } from "@/lib/shared/api";

function BadgeIcon({ done }: { done: boolean }) {
  return (
    <span
      className={
        done
          ? "flex h-10 w-10 shrink-0 items-center justify-center rounded-md bg-accent text-on-accent"
          : "flex h-10 w-10 shrink-0 items-center justify-center rounded-md border border-accent/30 bg-accent-soft text-accent"
      }
      aria-hidden="true"
    >
      <svg viewBox="0 0 24 24" className="h-5 w-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="9" r="6" />
        <path d="M8.5 14 7 22l5-3 5 3-1.5-8" />
      </svg>
    </span>
  );
}

function chainWords(b: BadgeDto): string {
  if (b.simulated) return "the simulated network";
  return b.network === "mainnet" ? "CKB" : "CKB testnet";
}

export function BadgeCard({ rsvpId, secret, badge, eventTitle, onDone }: { rsvpId: string; secret: string; badge: BadgeDto; eventTitle: string; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const collect = async () => {
    setBusy(true);
    setError(null);
    try {
      await request<TicketDto>(`/api/rsvps/${encodeURIComponent(rsvpId)}/badge`, { body: {}, secret });
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const label = badge.simulated ? (
    <Chip tone="sim">SIMULATED: nothing minted on chain</Chip>
  ) : badge.network === "testnet" ? (
    <MockLabel>the badge is a Spore on CKB testnet</MockLabel>
  ) : null;

  return (
    <section aria-live="polite" aria-labelledby="badge-title" className="overflow-hidden rounded-[var(--radius-card)] border border-line bg-surface shadow-[var(--shadow-card)]">
      <div aria-hidden="true" className="flex items-center justify-between gap-3 border-b border-line bg-sunken/60 px-4 py-2 font-mono text-[11.5px] uppercase tracking-[0.08em] text-ink-3 sm:px-5">
        <span>[ Attendance badge ]</span>
        <span>{badge.network === "mainnet" ? "ckb" : "ckb testnet"}</span>
      </div>
      <div className="p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <BadgeIcon done={badge.state === "minted"} />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="badge-title" className="text-[19px] font-semibold leading-snug text-ink">
                {badge.state === "available" ? "Collect your attendance badge" : "Your attendance badge"}
              </h2>
              {badge.state === "collecting" && (
                <Chip tone="held">
                  <Spinner className="h-3 w-3" />
                  Collecting
                </Chip>
              )}
              {badge.state === "minted" && <Chip tone="released">In your wallet</Chip>}
            </div>

            {badge.state === "available" && (
              <>
                <p className="text-[15px] leading-relaxed text-ink-2">
                  A badge for {eventTitle} goes to this ticket&apos;s wallet on {chainWords(badge)}, and Vowd pays for it.
                </p>
                <p className="text-[14px] leading-relaxed text-ink-3">
                  It is public: anyone can see that this wallet attended this event, with the event&apos;s name, date and host, but never your name or email.
                </p>
              </>
            )}
            {badge.state === "collecting" && (
              <p className="text-[15px] leading-relaxed text-ink-2">Minting your badge on {chainWords(badge)}. This usually takes a minute or two.</p>
            )}
            {badge.state === "minted" && (
              <p className="text-[15px] leading-relaxed text-ink-2">
                {badge.simulated ? "Your badge is recorded." : `Your badge for ${eventTitle} is in this ticket's wallet on ${chainWords(badge)}.`}
              </p>
            )}
            {(badge.state === "unavailable" || badge.state === "failed") && badge.note && <p className="text-[15px] leading-relaxed text-ink-2">{badge.note}</p>}
            {badge.state === "collecting" && label && <div className="mt-1">{label}</div>}
          </div>
        </div>

        {badge.state === "available" && (
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <Button onClick={() => void collect()} loading={busy}>
              Collect badge
            </Button>
            {label}
          </div>
        )}
        {error && (
          <div className="mt-3">
            <Notice tone="error">{error}</Notice>
          </div>
        )}

        {badge.state === "minted" && (
          <div className="mt-4 flex flex-col gap-3 border-t border-line pt-4">
            {badge.sporeId && <Hash value={badge.sporeId} label="Badge id" chars={8} />}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[14px] font-medium">
              {badge.explorerUrl && (
                <a href={badge.explorerUrl} target="_blank" rel="noopener noreferrer" className="text-accent underline underline-offset-2">
                  View on the CKB explorer
                </a>
              )}
              <Link href={badge.logUrl} className="text-accent underline underline-offset-2">
                See it on the attendance log
              </Link>
            </div>
            {label && <div>{label}</div>}
          </div>
        )}
      </div>
    </section>
  );
}
