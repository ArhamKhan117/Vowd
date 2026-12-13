"use client";
// G4 ticket (with G5 release, G6 waitlist position and G7 wallet panel). Renders entirely from
// the server's ticket; the wallet in this tab only adds the live release and channel details.
import Link from "next/link";
import { QRCodeSVG } from "qrcode.react";
import { useEffect, useRef, useState } from "react";
import { Bracketed, ButtonLink, Card, Chip, Hash, Notice, Panel, cx } from "@/components/ui";
import { ApiClientError, api } from "@/lib/client/api";
import { approvalRule, doorsRule, quorumView } from "@/lib/client/event-rules";
import { toFlowError, type FlowError } from "@/lib/client/hold-flow";
import { watchRelease, type BalanceSnapshot } from "@/lib/client/release-watch";
import { releaseLinkOpened } from "@/lib/client/session-flags";
import { SITE_MODE } from "@/lib/client/network";
import { usePublicConfig } from "@/lib/client/public-config";
import { holdIsLive, statusView } from "@/lib/client/ticket-status";
import { formatClock, formatCountdown, formatDayTimeZone, viewerTimeZone, zoneLabel } from "@/lib/client/time";
import { guestStorage, updateTicket, type StoredTicket } from "@/lib/client/ticket-store";
import type { StreamState } from "@/lib/client/ticket-stream";
import { browserHasWallet, savedCredentialKind, startWallet, walletInfoFromEvent, type ChannelInfo } from "@/lib/client/wallet";
import type { PublicEventDto, TicketDto, TicketStatus } from "@/lib/shared/api";
import { MINUTE_MS } from "@/lib/shared/units";
import { formatBond } from "@/lib/shared/assets";
import { BadgeCard } from "./BadgeCard";
import { CodeCheckin } from "./CodeCheckin";
import { EventFacts } from "./EventFacts";
import { ProblemCard } from "./GuestProblem";
import { HeldNotCharged } from "./HeldNotCharged";
import { earlyReservationCopy, waitingForLockWindow } from "./lock-window";
import { ReleasedCard, type ReleaseView } from "./ReleasedCard";
import { ReleaseSeat } from "./ReleaseSeat";
import { ticketReceivedAt, useEvent, useLiveTicket, useMounted, useRunningWallet, useServerNow, useStoredTicket } from "./hooks";
import { WalletPanel, useChannelInfo } from "./WalletPanel";

export function TicketPage({ rsvpId }: { rsvpId: string }) {
  const stored = useStoredTicket(rsvpId);
  if (stored.status === "loading") return <TicketSkeleton />;
  if (stored.status === "error" || stored.data === null) {
    return (
      <div className="mx-auto max-w-xl">
        <ProblemCard code="no_ticket_here" pageHeading />
      </div>
    );
  }
  return <TicketLoaded stored={stored.data} />;
}

function TicketSkeleton() {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,1fr)_360px]" role="status" aria-busy="true" aria-label="Loading ticket">
      <div className="flex flex-col gap-4">
        <div className="h-5 w-40 animate-pulse rounded bg-sunken" />
        <div className="h-[380px] animate-pulse rounded-[var(--radius-card)] bg-sunken" />
      </div>
      <div className="h-[300px] animate-pulse rounded-[var(--radius-card)] bg-sunken" />
    </div>
  );
}

function toSnapshot(info: ChannelInfo | null | undefined): BalanceSnapshot | null {
  return info ? { local: info.localBalance, held: info.offeredTlcBalance } : null;
}

function TicketLoaded({ stored }: { stored: StoredTicket }) {
  const rsvpId = stored.rsvpId;
  const secret = stored.rsvpSecret;
  const { ticket, stream, refresh } = useLiveTicket(rsvpId, secret);
  const t = ticket.status === "ready" ? ticket.data : null;
  const [ev] = useEvent(t?.eventSlug ?? stored.eventSlug);
  const e = ev.status === "ready" ? ev.data : null;
  const now = useServerNow(1000);
  const publicConfig = usePublicConfig();

  // Email-link imports arrive without event details; fill them in once the ticket is known.
  useEffect(() => {
    if (t && (!stored.eventSlug || !stored.ticketId || !stored.eventId)) {
      void updateTicket(guestStorage(), rsvpId, { eventSlug: t.eventSlug, ticketId: t.ticketId, eventId: t.eventId }).catch(() => undefined);
    }
  }, [t, stored, rsvpId]);

  // The release link in emails adds ?release=1: open the confirmation once, then drop the flag
  // so a reload does not reopen it.
  // (This component only renders in the browser, after the stored ticket has loaded.)
  const [releaseRequested] = useState(() => releaseLinkOpened(rsvpId));

  // ---- wallet in this tab ----
  const kind = e?.fiberMode === "sim" ? "sim" : "fiber";
  const running = useRunningWallet();
  const [walletErr, setWalletErr] = useState<FlowError | null>(null);
  const [unlocking, setUnlocking] = useState(false);
  const hasWallet = e ? browserHasWallet(e.fiberMode) : false;
  const mismatch = !!(running && stored.nodePubkey && running.identity.nodePubkey !== stored.nodePubkey);
  const wallet = running && !mismatch ? running.wallet : null;

  const unlock = async (password?: string) => {
    if (!e) return;
    setUnlocking(true);
    setWalletErr(null);
    try {
      await startWallet(walletInfoFromEvent(e), password ? { kind: "password", password } : undefined);
    } catch (err) {
      setWalletErr(toFlowError(err, "wallet"));
    } finally {
      setUnlocking(false);
    }
  };

  // The simulated wallet needs no prompt: reopening the ticket brings it online, like a real
  // browser node reconnecting.
  const autoTried = useRef(false);
  useEffect(() => {
    if (!e || e.fiberMode !== "sim" || running || autoTried.current || !hasWallet) return;
    autoTried.current = true;
    void unlock();
    // unlock reads e from this render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [e, running, hasWallet]);

  const channel = useChannelInfo(wallet, true);
  const { latest: latestChannel, refresh: refreshChannel } = channel;

  // ---- G5: watch the release ----
  const prevStatus = useRef<TicketStatus | null>(null);
  const transition = useRef<{ at: number; walletWasRunning: boolean } | null>(null);
  const watched = useRef<string | null>(null);
  const [release, setRelease] = useState<ReleaseView | null>(null);

  useEffect(() => {
    if (!t) return;
    const prev = prevStatus.current;
    prevStatus.current = t.status;
    if (prev !== null && prev !== "checked_in" && t.status === "checked_in") {
      transition.current = { at: ticketReceivedAt.get(t) ?? performance.now(), walletWasRunning: wallet !== null };
    }
  }, [t, wallet]);

  useEffect(() => {
    if (!t || t.status !== "checked_in" || !t.hold) return;
    const hash = t.hold.paymentHash;
    if (watched.current === hash) return;
    const tr = transition.current;
    const mode: ReleaseView["mode"] = tr && tr.walletWasRunning ? "live" : "after";
    if (!wallet) {
      const phase = hasWallet || running ? "waiting_wallet" : "released";
      setRelease((prev) =>
        prev && prev.phase === phase && prev.paymentHash === hash ? prev : { mode, phase, latencyMs: null, before: null, after: null, paymentHash: hash },
      );
      return;
    }
    watched.current = hash;
    const before = mode === "live" ? toSnapshot(latestChannel.current?.info) : null;
    setRelease({ mode, phase: "watching", latencyMs: null, before, after: null, paymentHash: hash });
    void watchRelease(
      hash,
      {
        paymentStatus: (h) => wallet.paymentStatus(h),
        balance: async () => toSnapshot((await refreshChannel())?.info),
        now: () => performance.now(),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      },
      mode === "live" && tr ? { startedAt: tr.at } : { intervalMs: 1000, windowMs: 60_000 },
    ).then((r) => {
      const phase = r.outcome === "released" ? "released" : r.outcome === "kept" ? "kept" : "timeout";
      setRelease({ mode, phase, latencyMs: mode === "live" ? r.latencyMs : null, before, after: r.after, paymentHash: hash });
      if (mode === "live" && r.outcome === "released" && r.latencyMs !== null) {
        void api
          .reportLatency(
            rsvpId,
            {
              paymentHash: hash,
              latencyMs: r.latencyMs,
              ...(before ? { balanceBefore: before.local.toString() } : {}),
              ...(r.after ? { balanceAfter: r.after.local.toString() } : {}),
            },
            secret,
          )
          .catch(() => undefined);
      }
    });
  }, [t, wallet, latestChannel, refreshChannel, hasWallet, running, rsvpId, secret]);

  if (ticket.status === "loading") return <TicketSkeleton />;
  if (ticket.status === "error" || !t) {
    const gone = ticket.status === "error" && ticket.error instanceof ApiClientError && ticket.error.status === 404;
    return (
      <div className="mx-auto max-w-xl">
        <ProblemCard code={gone ? "no_ticket_here" : "network"} onRetry={gone ? undefined : refresh} pageHeading />
      </div>
    );
  }

  // Before the lock window opens a reservation just waits: no countdown, no hold button.
  const early = !!e && waitingForLockWindow(t, e, now);
  // While the event loads, a reservation's next step is unknown: show neither the hold button nor
  // the countdown. If the event cannot be read, the usual hold button shows (the hold page checks again).
  const setupUnknown = ev.status === "loading" && t.status === "needs_setup";
  const baseView = statusView(t, e?.bondShannons);
  const view =
    early && e
      ? {
          tone: "neutral" as const,
          ...earlyReservationCopy({
            opensAt: e.lockWindowOpensAt,
            tz: viewerTimeZone(),
            amount: formatBond(e.bondShannons, t.bondAsset),
            request: t.approval?.state === "pending",
            emailLive: !!publicConfig && publicConfig.emailDelivery !== "dev_mailbox",
          }),
        }
      : setupUnknown
        ? { ...baseView, headline: "Your seat is reserved", body: "" }
        : baseView;
  const holdLive = !!t.hold && holdIsLive(t.status);
  const noWalletForTicket = holdLive && !!e && (!hasWallet || mismatch);
  // Online events have no door: check-in is the on-screen code, so no QR.
  const showQr = t.kind !== "online" && !!t.ticketQr && (t.status === "held" || t.status === "securing" || t.status === "waived");
  const canRelease = ["held", "securing", "needs_setup", "offered", "requested", "waived"].includes(t.status);
  const showStayed =
    t.kind === "online" && t.status === "checked_in" && t.checkin?.method === "online_code" && !t.checkin.stayedAt && now >= t.startsAt + 40 * MINUTE_MS && now <= t.endsAt + 30 * MINUTE_MS;

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,1fr)_360px] lg:gap-8">
      <div className="flex min-w-0 flex-col gap-5">
        <header className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[13px] text-ink-3">
            <Bracketed className="text-accent">Ticket</Bracketed>
            <span className="font-mono tracking-[0.12em] text-ink-2">{t.ticketId}</span>
            <span aria-hidden="true" className="text-line-strong">/</span>
            <span className="min-w-0 [overflow-wrap:anywhere]">{t.guestName}</span>
            {/* The site's own mode is known before the event loads, so the chip never pushes the title down. */}
            {(e?.fiberMode ?? SITE_MODE) === "sim" && <Chip tone="sim">SIMULATED wallet</Chip>}
          </div>
          <h1 className="text-[28px] font-semibold leading-[1.12] tracking-tight text-ink [overflow-wrap:anywhere] sm:text-[34px]">
            <Link href={`/e/${encodeURIComponent(t.eventSlug)}`} className="underline-offset-4 hover:underline">
              {t.eventTitle}
            </Link>
          </h1>
          <div className="mt-1 flex flex-col divide-y divide-line rounded-[var(--radius-card)] border border-line bg-surface [&>*]:px-4 [&>*]:py-3 sm:[&>*]:px-5">
            <EventFacts startsAt={t.startsAt} endsAt={t.endsAt} timezone={t.timezone} kind={t.kind} place={t.place} callLink={t.callLink} divided />
          </div>
        </header>

        {t.notices.map((n) => (
          <Notice key={n} tone="warn">
            {n}
          </Notice>
        ))}

        <Panel
          title="Status"
          aside={
            <>
              <Chip tone={view.tone}>{view.chip}</Chip>
              <LiveDot state={stream} />
            </>
          }
          bodyClassName="flex flex-col gap-4"
        >
          <div>
            <h2 className="text-[22px] font-semibold leading-snug tracking-tight text-ink">{view.headline}</h2>
            {view.body ? (
              <p className="mt-1 text-[15px] leading-relaxed text-ink-2">{view.body}</p>
            ) : (
              // Roughly the two or three lines the reservation's next step takes once the event loads.
              <span aria-hidden="true" className="mt-2 flex flex-col gap-2">
                <span className="block h-4 w-full animate-pulse rounded bg-sunken" />
                <span className="block h-4 w-full animate-pulse rounded bg-sunken" />
                <span className="block h-4 w-1/2 animate-pulse rounded bg-sunken" />
              </span>
            )}
          </div>

          {showQr && t.ticketQr && (
            // Always dark modules on white with a quiet zone, in both themes: door scanners need it.
            <figure className="flex w-full max-w-[300px] flex-col items-center gap-3 self-center rounded-xl border border-line-strong bg-white p-6 pb-4">
              <QRCodeSVG value={t.ticketQr} size={216} level="M" marginSize={0} fgColor="#17181c" bgColor="#ffffff" title={`Ticket ${t.ticketId} QR code`} className="h-auto w-full max-w-[216px]" />
              <figcaption className="w-full border-t border-dashed border-[#c9c9c4] pt-3 text-center">
                <span className="block font-mono text-[15px] font-semibold tracking-[0.14em] text-[#17181c]">{t.ticketId}</span>
                <span className="mt-1 block text-[12px] text-[#4a4d55]">Show this at the door.</span>
                <span className="block text-[12px] text-[#4a4d55]">Signed by this browser&apos;s ticket key.</span>
              </figcaption>
            </figure>
          )}

          {!early && !setupUnknown && <StatusActions t={t} e={e} now={now} />}

          {t.status === "held" && e?.holdProfile === "judge_sandbox" && (
            // Demo events (the judge event and the testnet showcase events) are self-serve: their venue code is on the self check-in page.
            <div className="border-t border-line pt-4">
              <CodeCheckin rsvpId={rsvpId} ticketId={t.ticketId} secret={secret} ticketKey={stored.ticketKey} purpose="self_code" onDone={refresh} />
              <a href={`/door/self/${encodeURIComponent(e.slug)}`} target="_blank" rel="noopener" className="mt-3 inline-block text-[13px] font-medium text-accent underline underline-offset-2 hover:no-underline">
                Open the self check-in page for the code
              </a>
            </div>
          )}
          {(t.status === "held" || t.status === "waived") && t.kind === "online" && e !== null && e.holdProfile !== "judge_sandbox" && (
            <div className="border-t border-line pt-4">
              <CodeCheckin rsvpId={rsvpId} ticketId={t.ticketId} secret={secret} ticketKey={stored.ticketKey} purpose="online_code" onDone={refresh} />
            </div>
          )}
          {showStayed && (
            <div className="border-t border-line pt-4">
              <CodeCheckin rsvpId={rsvpId} ticketId={t.ticketId} secret={secret} ticketKey={stored.ticketKey} purpose="stayed" onDone={refresh} />
            </div>
          )}

          {!t.bondWaived && <HeldNotCharged className="border-t border-line pt-4" />}
        </Panel>

        {t.status === "checked_in" && t.hold && <ReleasedCard view={release} serverLatencyMs={t.hold.releaseLatencyMs} asset={t.bondAsset} />}

        {t.badge && <BadgeCard rsvpId={rsvpId} secret={secret} badge={t.badge} eventTitle={t.eventTitle} onDone={refresh} />}

        {noWalletForTicket && <ProblemCard code="no_wallet_for_ticket" />}

        {(canRelease || t.status === "waitlisted") && (
          <Card>
            <ReleaseSeat
              rsvpId={rsvpId}
              secret={secret}
              cutoffAt={t.releaseCutoffAt}
              serverNow={now}
              hasHold={!!t.hold && (t.status === "held" || t.status === "requested")}
              onDone={refresh}
              waitlist={t.status === "waitlisted"}
              request={t.state === "requested"}
              waived={t.bondWaived}
              openConfirm={releaseRequested}
            />
          </Card>
        )}
      </div>

      <aside className="flex flex-col gap-4">
        {t.hold && <HoldDetails t={t} />}
        <RulesCard t={t} now={now} />
        {e && (t.hold || hasWallet) && (
          <>
            <WalletPanel
              kind={kind}
              identity={wallet ? (running?.identity ?? null) : null}
              snap={channel.snap}
              error={channel.error}
              bondShannons={e.bondShannons}
              bondAsset={e.bondAsset}
              canUnlock={hasWallet && !mismatch}
              unlocking={unlocking}
              onUnlock={(password) => void unlock(password)}
              passwordWallet={kind === "fiber" && savedCredentialKind() === "password"}
            />
            {walletErr && <ProblemCard code={walletErr.code} message={walletErr.message} onRetry={() => void unlock()} />}
          </>
        )}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--radius-card)] border border-dashed border-line-strong px-4 py-3 text-[13px] text-ink-3">
          {t.reliability.total > 0 ? (
            <span>
              Showed up{" "}
              <span className="tabular font-mono font-medium text-ink">
                {t.reliability.attended} of {t.reliability.total}
              </span>
            </span>
          ) : (
            <span>No past Vowd events yet</span>
          )}
          <span className="flex items-center gap-4">
            <Link href="/me" className="underline underline-offset-2 hover:text-ink">
              My RSVPs
            </Link>
            <Link href="/host" className="underline underline-offset-2 hover:text-ink">
              Host your own
            </Link>
          </span>
        </div>
      </aside>
    </div>
  );
}

function LiveDot({ state }: { state: StreamState }) {
  const label = state === "live" ? "Live" : state === "polling" ? "Updating" : "Connecting";
  return (
    <span className="inline-flex items-center gap-1.5 font-mono text-[11.5px] text-ink-3" title={state === "live" ? "Updates arrive as they happen" : "Reconnecting to live updates"}>
      <span className={cx("h-1.5 w-1.5 rounded-full", state === "live" ? "bg-released motion-safe:animate-pulse" : "bg-held/70")} aria-hidden="true" />
      {label}
    </span>
  );
}

function StatusActions({ t, e, now }: { t: TicketDto; e: PublicEventDto | null; now: number }) {
  const holdHref = `/e/${encodeURIComponent(t.eventSlug)}/hold/${t.rsvpId}`;
  if (t.status === "waitlisted") {
    return (
      <div className="flex items-center gap-4 rounded-lg border border-line bg-sunken px-4 py-3">
        <span className="tabular font-mono text-[34px] font-semibold leading-none text-ink">
          <span aria-hidden="true" className="text-ink-3">
            #
          </span>
          {t.waitlistPosition ?? "-"}
        </span>
        <span className="text-[14px] text-ink-2">Your place in line. Nothing is held while you wait, and you move up as seats free.</span>
      </div>
    );
  }
  if (t.status === "offered") {
    const left = t.offerExpiresAt ? t.offerExpiresAt - now : null;
    return (
      <div className="flex flex-wrap items-center gap-3">
        <ButtonLink href={`/offers/${t.rsvpId}`}>Claim your seat</ButtonLink>
        {left !== null && <span className="tabular font-mono text-[13px] text-ink-2">{left > 0 ? `${formatCountdown(left)} left to claim` : "Offer expired"}</span>}
      </div>
    );
  }
  if (t.status === "needs_setup" || t.status === "securing") {
    const lease = t.seatLeaseExpiresAt ? t.seatLeaseExpiresAt - now : null;
    return (
      <div className="flex flex-wrap items-center gap-3">
        <ButtonLink href={holdHref}>
          {t.approval?.state === "pending" ? (t.status === "securing" ? "Finish holding your bond" : "Hold your bond and send your request") : t.status === "securing" ? "Finish holding your seat" : "Hold your seat now"}
        </ButtonLink>
        {lease !== null && lease > 0 && <span className="tabular font-mono text-[13px] text-ink-2">Seat saved for you for {formatCountdown(lease)}</span>}
        {e && !e.hubPubkey && <span className="text-[13px] text-ink-3">Loading event details...</span>}
      </div>
    );
  }
  return null;
}

function HoldDetails({ t }: { t: TicketDto }) {
  const hold = t.hold!;
  const parts = t.holdParts;
  const mounted = useMounted();
  const tz = mounted ? viewerTimeZone() : "UTC";
  return (
    <Panel
      title="Your hold"
      aside={<span className="tabular font-mono text-[15px] font-semibold text-ink">{formatBond(parts.length > 1 ? parts.reduce((sum, h) => sum + BigInt(h.amountShannons), 0n).toString() : hold.amountShannons, t.bondAsset)}</span>}
      bodyClassName="flex flex-col gap-3"
    >
      {parts.length > 1 ? (
        // Partial forfeit: two holds, the share kept from a late arrival and the rest.
        <ul className="flex flex-col gap-2">
          {parts.map((h) => (
            <li key={h.holdId} className="flex flex-col gap-1 rounded-lg border border-line bg-sunken px-3 py-2">
              <span className="flex flex-wrap items-baseline justify-between gap-x-2 text-[13px]">
                <span className="text-ink-2">{h.part === "share" ? `Late share (${t.lateShare?.pct ?? "-"}%)` : "Rest"}</span>
                <span className="tabular font-medium text-ink">{formatBond(h.amountShannons, t.bondAsset)}</span>
              </span>
              <Hash value={h.paymentHash} label="Payment hash" chars={8} />
              <span className="font-mono text-[12px] text-ink-3">{h.invoiceStatus ?? h.state}</span>
            </li>
          ))}
        </ul>
      ) : (
        <Hash value={hold.paymentHash} label="Payment hash" chars={8} />
      )}
      <dl className="flex flex-col gap-2 border-t border-line pt-3 text-[13px]">
        <div className="flex flex-wrap gap-x-2">
          <dt className="text-ink-3">Last status</dt>
          <dd className="text-ink">
            <span className="font-mono">{hold.invoiceStatus ?? hold.state}</span>
            {hold.invoiceStatusAt && mounted && (
              <span className="text-ink-3">
                {" "}
                at {formatClock(hold.invoiceStatusAt, tz)} {zoneLabel(hold.invoiceStatusAt, tz)}
              </span>
            )}
          </dd>
        </div>
        {hold.statusSource && (
          <div className="flex flex-wrap gap-x-2">
            <dt className="text-ink-3">Source</dt>
            <dd className="font-mono text-ink-2">{hold.statusSource}</dd>
          </div>
        )}
        <div className="flex flex-wrap gap-x-2">
          <dt className="text-ink-3">Receiver</dt>
          <dd className="text-ink-2">{hold.receiver === "host" ? "The event's receiving node" : "Vowd's hub (fallback)"}</dd>
        </div>
      </dl>
    </Panel>
  );
}

function RulesCard({ t, now }: { t: TicketDto; now: number }) {
  const mounted = useMounted();
  const tz = mounted ? viewerTimeZone() : "UTC";
  const live = !!t.hold && holdIsLive(t.status);
  const guardAt = t.hold?.guardAt ?? null;
  const quorum = t.quorum && mounted ? quorumView(t.quorum, tz) : null;
  const doors = mounted ? doorsRule(t.doorsCloseAt, tz, t.lateShare, t.bondAsset) : null;
  const approval = mounted && t.approval?.state === "pending" ? approvalRule(t.approval.decideAt !== null ? { decideAt: t.approval.decideAt } : null, tz) : null;
  return (
    <Panel title="The rules" bodyClassName="flex flex-col gap-3 text-[14px] leading-relaxed text-ink-2">
      {quorum && (
        <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-sunken px-3 py-2.5">
          <p className="flex flex-wrap items-center gap-2">
            <span className="font-medium tabular text-ink">{quorum.progress}</span>
            {quorum.phase === "met" && <Chip tone="released">Confirmed</Chip>}
          </p>
          {quorum.phase === "pending" && (
            <div className="h-1.5 w-full overflow-hidden rounded-sm bg-line" aria-hidden="true">
              <div className="h-full rounded-sm bg-returned" style={{ width: `${Math.round(quorum.ratio * 100)}%` }} />
            </div>
          )}
          {quorum.phase !== "failed" && <p className="text-[13px]">{quorum.rule}</p>}
        </div>
      )}
      <p>
        <span className="font-medium text-ink">Release cutoff:</span> {mounted ? formatDayTimeZone(t.releaseCutoffAt, tz) : "-"}
        {now > t.releaseCutoffAt && <span className="text-ink-3"> (passed)</span>}
      </p>
      {!t.bondWaived && (
        <p>
          <span className="font-medium text-ink">Grace:</span> if you are not checked in, the hold is kept {t.graceMinutes} minutes after the event ends.
        </p>
      )}
      {doors && (
        <p>
          <span className="font-medium text-ink">Late arrivals:</span> {doors}
        </p>
      )}
      {approval && (
        <p>
          <span className="font-medium text-ink">Approval:</span> {approval}
        </p>
      )}
      {t.bondWaived && (
        <p>
          <span className="font-medium text-ink">No bond:</span> waived for your attendance record. A no-show or a late release counts against it.
        </p>
      )}
      {(live || !t.hold) && !t.bondWaived && (
        <p>
          Worst case, your hold comes back on its own{live && guardAt && mounted ? <> by {formatDayTimeZone(guardAt, tz)}</> : null}.
        </p>
      )}
      {live && (
        <p className="rounded-lg border border-held/25 bg-held-bg px-3 py-2 text-[13px] text-held">Your wallet lives in this browser. If this site&apos;s data is ever cleared, your passkey brings it back.</p>
      )}
    </Panel>
  );
}
