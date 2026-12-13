"use client";
// G2 first-time setup and G3 locking, for one RSVP. Every step shows what the node, the
// simulator or the server actually reported; nothing advances on a timer.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { Bracketed, Button, ButtonLink, Card, Chip, Hash, MockLabel, Notice, Panel, Steps, cx, formatDuration, useNow, type StepState } from "@/components/ui";
import { api, paths } from "@/lib/client/api";
import { channelStateLabel } from "@/lib/client/channels";
import { sendFunnel } from "@/lib/client/funnel";
import { holdFlowFor, initialFlowState, securingStage, type HoldFlow, type HoldFlowState } from "@/lib/client/hold-flow";
import { clearJustReserved, wasJustReserved } from "@/lib/client/session-flags";
import { sleep } from "@/lib/client/sleep";
import { guestStorage, signWithTicketKey, type StoredTicket } from "@/lib/client/ticket-store";
import {
  browserHasWallet,
  passkeySupport,
  preloadWalletModules,
  runningWallet,
  savedCredentialKind,
  setPreferredCredential,
  startWallet,
  walletInfoFromEvent,
} from "@/lib/client/wallet";
import type { PublicEventDto, TicketDto } from "@/lib/shared/api";
import { formatCkb } from "@/lib/shared/units";
import { ASSETS, formatBond } from "@/lib/shared/assets";
import { StablecoinLabel, isStablecoin } from "./BondAsset";
import { PasswordForm, ProblemCard } from "./GuestProblem";
import { HeldNotCharged } from "./HeldNotCharged";
import { useEvent, useLiveTicket, useServerNow, useStoredTicket } from "./hooks";
import { CalendarIcon } from "./icons";
import { EventTimeText } from "./EventFacts";
import { earlyReservationCopy, waitingForLockWindow } from "./lock-window";
import { assetWords, isMainnetSite } from "@/lib/client/network";
import { usePublicConfig } from "@/lib/client/public-config";
import { viewerTimeZone } from "@/lib/client/time";

export function HoldPage({ slug, rsvpId }: { slug: string; rsvpId: string }) {
  const router = useRouter();
  const stored = useStoredTicket(rsvpId);
  const [ev, reloadEvent] = useEvent(slug);
  const secret = stored.status === "ready" ? (stored.data?.rsvpSecret ?? null) : null;
  const { ticket } = useLiveTicket(rsvpId, secret);
  // Re-checked every 30 s so the page moves on by itself when holds open.
  const now = useServerNow(30_000);

  const status = ticket.status === "ready" ? ticket.data.status : null;
  const elsewhere = status !== null && !["needs_setup", "securing", "held"].includes(status);
  useEffect(() => {
    // Nothing to set up for waitlisted, released or finished tickets: show the ticket instead.
    if (elsewhere) router.replace(`/t/${rsvpId}`);
  }, [elsewhere, router, rsvpId]);

  if (stored.status === "ready" && stored.data === null) {
    return (
      <Shell>
        <ProblemCard code="no_ticket_here" pageHeading />
      </Shell>
    );
  }
  if (ev.status === "error") {
    return (
      <Shell>
        <ProblemCard code="network" onRetry={reloadEvent} pageHeading />
      </Shell>
    );
  }
  if (stored.status !== "ready" || ev.status !== "ready" || ticket.status === "loading" || !stored.data || elsewhere) {
    return (
      <Shell>
        <Card>
          <div className="flex flex-col gap-3" role="status" aria-busy="true" aria-label="Loading">
            <div className="h-6 w-2/3 animate-pulse rounded bg-sunken" />
            <div className="h-4 w-1/2 animate-pulse rounded bg-sunken" />
            <div className="mt-2 h-28 animate-pulse rounded-xl bg-sunken" />
          </div>
        </Card>
      </Shell>
    );
  }
  if (ticket.status === "error") {
    return (
      <Shell>
        <ProblemCard code="no_ticket_here" pageHeading />
      </Shell>
    );
  }
  // Before the lock window opens nothing starts: no wallet setup, no lock attempt.
  if (waitingForLockWindow(ticket.data, ev.data, now)) return <EarlyView event={ev.data} ticket={ticket.data} />;
  return <HoldFlowView event={ev.data} stored={stored.data} ticket={ticket.data} />;
}

function EarlyView({ event, ticket }: { event: PublicEventDto; ticket: TicketDto }) {
  const publicConfig = usePublicConfig();
  const copy = earlyReservationCopy({
    opensAt: event.lockWindowOpensAt,
    tz: viewerTimeZone(),
    amount: formatBond(event.bondShannons, event.bondAsset),
    request: ticket.approval?.state === "pending",
    emailLive: !!publicConfig && publicConfig.emailDelivery !== "dev_mailbox",
  });
  return (
    <Shell>
      <div>
        <Bracketed className="text-accent">Hold flow</Bracketed>
        <h1 className="mt-2 text-[28px] font-semibold leading-tight tracking-tight text-ink sm:text-[32px]">{copy.headline}</h1>
        <p className="mt-2 text-[14px] text-ink-3">
          <Link href={`/e/${encodeURIComponent(event.slug)}`} className="font-medium text-ink-2 underline-offset-2 hover:text-ink hover:underline">
            {event.title}
          </Link>
          <span aria-hidden="true" className="mx-2 text-line-strong">
            /
          </span>
          <EventTimeText startsAt={event.startsAt} endsAt={event.endsAt} timezone={event.timezone} />
        </p>
      </div>
      <Panel title="Holds open" aside={<Chip tone="neutral">{copy.chip}</Chip>} bodyClassName="flex flex-col gap-4">
        <p className="text-[15px] leading-relaxed text-ink-2">{copy.body}</p>
        <div className="flex flex-wrap items-center gap-3">
          <ButtonLink href={`/t/${ticket.rsvpId}`}>View ticket</ButtonLink>
          <a href={paths.ics(event.slug)} download className="inline-flex items-center gap-2 text-[14px] font-medium text-ink-2 underline-offset-2 hover:text-ink hover:underline">
            <CalendarIcon className="h-4 w-4" />
            Add to calendar
          </a>
        </div>
      </Panel>
    </Shell>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return <div className="mx-auto flex max-w-2xl flex-col gap-4">{children}</div>;
}

function useFlowState(flow: HoldFlow): HoldFlowState {
  return useSyncExternalStore(
    (cb) => flow.subscribe(() => cb()),
    () => flow.state,
    () => initialFlowState,
  );
}

function HoldFlowView({ event, stored, ticket }: { event: PublicEventDto; stored: StoredTicket; ticket: TicketDto }) {
  const router = useRouter();
  const rsvpId = stored.rsvpId;
  const walletKind = event.fiberMode === "sim" ? "sim" : "fiber";
  const flow = useMemo(
    () =>
      holdFlowFor(
        { rsvpId, rsvpSecret: stored.rsvpSecret, eventId: event.id, ticketId: ticket.ticketId, walletKind, trustedWaiver: event.trustedWaiver !== null },
        () => ({
          api,
          storage: guestStorage(),
          startWallet: () => startWallet(walletInfoFromEvent(event)),
          sign: async (message: string) => {
            if (!stored.ticketKey) throw new Error("no ticket key");
            return signWithTicketKey(stored.ticketKey, message);
          },
          signWith: signWithTicketKey,
          now: () => Date.now(),
          sleep,
          onFunnel: (kind, durationMs) => sendFunnel(event.slug, kind, durationMs),
        }),
      ),
    // The flow is per RSVP; event and ticket identity do not change for it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rsvpId],
  );
  const state = useFlowState(flow);
  const [support, setSupport] = useState<{ usable: boolean; reason: string } | null>(walletKind === "sim" ? { usable: true, reason: "sim" } : null);
  const hasWallet = useMemo(() => browserHasWallet(event.fiberMode), [event.fiberMode]);
  // A password wallet cannot start without its password, even right after Reserve.
  const needsPassword = walletKind === "fiber" && savedCredentialKind() === "password" && runningWallet() === null;

  useEffect(() => {
    flow.onTicket(ticket);
  }, [flow, ticket]);

  useEffect(() => {
    if (walletKind !== "fiber") return;
    preloadWalletModules();
    passkeySupport()
      .then(setSupport)
      .catch(() => setSupport({ usable: true, reason: "unknown" }));
  }, [walletKind]);

  // A returning guest whose browser lost its wallet is offered a restore before anything new is made.
  const offerRestore = walletKind === "fiber" && !hasWallet && runningWallet() === null && ticket.walletOnFile === true;
  const canAutoStart = !needsPassword && !offerRestore && (runningWallet() !== null || wasJustReserved(rsvpId) || walletKind === "sim");
  const passkeyBlocked = support !== null && !support.usable && runningWallet() === null;
  useEffect(() => {
    if (state.phase !== "idle" || ticket.status === "held" || support === null || passkeyBlocked) return;
    if (canAutoStart) void flow.start();
  }, [state.phase, ticket.status, support, passkeyBlocked, canAutoStart, flow]);

  // A bond waived for the guest's record ends setup the same way: straight to the ticket.
  const waived = state.phase === "waived" || ticket.status === "waived";
  const held = state.phase === "held" || ticket.status === "held" || waived;
  useEffect(() => {
    if (!held) return;
    clearJustReserved(rsvpId);
    // Let the guest see "Ready" and "Received" for a moment, then show the ticket (soft
    // navigation keeps the wallet running for the release later).
    const t = setTimeout(() => router.replace(`/t/${rsvpId}`), 1400);
    return () => clearTimeout(t);
  }, [held, router, rsvpId]);

  const bond = formatBond(event.bondShannons, event.bondAsset);
  const showLock = !waived && (["locking", "securing", "held"].includes(state.phase) || (state.phase === "error" && state.error?.phase === "locking") || held);

  return (
    <Shell>
      <div>
        <Bracketed className="text-accent">{held ? "Held" : "Hold flow"}</Bracketed>
        <h1 className="mt-2 text-[28px] font-semibold leading-tight tracking-tight text-ink sm:text-[32px]">
          {waived ? "No bond needed: your attendance record" : held ? "Your seat is held" : "Hold your seat"}
        </h1>
        <p className="mt-2 text-[14px] text-ink-3">
          <Link href={`/e/${encodeURIComponent(event.slug)}`} className="font-medium text-ink-2 underline-offset-2 hover:text-ink hover:underline">
            {event.title}
          </Link>
          <span aria-hidden="true" className="mx-2 text-line-strong">
            /
          </span>
          <EventTimeText startsAt={event.startsAt} endsAt={event.endsAt} timezone={event.timezone} />
        </p>
        <HeldNotCharged className="mt-3" />
      </div>

      {passkeyBlocked && state.phase !== "error" && (
        <ProblemCard
          code="unsupported_browser"
          message={support?.reason}
          onPassword={(password) => {
            setPreferredCredential({ kind: "password", password });
            void flow.start();
          }}
        />
      )}

      <Panel
        title="Wallet setup"
        aside={
          <>
            {/* Short label: with the timer it stays on one row at 375 px, so the header never grows. */}
            {walletKind === "sim" && <Chip tone="sim">SIMULATED</Chip>}
            <Elapsed state={state} />
          </>
        }
        bodyClassName="flex flex-col gap-5"
      >
        <div>
          <div>
            <h3 className="text-[17px] font-semibold tracking-tight text-ink">
              {state.reusedWallet
                ? "Your wallet in this browser"
                : ["locking", "securing", "held"].includes(state.phase)
                  ? "Wallet ready"
                  : hasWallet
                    ? "Unlock your wallet"
                    : "Set up your wallet"}
            </h3>
            {/* On phones the Fiber line takes two lines and its replacement one: keep two, so the card does not shrink. */}
            <p className={cx("mt-0.5 text-[13px] text-ink-3", walletKind === "fiber" && "min-h-[2lh] sm:min-h-0")}>
              {state.reusedWallet
                ? "Already set up: same channel, no new funding."
                : walletKind === "sim"
                  ? "Simulated Fiber node for this demo server."
                  : "A Fiber node runs inside this page. Your keys never leave this browser."}
            </p>
          </div>
        </div>

        <SetupSteps state={state} event={event} hasWallet={hasWallet} />

        {state.phase === "idle" && needsPassword && (
          <div className="border-t border-line pt-1">
            <PasswordForm
              mode="unlock"
              onSubmit={(password) => {
                setPreferredCredential({ kind: "password", password });
                void flow.start();
              }}
            />
          </div>
        )}

        {state.phase === "idle" && !canAutoStart && !passkeyBlocked && !needsPassword && (
          <div className="flex flex-col items-start gap-2 border-t border-line pt-4">
            <p className="text-[14px] text-ink-2">
              {hasWallet
                ? "Confirm your passkey to continue holding your seat."
                : offerRestore
                  ? "Welcome back. This browser has no Vowd wallet yet: restore yours with the passkey you used before."
                  : "Create your wallet with one passkey prompt."}
            </p>
            {offerRestore && (
              <Button
                onClick={() => {
                  setPreferredCredential({ kind: "passkey", restore: true });
                  void flow.start();
                }}
                disabled={support === null}
              >
                Restore my wallet
              </Button>
            )}
            <Button variant={offerRestore ? "secondary" : undefined} onClick={() => void flow.start()} disabled={support === null}>
              {hasWallet ? "Unlock and continue" : offerRestore ? "Create a new wallet instead" : "Create wallet and hold"}
            </Button>
            {!hasWallet && !offerRestore && (
              <button
                type="button"
                className="text-[14px] font-medium text-accent underline underline-offset-2 disabled:opacity-50"
                disabled={support === null}
                onClick={() => {
                  setPreferredCredential({ kind: "passkey", restore: true });
                  void flow.start();
                }}
              >
                Used Vowd before? Restore your wallet with your passkey
              </button>
            )}
          </div>
        )}

        {state.phase === "error" && state.error && state.error.phase !== "locking" && (
          <ProblemCard
            code={state.error.code}
            message={state.error.message}
            onRetry={() => void flow.start()}
            onFreshWallet={() => {
              setPreferredCredential({ kind: "passkey", fresh: true });
              void flow.start();
            }}
            onPassword={(password) => {
              setPreferredCredential({ kind: "password", password });
              void flow.start();
            }}
          />
        )}
      </Panel>

      {showLock && <LockCard state={state} ticket={ticket} bond={bond} held={held} opensAt={event.lockWindowOpensAt} onTryAgain={() => void flow.retryLock()} />}

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
        <a href={paths.ics(event.slug)} download className="inline-flex items-center gap-2 text-[14px] font-medium text-ink-2 underline-offset-2 hover:text-ink hover:underline">
          <CalendarIcon className="h-4 w-4" />
          Add to calendar while you wait
        </a>
        <Link href={`/t/${rsvpId}`} className="text-[13px] text-ink-3 underline underline-offset-2 hover:text-ink">
          View ticket
        </Link>
      </div>
    </Shell>
  );
}

function Elapsed({ state }: { state: HoldFlowState }) {
  const now = useNow(1000);
  const done = state.phase === "held" || state.phase === "waived" || state.phase === "error";
  // Before and after the run the slot stays, empty, so the header keeps its size.
  if (state.startedAt === null || done) {
    return (
      <span aria-hidden="true" className="tabular invisible rounded-md border border-line px-2 py-0.5 font-mono text-[12px]">
        0:00
      </span>
    );
  }
  return (
    <span className="tabular rounded-md border border-line bg-surface px-2 py-0.5 font-mono text-[12px] text-ink-2">
      <span className="sr-only">Elapsed time </span>
      {formatDuration(now - state.startedAt)}
    </span>
  );
}

function stepState(active: boolean, done: boolean, failed: boolean): StepState {
  if (failed) return "error";
  if (done) return "done";
  if (active) return "active";
  return "pending";
}

function SetupSteps({ state, event, hasWallet }: { state: HoldFlowState; event: PublicEventDto; hasWallet: boolean }) {
  const order = ["idle", "wallet", "funding", "channel", "locking", "securing", "held"] as const;
  // A waived bond ends setup after the wallet step: every step is done (nothing was locked).
  const phase = state.phase === "waived" ? "held" : state.phase;
  const at = state.phase === "error" ? order.indexOf((state.error?.phase ?? "wallet") as (typeof order)[number]) : order.indexOf(phase as (typeof order)[number]);
  const failed = (p: string) => state.phase === "error" && state.error?.phase === p;
  const node = state.guestNode;
  const nodeFunded = node ? ["funded", "channel_opening", "ready"].includes(node.state) : false;

  const walletStep = {
    label: hasWallet || state.reusedWallet ? "Unlocking your wallet in this browser" : "Creating your wallet in this browser",
    state: stepState(at === 1, at > 1 || !!state.nodePubkey, failed("wallet")),
    detail: state.nodePubkey ? (
      <Hash value={state.nodePubkey} label="Node key" chars={6} />
    ) : at === 1 && !failed("wallet") ? (
      event.fiberMode === "sim" ? "Starting the simulated node" : "Confirm the passkey prompt. Starting the Fiber node in this page."
    ) : undefined,
  };

  const steps = [walletStep];
  const stable = isStablecoin(event.bondAsset) ? ASSETS[event.bondAsset!] : null;
  const gift = node?.stablecoinGift;
  // A wallet set up for CKB before opens its first stablecoin channel here (after a top-up).
  const openingNew = state.reusedWallet && !!state.channelState && state.channelState !== "ChannelReady";
  // For such a top-up the wallet is already "funded"; the channel step waits until the new funds land.
  const funded = openingNew ? state.channelState !== "WaitingForFunds" : nodeFunded;
  // A browser that already has a wallet usually reuses its channel: add the funding and channel
  // steps only once the server says they are needed, so the list does not shrink mid-setup.
  const stepsUnknown = hasWallet && !state.guestNode && state.phase !== "error";
  if ((!state.reusedWallet && !stepsUnknown) || openingNew) {
    steps.push({
      label: stable ? `Adding ${stable.symbol} and ${assetWords} from Vowd` : `Adding ${assetWords} from Vowd`,
      state: stepState(at === 2 || (openingNew && !funded), (at > 2 && !openingNew) || funded, failed("funding")),
      detail: (
        <div className="flex flex-col items-start gap-1">
          {isMainnetSite ? <MockLabel prefix="Sponsored">CKB from Vowd&apos;s treasury</MockLabel> : <MockLabel>test CKB from Vowd&apos;s treasury</MockLabel>}
          <StablecoinLabel asset={event.bondAsset} />
          {node &&
            (event.fiberMode === "sim" ? (
              <span>The simulated wallet starts with test CKB in its channel.</span>
            ) : (
              <span>
                {stable && gift
                  ? gift.state === "committed"
                    ? `${formatBond(gift.amount, gift.asset)} and ${formatCkb(node.giftShannons)} arrived`
                    : `Sending ${formatBond(gift.amount, gift.asset)} and ${formatCkb(node.giftShannons)} to your wallet`
                  : funded
                    ? `${formatCkb(node.giftShannons)} arrived`
                    : `Sending ${formatCkb(node.giftShannons)} to your wallet`}
                {!funded && <span className="ml-2 rounded border border-line bg-sunken px-1.5 py-px font-mono text-[12px] text-ink-2">{openingNew ? "WaitingForFunds" : node.state}</span>}
              </span>
            ))}
          {node?.fundingTxHash && <Hash value={node.fundingTxHash} label="Funding tx" chars={6} />}
        </div>
      ),
    });
    steps.push({
      label: "Opening your channel",
      state: stepState(at === 3, at > 3, failed("channel")),
      detail:
        at >= 3 || state.channelState ? (
          <div className="flex flex-col items-start gap-0.5">
            <span>
              {stable && event.guestChannelStablecoin ? formatBond(event.guestChannelStablecoin, stable.id) : `${event.guestChannelCkb.toLocaleString("en-US")} CKB`} private channel to Vowd&apos;s hub
            </span>
            {state.channelState && (
              <span className="flex flex-wrap items-center gap-x-2">
                {state.channelState !== "ChannelReady" && <span>{channelStateLabel(state.channelState)}</span>}
                <span className="rounded border border-line bg-sunken px-1.5 py-px font-mono text-[12px] text-ink-2">{state.channelState}</span>
              </span>
            )}
            {state.channelId && <Hash value={state.channelId} label="Channel" chars={6} />}
          </div>
        ) : undefined,
    });
  }
  steps.push({
    label: "Ready",
    state: stepState(false, at >= 4, false),
    detail: at >= 4 ? (stable ? `Your ${stable.symbol} channel to Vowd's hub is open.` : state.reusedWallet ? "Same channel as your last hold." : "Your channel is open.") : undefined,
  });
  return <Steps steps={steps} />;
}

function LockCard({
  state,
  ticket,
  bond,
  held,
  opensAt,
  onTryAgain,
}: {
  state: HoldFlowState;
  ticket: TicketDto;
  bond: string;
  held: boolean;
  opensAt: number;
  onTryAgain: () => void;
}) {
  const now = useNow(1000);
  const hold = ticket.hold && (!state.paymentHash || ticket.hold.paymentHash === state.paymentHash) ? ticket.hold : null;
  const paymentHash = state.paymentHash ?? hold?.paymentHash ?? null;
  const invoiceStatus = held ? (hold?.invoiceStatus ?? "Received") : (hold?.invoiceStatus ?? state.invoiceStatus);
  const stage = held ? "done" : securingStage(state.sentAt, now);
  const lockError = state.phase === "error" && state.error?.phase === "locking" ? state.error : null;

  return (
    <Panel title="Hold invoice" aside={<Chip tone={held ? "held" : "neutral"}>{held ? "Held" : "Securing"}</Chip>} bodyClassName="flex flex-col gap-4">
      <div>
        <h3 className="text-[17px] font-semibold tracking-tight text-ink">Holding {bond} for your seat</h3>
        <p className="mt-0.5 text-[13px] text-ink-3">
          {held ? "Locked in your own channel. Nothing has moved." : state.phase === "locking" ? "Checking the route, then sending the hold." : "Waiting for the receiving node to confirm."}
        </p>
      </div>

      {paymentHash ? (
        <Hash value={paymentHash} label="Payment hash" chars={8} />
      ) : (
        <span className="flex items-center">
          <span aria-hidden="true" className="h-4 w-64 max-w-full animate-pulse rounded bg-sunken" />
          <span className="sr-only">Waiting for the payment hash</span>
        </span>
      )}

      <div>
        <p className="label-mono text-ink-3">Receiving node&apos;s invoice</p>
        <ol className="mt-2 flex items-center gap-2" aria-label="Invoice status">
          {(["Open", "Received"] as const).map((s, i) => {
            const reached = s === "Open" ? !!invoiceStatus : invoiceStatus === "Received" || invoiceStatus === "Paid" || held;
            const current = invoiceStatus === s || (s === "Received" && held);
            return (
              <li key={s} className="flex items-center gap-2">
                {i > 0 && <span aria-hidden="true" className={cx("h-px w-8", reached ? "bg-released" : "bg-line-strong")} />}
                <span
                  aria-current={current ? "step" : undefined}
                  className={cx(
                    "rounded-md border px-2.5 py-0.5 font-mono text-[12px]",
                    reached ? (s === "Received" ? "border-released/30 bg-released-bg text-released" : "border-accent/30 bg-accent-soft text-accent") : "border-line bg-sunken text-ink-3",
                  )}
                >
                  {s}
                </span>
              </li>
            );
          })}
        </ol>
        {hold?.statusSource && (
          <p className="mt-2 text-[12px] text-ink-3">
            From <span className="font-mono">{hold.statusSource}</span>
          </p>
        )}
      </div>

      {!held && stage === "still" && <Notice tone="warn" title="Still securing your seat">The hold is on its way through the hub. Keep this tab open.</Notice>}
      {!held && stage === "try_again" && (
        <Notice tone="warn" title="This is taking longer than it should">
          <p>Vowd cancels a stuck attempt by itself, so trying again never holds twice.</p>
          <Button size="sm" className="mt-2" onClick={onTryAgain}>
            Try again
          </Button>
        </Notice>
      )}
      {lockError && <ProblemCard code={lockError.code} message={lockError.message} onRetry={onTryAgain} opensAt={opensAt} />}
    </Panel>
  );
}
