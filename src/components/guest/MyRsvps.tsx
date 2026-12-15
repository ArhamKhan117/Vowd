"use client";
// My RSVPs: every ticket this browser holds (IndexedDB), each with its status from the server,
// and what the wallet in this browser has locked. Nothing starts the Fiber node or asks for a
// passkey on load: the wallet panel opens only when the guest asks for it.
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { Bracketed, Button, ButtonLink, Chip, DataList, Hash, MockLabel, Notice, Panel, Spinner } from "@/components/ui";
import { ApiClientError, api } from "@/lib/client/api";
import { channelHeldBackCkb } from "@/lib/client/channels";
import { toFlowError, type FlowError } from "@/lib/client/hold-flow";
import { isMainnetSite } from "@/lib/client/network";
import { holdIsLive, statusView } from "@/lib/client/ticket-status";
import { guestStorage, type StoredTicket, type WalletRecord } from "@/lib/client/ticket-store";
import { browserHasWallet, savedCredentialKind, startWallet, walletInfoFromEvent } from "@/lib/client/wallet";
import type { PublicEventDto, TicketDto } from "@/lib/shared/api";
import { formatBond, type AssetId } from "@/lib/shared/assets";
import { EventTimeText } from "./EventFacts";
import { ProblemCard } from "./GuestProblem";
import { useRunningWallet, useServerNow } from "./hooks";
import { WalletPanel, useChannelInfo, type ChannelSnapshot } from "./WalletPanel";

type Row = { stored: StoredTicket; ticket: { status: "loading" } | { status: "ready"; data: TicketDto } | { status: "error"; gone: boolean } };

/** One request per ticket, a few at a time: no live streams here, so a long list stays cheap. */
async function loadTickets(stored: StoredTicket[], signal: AbortSignal, onRow: (rsvpId: string, row: Row["ticket"]) => void): Promise<void> {
  const queue = [...stored];
  const worker = async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      try {
        const data = await api.getTicket(s.rsvpId, s.rsvpSecret, signal);
        if (!signal.aborted) onRow(s.rsvpId, { status: "ready", data });
      } catch (err) {
        if (!signal.aborted) onRow(s.rsvpId, { status: "error", gone: err instanceof ApiClientError && (err.status === 404 || err.status === 403) });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, stored.length) }, worker));
}

function holdTotal(t: TicketDto): bigint {
  if (t.holdParts.length > 1) return t.holdParts.reduce((sum, h) => sum + BigInt(h.amountShannons), 0n);
  return t.hold ? BigInt(t.hold.amountShannons) : 0n;
}

export function MyRsvps() {
  const [stored, setStored] = useState<{ status: "loading" } | { status: "ready"; tickets: StoredTicket[]; wallets: WalletRecord[] } | { status: "error" }>({ status: "loading" });
  const [rows, setRows] = useState<Record<string, Row["ticket"]>>({});
  const [n, setN] = useState(0);

  useEffect(() => {
    let live = true;
    const s = guestStorage();
    Promise.all([s.tickets.all(), s.wallets.all()])
      .then(([tickets, wallets]) => live && setStored({ status: "ready", tickets: tickets.sort((a, b) => b.createdAt - a.createdAt), wallets }))
      .catch(() => live && setStored({ status: "error" }));
    return () => {
      live = false;
    };
  }, []);

  const tickets = stored.status === "ready" ? stored.tickets : null;
  useEffect(() => {
    if (!tickets?.length) return;
    const ac = new AbortController();
    void loadTickets(tickets, ac.signal, (id, row) => setRows((prev) => ({ ...prev, [id]: row })));
    return () => ac.abort();
  }, [tickets, n]);

  // A retry reads every ticket again; rows show "loading" until each answers.
  const retry = () => {
    setRows({});
    setN((x) => x + 1);
  };
  const now = useServerNow(60_000);
  const all: Row[] = useMemo(() => (tickets ?? []).map((s) => ({ stored: s, ticket: rows[s.rsvpId] ?? { status: "loading" } })), [tickets, rows]);
  // Coming up: not yet over (or not read yet), soonest first. Past: most recent first.
  const upcoming = all
    .filter((r) => r.ticket.status !== "ready" || r.ticket.data.endsAt > now)
    .sort((a, b) => (a.ticket.status === "ready" ? a.ticket.data.startsAt : Infinity) - (b.ticket.status === "ready" ? b.ticket.data.startsAt : Infinity));
  const past = all.filter((r) => r.ticket.status === "ready" && r.ticket.data.endsAt <= now).sort((a, b) => ticketOf(b)!.startsAt - ticketOf(a)!.startsAt);

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-3">
        <Bracketed className="text-accent">This browser</Bracketed>
        <h1 className="text-[30px] font-semibold leading-tight tracking-tight text-ink sm:text-[38px]">My RSVPs and bonds</h1>
        <p className="max-w-2xl text-[15.5px] leading-relaxed text-ink-2">
          Every ticket this browser holds, with its status and the hold behind it. A hold stays in your own channel: it is released when you check in, and kept only if you do not show.
        </p>
      </header>

      {stored.status === "loading" ? (
        <MeSkeleton />
      ) : stored.status === "error" ? (
        <Notice tone="error" title="Could not read this browser's tickets">
          This browser&apos;s storage is blocked, for example by a private window or another Vowd tab upgrading it. Close other Vowd tabs and reload.
        </Notice>
      ) : stored.tickets.length === 0 ? (
        <EmptyState hasWallet={stored.wallets.length > 0} />
      ) : (
        <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,1fr)_380px] lg:gap-8">
          <div className="flex min-w-0 flex-col gap-6">
            <TicketList title="Coming up" rows={upcoming} empty="Nothing coming up. Past tickets are below." onRetry={retry} />
            {past.length > 0 && <TicketList title="Past" rows={past} onRetry={retry} />}
            <TicketsLiveHere />
          </div>
          <aside className="flex flex-col gap-4 lg:sticky lg:top-6">
            <WalletSummary rows={all} wallets={stored.wallets} />
          </aside>
        </div>
      )}
    </div>
  );
}

function ticketOf(r: Row): TicketDto | null {
  return r.ticket.status === "ready" ? r.ticket.data : null;
}

function TicketList({ title, rows, empty, onRetry }: { title: string; rows: Row[]; empty?: string; onRetry: () => void }) {
  return (
    <Panel title={title} aside={<span className="tabular font-mono text-[12px] text-ink-3">{rows.length}</span>} flush>
      {rows.length === 0 ? (
        <p className="px-4 py-5 text-[14px] text-ink-3 sm:px-5">{empty}</p>
      ) : (
        <ul className="divide-y divide-line">
          {rows.map((r) => (
            <TicketRow key={r.stored.rsvpId} row={r} onRetry={onRetry} />
          ))}
        </ul>
      )}
    </Panel>
  );
}

function TicketRow({ row, onRetry }: { row: Row; onRetry: () => void }) {
  const href = `/t/${row.stored.rsvpId}`;
  const t = row.ticket;
  if (t.status !== "ready") {
    return (
      <li className="relative flex flex-col gap-2 px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-5">
        <div className="min-w-0">
          <p className="font-mono text-[12px] tracking-[0.12em] text-ink-3">{row.stored.ticketId ?? "Ticket"}</p>
          <Link href={href} className="mt-1 block text-[16px] font-semibold text-ink underline-offset-4 after:absolute after:inset-0 hover:underline">
            {row.stored.eventSlug ?? "Open this ticket"}
          </Link>
          {t.status === "error" && (
            <p className="mt-1 text-[13px] text-ink-3">{t.gone ? "This ticket's link no longer opens it here." : "Could not read its status. Check your connection."}</p>
          )}
        </div>
        {t.status === "loading" ? (
          <span className="inline-flex items-center gap-2 font-mono text-[12px] text-ink-3">
            <Spinner className="h-3.5 w-3.5" />
            Reading status
          </span>
        ) : (
          !t.gone && (
            <Button variant="secondary" size="sm" onClick={onRetry} className="relative z-10 self-start sm:self-auto">
              Retry
            </Button>
          )
        )}
      </li>
    );
  }
  const d = t.data;
  const view = statusView(d);
  const total = holdTotal(d);
  const bond = d.bondWaived ? "Bond waived" : total > 0n ? formatBond(total, d.bondAsset) : "No hold";
  const live = !!d.hold && holdIsLive(d.status);
  return (
    <li className="relative flex flex-col gap-3 px-4 py-4 transition-colors hover:bg-sunken/50 sm:flex-row sm:items-center sm:justify-between sm:gap-6 sm:px-5">
      <div className="min-w-0">
        <p className="font-mono text-[12px] tracking-[0.12em] text-ink-3">{d.ticketId}</p>
        <Link href={href} className="mt-1 block text-[16px] font-semibold leading-snug text-ink underline-offset-4 [overflow-wrap:anywhere] after:absolute after:inset-0 hover:underline">
          {d.eventTitle}
        </Link>
        <p className="mt-1 text-[13px] text-ink-2">
          <EventTimeText startsAt={d.startsAt} endsAt={d.endsAt} timezone={d.timezone} />
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 sm:flex-col sm:items-end">
        <Chip tone={view.tone}>{view.chip}</Chip>
        <span className="tabular font-mono text-[13px] text-ink-2">
          {bond}
          {live && <span className="text-held"> locked</span>}
        </span>
      </div>
    </li>
  );
}

function TicketsLiveHere() {
  return (
    <p className="rounded-[var(--radius-card)] border border-dashed border-line-strong px-4 py-3 text-[13.5px] leading-relaxed text-ink-3">
      Tickets live in the browser that made them. On another device, open the link in your confirmation email: it opens that ticket there. A hold made elsewhere still resolves on its own.
    </p>
  );
}

function EmptyState({ hasWallet }: { hasWallet: boolean }) {
  return (
    <div className="flex flex-col gap-4">
      <div className="bg-grid rounded-[var(--radius-card)] border border-line bg-surface px-5 py-12 text-center sm:py-16">
        <p className="font-mono text-[13px] text-ink-3">0 tickets</p>
        <h2 className="mt-2 text-[21px] font-semibold tracking-tight text-ink">No tickets in this browser yet</h2>
        <p className="mx-auto mt-2 max-w-md text-[15px] leading-relaxed text-ink-2">
          Reserve a seat at an event and its ticket shows up here, with the hold behind it.
          {hasWallet ? " Your wallet is still in this browser for the next one." : " No wallet to install and no faucet: Vowd sets one up the first time you hold a seat."}
        </p>
        <ButtonLink href="/#events" className="mt-6">
          Find an event
        </ButtonLink>
      </div>
      <TicketsLiveHere />
    </div>
  );
}

function MeSkeleton() {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,1fr)_380px]" role="status" aria-busy="true" aria-label="Loading your tickets">
      <div className="h-[280px] animate-pulse rounded-[var(--radius-card)] bg-sunken" />
      <div className="h-[220px] animate-pulse rounded-[var(--radius-card)] bg-sunken" />
    </div>
  );
}

/** Locked amounts per asset, from the tickets' live holds. */
function lockedByAsset(rows: Row[]): { asset: AssetId; amount: bigint; count: number }[] {
  const m = new Map<AssetId, { amount: bigint; count: number }>();
  for (const r of rows) {
    const t = ticketOf(r);
    if (!t || !t.hold || !holdIsLive(t.status)) continue;
    const a = t.bondAsset ?? "ckb";
    const cur = m.get(a) ?? { amount: 0n, count: 0 };
    m.set(a, { amount: cur.amount + holdTotal(t), count: cur.count + 1 });
  }
  return [...m].map(([asset, v]) => ({ asset, ...v }));
}

function WalletSummary({ rows, wallets }: { rows: Row[]; wallets: WalletRecord[] }) {
  const running = useRunningWallet();
  // Reads the channel only when the wallet already runs in this tab (no prompt, no node start).
  const channel = useChannelInfo(running?.wallet ?? null, true);
  const [open, setOpen] = useState(false);
  const locked = lockedByAsset(rows);
  const reading = rows.some((r) => r.ticket.status === "loading");
  // The wallet this site uses: a simulated one on a sim server, else the browser node.
  const record = wallets.find((w) => w.id === "fiber") ?? wallets[0] ?? null;
  // A browser can hold CKB and stablecoin tickets, each on its own channel. The tab's wallet
  // reads one channel, so spendable is shown only when every ticket uses the same asset.
  const assets = new Set(rows.map(ticketOf).filter((t): t is TicketDto => !!t).map((t) => t.bondAsset ?? "ckb"));
  const asset: AssetId = assets.size === 1 ? [...assets][0]! : "ckb";
  const mixed = assets.size > 1;

  if (!record && !running) {
    return (
      <Panel title="Wallet">
        <p className="text-[14px] leading-relaxed text-ink-2">
          No wallet in this browser. Holds made in another browser still resolve on their own: released at check-in, kept only if you miss the event, otherwise returned automatically.
        </p>
      </Panel>
    );
  }

  return (
    <>
      <Panel title="Wallet" aside={record?.id === "sim" ? <Chip tone="sim">SIMULATED</Chip> : isMainnetSite ? null : <MockLabel>test CKB</MockLabel>} bodyClassName="flex flex-col gap-4">
        <div className="grid grid-cols-2 gap-3">
          <div className="rounded-lg border border-held/30 bg-held-bg px-3 py-2.5">
            <p className="label-mono text-held">Locked</p>
            <p className="tabular mt-1 font-mono text-[18px] font-semibold text-ink">
              {reading && locked.length === 0 ? <Spinner className="h-4 w-4 text-ink-3" /> : locked.length === 0 ? formatBond(0n) : locked.map((l) => formatBond(l.amount, l.asset)).join(" + ")}
            </p>
            <p className="mt-0.5 text-[12px] text-ink-3">
              {locked.reduce((sum, l) => sum + l.count, 0)} {locked.reduce((sum, l) => sum + l.count, 0) === 1 ? "hold" : "holds"} in your channel
            </p>
          </div>
          <div className="rounded-lg border border-line bg-sunken px-3 py-2.5">
            <p className="label-mono text-ink-3">Spendable</p>
            <SpendableValue running={!!running && !mixed} snap={channel.snap} asset={asset} mixed={mixed} />
          </div>
        </div>
        <ul className="flex flex-col gap-2 text-[13.5px] leading-relaxed text-ink-2">
          <li>
            <span className="font-medium text-ink">Locked</span> is the bond behind each live hold. It never leaves your channel unless you miss the event.
          </li>
          <li>
            <span className="font-medium text-ink">Spendable</span> is the rest of your side of the channel, free for your next hold.
          </li>
          <li>
            {mixed ? "Each channel also sets aside" : "The channel also sets aside"} <span className="tabular font-medium text-ink">{formatBond(channelHeldBackCkb(asset), "ckb")}</span>
            {mixed ? " (181 CKB for a stablecoin channel)" : ""}, returned when it closes.
          </li>
        </ul>
        {record && (
          <DataList
            cols={1}
            className="border-t border-line pt-4"
            items={[
              { label: "Node public key", value: <Hash value={record.nodePubkey} chars={10} /> },
              ...(record.ckbAddress ? [{ label: "CKB address", value: <Hash value={record.ckbAddress} chars={10} /> }] : []),
              ...(record.channelId ? [{ label: "Channel", value: <Hash value={record.channelId} chars={10} /> }] : []),
            ]}
          />
        )}
        {!open && (
          <div className="flex flex-col items-start gap-1.5 border-t border-line pt-4">
            <Button variant="secondary" onClick={() => setOpen(true)}>
              {running ? "Show my wallet" : "Open my wallet"}
            </Button>
            <p className="text-[12.5px] text-ink-3">{running
                ? "Your wallet is already unlocked in this tab."
                : record?.id === "sim"
                  ? "Read your channel live from the simulated wallet."
                  : "Read your channel live. Unlocking asks for your passkey."}</p>
          </div>
        )}
      </Panel>
      {open && <LiveWallet rows={rows} channel={channel} />}
    </>
  );
}

/** Spendable is only known from the channel itself: shown once the wallet runs in this tab. */
function SpendableValue({ running, snap, asset, mixed }: { running: boolean; snap: ChannelSnapshot | null; asset: AssetId; mixed: boolean }) {
  if (!running) {
    return (
      <>
        <p className="mt-1 font-mono text-[18px] font-semibold text-ink-3">--</p>
        <p className="mt-0.5 text-[12px] text-ink-3">{mixed ? "One channel per asset: open your wallet" : "Unlock to read"}</p>
      </>
    );
  }
  return (
    <>
      <p className="tabular mt-1 font-mono text-[18px] font-semibold text-ink">{snap ? formatBond(snap.info.localBalance, asset) : <Spinner className="h-4 w-4 text-ink-3" />}</p>
      <p className="mt-0.5 text-[12px] text-ink-3">Read from your channel</p>
    </>
  );
}

/**
 * The full wallet panel, opened on request. Unlocking needs an event's network details, so the
 * event of the newest ticket with a live hold (else the newest ticket) is fetched first.
 */
function LiveWallet({ rows, channel }: { rows: Row[]; channel: { snap: ChannelSnapshot | null; error: string | null } }) {
  const pick = rows.map(ticketOf).filter((t): t is TicketDto => !!t);
  const source = pick.find((t) => !!t.hold && holdIsLive(t.status)) ?? pick[0] ?? null;
  const slug = source?.eventSlug ?? rows.find((r) => r.stored.eventSlug)?.stored.eventSlug ?? null;
  const [ev, setEv] = useState<{ status: "loading" } | { status: "ready"; data: PublicEventDto } | { status: "error" }>({ status: "loading" });
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!slug) return;
    const ac = new AbortController();
    api
      .getEvent(slug, ac.signal)
      .then((data) => setEv({ status: "ready", data }))
      .catch(() => !ac.signal.aborted && setEv({ status: "error" }));
    return () => ac.abort();
  }, [slug, n]);

  const running = useRunningWallet();
  const [unlocking, setUnlocking] = useState(false);
  const [err, setErr] = useState<FlowError | null>(null);

  if (!slug || ev.status === "error") {
    return <ProblemCard code="network" onRetry={slug ? () => setN((x) => x + 1) : undefined} />;
  }
  if (ev.status === "loading") return <div className="h-[72px] animate-pulse rounded-[var(--radius-card)] bg-sunken" role="status" aria-busy="true" aria-label="Loading your wallet" />;
  const e = ev.data;
  const kind = e.fiberMode === "sim" ? "sim" : "fiber";
  const unlock = async (password?: string) => {
    setUnlocking(true);
    setErr(null);
    try {
      await startWallet(walletInfoFromEvent(e), password ? { kind: "password", password } : undefined);
    } catch (error) {
      setErr(toFlowError(error, "wallet"));
    } finally {
      setUnlocking(false);
    }
  };
  return (
    <>
      <WalletPanel
        kind={kind}
        identity={running?.identity ?? null}
        snap={channel.snap}
        error={channel.error}
        bondShannons={e.bondShannons}
        bondAsset={e.bondAsset}
        canUnlock={browserHasWallet(e.fiberMode)}
        unlocking={unlocking}
        onUnlock={(password) => void unlock(password)}
        defaultOpen
        passwordWallet={kind === "fiber" && savedCredentialKind() === "password"}
      />
      {err && <ProblemCard code={err.code} message={err.message} onRetry={() => void unlock()} />}
    </>
  );
}
