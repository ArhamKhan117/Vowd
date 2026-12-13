"use client";
// H5: the event dashboard. The top bar carries the event's title; under it a compact head (status,
// when and where, terms, the page's actions), then notices, every count in one figure grid, the
// host's actions and node health, the guests with their live holds (payment hash, TLC expiry,
// guard time), and H4 sharing and door links once the event is published.
import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useConsoleTitle } from "@/components/shell/host-shell";
import { Button, ButtonLink, Chip, Field, Hash, MockLabel, Notice, cx, useNow } from "@/components/ui";
import type { DashboardDto, DashboardHoldRow, HostEventDto } from "@/lib/shared/api";
import { MAX_EVENT_DURATION_MS } from "@/lib/shared/timing";
import { formatBond } from "@/lib/shared/assets";
import { ApiClientError, hostApi } from "./api";
import { ErrorBlock, LoadingBlock, type Column } from "./blocks";
import { ConfirmDialog, Dialog } from "./dialog";
import { LumaPanel } from "./luma-panel";
import { Icon } from "./icon";
import { DataTable, RequestsPanel } from "./requests-panel";
import { QuorumNotice } from "./rules-notice";
import { SeriesPanel } from "./series-panel";
import { SharePanel } from "./share-panel";
import { useHostSession } from "./session";
import { checkinMethodLabel, eventStatusLabel, holdStateLabel, ticketStatusLabel } from "./status";
import { formatClock, formatEventRange, formatInZone, formatRelative, utcToWallTime, wallTimeToUtc } from "./time";
import { useResource } from "./use-resource";

type Live = "connecting" | "live" | "reconnecting";

const RESOLVED = new Set(["cancelled", "settled", "failed"]);
// A restart notice is worth showing on an event for a day; after that it is history (admin console).
const RECONCILE_NOTICE_MS = 24 * 60 * 60 * 1000;

function isDashboard(v: unknown): v is DashboardDto {
  return !!v && typeof v === "object" && "counts" in v && "rows" in v && "event" in v;
}

/** Live updates over SSE. A full dashboard payload replaces the data; any other message triggers a refetch. */
function useLiveDashboard(eventId: string, onData: (d: DashboardDto) => void, onPing: () => void): Live {
  const [live, setLive] = useState<Live>("connecting");
  const handlers = useRef({ onData, onPing });
  useEffect(() => {
    handlers.current = { onData, onPing };
  });
  useEffect(() => {
    if (typeof EventSource === "undefined") return;
    const es = new EventSource(hostApi.streamUrl(eventId));
    let pingTimer: ReturnType<typeof setTimeout> | null = null;
    const ping = () => {
      if (pingTimer) clearTimeout(pingTimer);
      pingTimer = setTimeout(() => handlers.current.onPing(), 250);
    };
    const onMessage = (e: MessageEvent<string>) => {
      try {
        const payload = JSON.parse(e.data) as unknown;
        const inner = payload && typeof payload === "object" && "dashboard" in payload ? (payload as { dashboard: unknown }).dashboard : payload;
        if (isDashboard(inner)) return handlers.current.onData(inner);
      } catch {
        // Not JSON: a bare "changed" ping.
      }
      ping();
    };
    es.onopen = () => setLive("live");
    // EventSource reconnects on its own; polling covers the gap meanwhile.
    es.onerror = () => setLive("reconnecting");
    es.onmessage = onMessage;
    es.addEventListener("dashboard", onMessage as EventListener);
    es.addEventListener("changed", onMessage as EventListener);
    return () => {
      if (pingTimer) clearTimeout(pingTimer);
      es.close();
    };
  }, [eventId]);
  return live;
}

export function EventDashboard({ eventId, justPublished = false }: { eventId: string; justPublished?: boolean }) {
  const dash = useResource(`dashboard:${eventId}`, (signal) => hostApi.dashboard(eventId, signal));
  const live = useLiveDashboard(eventId, dash.mutate, dash.refresh);

  // While the stream is down, fall back to polling so the numbers never go stale silently.
  const refresh = dash.refresh;
  useEffect(() => {
    if (live === "live") return;
    const t = setInterval(refresh, 15_000);
    return () => clearInterval(t);
  }, [live, refresh]);

  if (dash.status === "error" && !dash.data) {
    return <ErrorBlock title={dash.error.status === 404 ? "Event not found" : "Could not load the dashboard"} error={dash.error} onRetry={dash.refresh} />;
  }
  if (!dash.data) return <LoadingBlock label="Loading the dashboard" />;
  return <DashboardView data={dash.data} live={live} refresh={dash.refresh} justPublished={justPublished} staleError={dash.status === "error" ? dash.error : null} />;
}

function DashboardView({ data, live, refresh, justPublished, staleError }: { data: DashboardDto; live: Live; refresh: () => void; justPublished: boolean; staleError: ApiClientError | null }) {
  const ev = data.event;
  const now = useNow(30_000);
  const isDraft = ev.status === "draft";
  const isCancelled = ev.status === "cancelled";
  const publish = usePublish(ev.id, refresh);
  // The top bar carries the event's title as the page heading, so the page never repeats it.
  useConsoleTitle(ev.title);

  return (
    <div className="wrap" style={{ maxWidth: 1280 }}>
      <EventHead event={ev} live={live} now={now} publish={publish} />

      <div className="grid gap-4">
        <Banners data={data} justPublished={justPublished} staleError={staleError} />

        <QuorumNotice event={ev} />

        {isDraft && <DraftNotice canPublish={publish.canPublish} error={publish.error} />}

        <Counts data={data} />

        {/* A draft has no actions yet, so Repeat takes their place beside the nodes. */}
        <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          {isDraft ? <SeriesPanel data={data} onChanged={refresh} /> : <ActionsPanel data={data} now={now} onChanged={refresh} />}
          <NodesPanel nodes={data.nodes} />
        </div>

        {ev.approval !== null && !isDraft && !isCancelled && <RequestsPanel rows={data.rows} event={ev} now={now} onChanged={refresh} />}

        <GuestsTable rows={data.rows} event={ev} now={now} onChanged={refresh} />

        {!isDraft && !isCancelled && <SeriesPanel data={data} onChanged={refresh} />}

        {!isDraft && !isCancelled && <SharePanel event={ev} />}

        {!isDraft && <LumaPanel event={ev} vowdKey={JSON.stringify(data.counts)} />}
      </div>
    </div>
  );
}

interface Publish {
  run: () => void;
  busy: boolean;
  error: string | null;
  canPublish: boolean;
}

/** Publishing a draft: the head carries the button, the draft notice shows why it may be off. */
function usePublish(eventId: string, onPublished: () => void): Publish {
  const { host, csrf } = useHostSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = () => {
    setBusy(true);
    setError(null);
    hostApi.publishEvent(eventId, csrf).then(
      () => {
        setBusy(false);
        onPublished();
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof ApiClientError ? err.message : "Could not publish. Please try again.");
      },
    );
  };
  return { run, busy, error, canPublish: !!host.mode };
}

/**
 * The compact head under the top bar: status, receiving node and live state; when and where; the
 * event's terms in one line; and the page's actions on the right.
 */
function EventHead({ event: ev, live, now, publish }: { event: HostEventDto; live: Live; now: number; publish: Publish }) {
  const status = eventStatusLabel(ev.status);
  const isDraft = ev.status === "draft";
  const isPublished = ev.status === "published";
  const id = encodeURIComponent(ev.id);
  const terms = [
    `${formatBond(ev.bondShannons, ev.bondAsset)} bond`,
    `free release until ${formatInZone(ev.releaseCutoffAt, ev.timezone)}`,
    `${ev.graceMinutes} min grace`,
    ev.doorsCloseAt !== null ? `doors close ${formatClock(ev.doorsCloseAt, ev.timezone)}` : null,
    ev.lateShare !== null ? `late arrivals forfeit ${ev.lateShare.pct}%` : null,
    ev.approval !== null ? "you approve each guest" : null,
    ev.trustedWaiver !== null ? "no bond for a good record" : null,
  ].filter((t): t is string => t !== null);
  const happening = isPublished && now >= ev.startsAt && now < ev.endsAt;
  return (
    <section aria-label="Event" className="mb-5 grid gap-4 border-b border-line pb-5 lg:grid-cols-[minmax(0,1fr)_auto] lg:items-start">
      <div className="grid min-w-0 gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <Chip tone={status.tone}>{status.label}</Chip>
          {happening && <Chip tone="accent">Happening now</Chip>}
          <ReceiverLabel event={ev} />
          <LiveUpdates live={live} />
        </div>
        <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[15px] text-ink">
          <span className="inline-flex items-center gap-2 font-[560]">
            <Icon name="calendar" className="text-ink-3" />
            {formatEventRange(ev.startsAt, ev.endsAt, ev.timezone)}
          </span>
          <span className="inline-flex min-w-0 items-center gap-2 text-ink-2">
            <Icon name={ev.kind === "online" ? "phone" : "home"} className="shrink-0 text-ink-3" />
            <span className="min-w-0 break-words">{ev.kind === "online" ? "Online" : ev.place}</span>
          </span>
        </p>
        {/* The "/" ends each item rather than starting the next, so a wrap never opens a line with it. */}
        <ul className="flex flex-wrap gap-x-2.5 gap-y-1 font-mono text-[12px] text-ink-3 [&>li:not(:last-child)]:after:ml-2.5 [&>li:not(:last-child)]:after:text-line-strong [&>li:not(:last-child)]:after:content-['/']">
          {terms.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>
      </div>
      <div className="flex flex-wrap items-center gap-2 lg:justify-end">
        {ev.status !== "cancelled" && (
          <ButtonLink href={`/host/events/${id}/edit`} variant="secondary">
            Edit
          </ButtonLink>
        )}
        {!isDraft && (
          <ButtonLink href={`/e/${encodeURIComponent(ev.slug)}`} variant="secondary">
            Guest page <Icon name="external" className="text-ink-3" />
          </ButtonLink>
        )}
        {!isDraft && ev.status !== "cancelled" && (
          <ButtonLink href="#share" variant="secondary">
            Share
          </ButtonLink>
        )}
        {!isDraft && ev.status !== "cancelled" && ev.kind === "online" && (
          <ButtonLink href={`/host/events/${id}/code`} variant={happening ? "primary" : "secondary"}>
            <Icon name="qr" /> Show online code
          </ButtonLink>
        )}
        {isPublished && ev.kind !== "online" && (
          <ButtonLink href={`/host/door?event=${id}`} variant={happening ? "primary" : "secondary"}>
            <Icon name="door" /> Door check
          </ButtonLink>
        )}
        {isDraft && (
          <Button onClick={publish.run} loading={publish.busy} disabled={!publish.canPublish}>
            Publish
          </Button>
        )}
      </div>
    </section>
  );
}

interface CountFigure {
  label: string;
  value: number;
  sub?: string;
  color?: string;
}

/** Every count of the event in one figure grid, the four that matter most first. */
function Counts({ data }: { data: DashboardDto }) {
  const ev = data.event;
  const c = data.counts;
  const figures: CountFigure[] = [
    { label: "RSVPs", value: c.rsvps, sub: `${ev.seatsHeld} of ${ev.capacity} seats taken` },
    { label: "Held", value: c.held, sub: "live holds right now", color: c.held > 0 ? "var(--warn)" : undefined },
    { label: "Checked in", value: c.checkedIn, sub: c.admittedLate > 0 ? `+ ${c.admittedLate} admitted late` : "released at the door", color: c.checkedIn > 0 ? "var(--ok)" : undefined },
    { label: "Kept", value: c.kept, sub: "holds kept after the end", color: c.kept > 0 ? "var(--bad)" : undefined },
    { label: "Released", value: c.released, sub: "before the cutoff" },
    { label: "No-shows", value: c.noShows },
    { label: "Returned", value: c.returned },
    { label: "Waitlisted", value: c.waitlisted },
    ...(ev.approval !== null ? [{ label: "Requests", value: c.requests, sub: "waiting for your answer" }] : []),
    ...(ev.trustedWaiver !== null || c.waived > 0 ? [{ label: "Bond waived", value: c.waived, sub: "trusted guests" }] : []),
  ];
  const cols = figures.length > 8 ? 5 : 4;
  return (
    <section aria-label="Counts" className="stats shadow-[var(--ui-shadow-sm)]" style={{ "--stats-cols": cols } as CSSProperties}>
      {figures.map((f) => (
        <div key={f.label} className="stat">
          <span className="value" style={f.color ? { color: f.color } : undefined}>
            {f.value}
          </span>
          <span className="label">{f.label}</span>
          {f.sub && <span className="text-[12px] leading-snug text-ink-3">{f.sub}</span>}
        </div>
      ))}
    </section>
  );
}

/** Whether this page is following the event live. About the page's connection, not the event. */
function LiveUpdates({ live }: { live: Live }) {
  const on = live === "live";
  return (
    <span className={cx("status-dot max-w-full whitespace-normal", on ? "ok" : "warn")} role={on ? undefined : "status"}>
      <i aria-hidden="true" className="shrink-0" />
      {on ? "Live updates on" : live === "connecting" ? "Connecting to live updates" : "Live updates reconnecting; refreshing every 15 s"}
    </span>
  );
}

function ReceiverLabel({ event }: { event: HostEventDto }) {
  // Kept bonds go to a destination the host named: holds are received by that node.
  if (event.keptBondGoesTo?.kind === "destination") return <Chip tone="neutral">Received by {event.keptBondGoesTo.label}</Chip>;
  if (event.receiverLabel === "custodial_fallback") return <Chip tone="held" className="whitespace-normal! leading-snug">Received by Vowd&apos;s hub (fallback, custodial for forfeits)</Chip>;
  if (event.receiverLabel === "host_node_demo") return <MockLabel>receiving node operated by Vowd</MockLabel>;
  return <Chip tone="neutral">Received by your node</Chip>;
}

function Banners({ data, justPublished, staleError }: { data: DashboardDto; justPublished: boolean; staleError: ApiClientError | null }) {
  const ev = data.event;
  const tone = (l: string) => (l === "critical" ? "error" : l === "warn" ? "warn" : "info") as "error" | "warn" | "info";
  return (
    <div className="flex flex-col gap-3 empty:hidden">
      {staleError && (
        <Notice tone="warn" title="Showing the last numbers we had">
          {staleError.message}
        </Notice>
      )}
      {justPublished && ev.status === "published" && (
        <Notice tone="success" title="Published">
          Guests can hold seats now. Share the link below.
        </Notice>
      )}
      {ev.status === "cancelled" && (
        <Notice
          tone="info"
          title={ev.quorum?.failedAt ? `Cancelled: fewer than ${ev.quorum.min} ${ev.quorum.min === 1 ? "seat" : "seats"} were held in time` : "Event cancelled"}
        >
          Every hold was released. Nothing moved, and guests were emailed.
        </Notice>
      )}
      {data.paymentsPaused && (
        <Notice tone="warn" title="Payments paused, holds are safe">
          A node is reconnecting, so new holds wait. Holds already in place are safe and keep their deadlines.
        </Notice>
      )}
      {data.reconciliation && data.reconciliation.rebuilt > 0 && data.serverTime - data.reconciliation.at < RECONCILE_NOTICE_MS && (
        <Notice tone="info" title={`Rebuilt ${data.reconciliation.rebuilt} ${data.reconciliation.rebuilt === 1 ? "hold" : "holds"} from node state`}>
          Vowd restarted at {formatInZone(data.reconciliation.at, ev.timezone)} and re-read every live hold from the Fiber nodes before doing anything else. Nothing was lost.
        </Notice>
      )}
      {data.alarms.map((a) => (
        <Notice key={a.id} tone={tone(a.level)} title={a.level === "critical" ? "Needs attention now" : a.level === "warn" ? "Heads up" : undefined}>
          {a.message} <span className="text-[12px] opacity-80">({formatClock(a.raisedAt, ev.timezone)})</span>
        </Notice>
      ))}
    </div>
  );
}

/** The health of the nodes this event's holds live on. */
function NodesPanel({ nodes }: { nodes: DashboardDto["nodes"] }) {
  const pending = nodes.pendingTlcs;
  const near = pending !== null && pending >= nodes.tlcCap * 0.8;
  return (
    <section className="ov-panel">
      <div className="panel-head">
        <h2 className="panel-title">Nodes</h2>
      </div>
      <div className="panel-body">
        <div className="live-list" style={{ marginTop: 0 }}>
          <div>
            <span>
              <i className={nodes.hubOk ? "ok" : "bad"} /> Hub
            </span>
            <b>{nodes.hubOk ? "ok" : "unreachable"}</b>
          </div>
          <div>
            <span>
              <i className={nodes.receiverOk ? "ok" : "bad"} /> Receiver
            </span>
            <b>{nodes.receiverOk ? "ok" : "unreachable"}</b>
          </div>
          <div>
            <span>
              <i className={near ? "warn" : "low"} /> Pending holds on the channel
            </span>
            <b className={cx("tabular", near && "text-held")}>
              {pending ?? "unknown"} of {nodes.tlcCap}
            </b>
          </div>
        </div>
      </div>
    </section>
  );
}

function DraftNotice({ canPublish, error }: { canPublish: boolean; error: string | null }) {
  return (
    <Notice tone="info" title="This event is a draft">
      <p>Guests cannot see it yet. Publish when the details are right.</p>
      {!canPublish && (
        <p className="mt-1">
          Before publishing,{" "}
          <Link href="/host/settings#receiving" className="font-medium underline underline-offset-2">
            choose how you receive holds
          </Link>
          .
        </p>
      )}
      {error && (
        <p role="alert" className="mt-2 text-kept">
          {error}
        </p>
      )}
    </Notice>
  );
}

type ActionDialog = null | "cancel" | "move" | "confirm";

function ActionsPanel({ data, now, onChanged }: { data: DashboardDto; now: number; onChanged: () => void }) {
  const ev = data.event;
  const { csrf } = useHostSession();
  const [open, setOpen] = useState<ActionDialog>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelled = ev.status === "cancelled";
  const settleAt = ev.endsAt + ev.graceMinutes * 60_000;
  const started = now >= ev.startsAt;

  const run = (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    fn().then(
      () => {
        setBusy(false);
        setOpen(null);
        onChanged();
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof ApiClientError ? err.message : "That did not work. Please try again.");
      },
    );
  };
  const close = () => {
    if (busy) return;
    setOpen(null);
    setError(null);
  };

  return (
    <section className="ov-panel">
      <div className="panel-head">
        <h2 className="panel-title">Actions</h2>
      </div>
      <div className="panel-body grid gap-3">
        <div className="flex flex-wrap gap-2">
          <a href={hostApi.csvUrl(ev.id)} download className="btn btn-secondary">
            Export CSV
          </a>
          <ButtonLink href={`/log/${encodeURIComponent(ev.slug)}`} variant="secondary">
            Open attendance log
          </ButtonLink>
          {!cancelled && !ev.hostConfirmedAt && (
            <Button variant="secondary" onClick={() => setOpen("confirm")} disabled={!started} title={started ? undefined : "Available once the event has started"}>
              Confirm the event took place
            </Button>
          )}
          {!cancelled && now < ev.endsAt && (
            <Button variant="secondary" onClick={() => setOpen("move")}>
              Move event
            </Button>
          )}
          {!cancelled && now < settleAt && (
            <Button variant="danger" onClick={() => setOpen("cancel")}>
              Cancel event
            </Button>
          )}
        </div>
        {ev.hostConfirmedAt && (
          <p className="flex items-start gap-2 text-[13.5px] text-ink-2">
            <Icon name="check" className="mt-0.5 shrink-0 text-released" />
            <span>You confirmed the event took place at {formatInZone(ev.hostConfirmedAt, ev.timezone)}.</span>
          </p>
        )}
        {!ev.hostConfirmedAt && !cancelled && (
          <p className="text-[13px] leading-relaxed text-ink-3">
            Holds of guests who did not check in are kept after {formatInZone(settleAt, ev.timezone)}, but only if someone checked in or you confirm the event took place. Otherwise every hold is
            returned.
          </p>
        )}
      </div>

      <ConfirmDialog
        open={open === "cancel"}
        onClose={close}
        onConfirm={() => run(() => hostApi.cancelEvent(ev.id, csrf))}
        title="Cancel this event?"
        confirmLabel="Cancel event and release every hold"
        danger
        busy={busy}
        error={error}
      >
        <p>Every hold is released at once. Nothing moves: each guest&apos;s bond stays in their own channel. Guests are emailed that the event is off.</p>
        <p className="mt-2">This cannot be undone.</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={open === "confirm"}
        onClose={close}
        onConfirm={() => run(() => hostApi.confirmHeld(ev.id, csrf))}
        title="Confirm the event took place?"
        confirmLabel="Yes, it took place"
        busy={busy}
        error={error}
      >
        <p>
          Holds of guests who did not check in will be kept after {formatInZone(settleAt, ev.timezone)} (the end plus {ev.graceMinutes} minutes grace). Guests who checked in were already released.
        </p>
      </ConfirmDialog>

      {open === "move" && <MoveDialog event={ev} busy={busy} error={error} onClose={close} onMove={(body) => run(() => hostApi.moveEvent(ev.id, body, csrf))} now={now} />}
    </section>
  );
}

function MoveDialog({
  event,
  busy,
  error,
  onClose,
  onMove,
  now,
}: {
  event: HostEventDto;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onMove: (b: { startsAt: number; endsAt: number }) => void;
  now: number;
}) {
  const tz = event.timezone;
  const [start, setStart] = useState(() => utcToWallTime(event.startsAt, tz));
  const [end, setEnd] = useState(() => utcToWallTime(event.endsAt, tz));
  const [tried, setTried] = useState(false);
  const s = wallTimeToUtc(start, tz);
  const e = wallTimeToUtc(end, tz);
  const startErr = s === null ? "Enter a start date and time." : s <= now ? "The new start has already passed." : null;
  const endErr =
    e === null ? "Enter an end date and time." : s !== null && e <= s ? "The event must end after it starts." : s !== null && e - s > MAX_EVENT_DURATION_MS ? "Events can last up to 24 hours." : null;
  const unchanged = s === event.startsAt && e === event.endsAt;
  const submit = () => {
    setTried(true);
    if (startErr || endErr || s === null || e === null || unchanged) return;
    onMove({ startsAt: s, endsAt: e });
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title="Move event"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Keep as is
          </Button>
          <Button onClick={submit} loading={busy} disabled={unchanged}>
            Move event
          </Button>
        </>
      }
    >
      <p>Times are in {tz.replace(/_/g, " ")}. Holds whose deadline still covers the new end plus grace stay. Others are released, and those guests are asked to hold their seat again in one tap.</p>
      <p className="mt-2">Once guests hold seats, a new start must be at least 24 hours away. The free release time moves with the start and stays at least 24 hours away, so every guest can still release for free.</p>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <Field id="move-start" label="New start" type="datetime-local" value={start} onChange={(ev) => setStart(ev.target.value)} error={tried ? startErr : null} />
        <Field id="move-end" label="New end" type="datetime-local" value={end} onChange={(ev) => setEnd(ev.target.value)} error={tried ? endErr : null} />
      </div>
      {error && (
        <p role="alert" className="mt-3 text-[14px] text-kept">
          {error}
        </p>
      )}
    </Dialog>
  );
}

/** Every guest of the event with their hold, live from the receiving node. */
function GuestsTable({ rows, event, now, onChanged }: { rows: DashboardHoldRow[]; event: HostEventDto; now: number; onChanged: () => void }) {
  const { csrf } = useHostSession();
  const [query, setQuery] = useState("");
  const [waive, setWaive] = useState<DashboardHoldRow | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tz = event.timezone;

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = q ? rows.filter((r) => r.name.toLowerCase().includes(q) || r.ticketId.toLowerCase().includes(q) || r.email.toLowerCase().includes(q)) : rows;
    return [...list].sort((a, b) => a.createdAt - b.createdAt);
  }, [rows, query]);

  const doWaive = () => {
    if (!waive) return;
    setBusy(true);
    setError(null);
    hostApi.waiveHold(waive.rsvpId, csrf).then(
      () => {
        setBusy(false);
        setWaive(null);
        onChanged();
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof ApiClientError ? err.message : "Could not waive the hold.");
      },
    );
  };

  const columns: Column<DashboardHoldRow>[] = [
    {
      key: "guest",
      header: "Guest",
      primary: true,
      cell: (r) => (
        <span className="ev-cell">
          <b className="break-words">{r.name}</b>
          <span className="font-mono text-[12px]">{r.ticketId}</span>
        </span>
      ),
    },
    {
      key: "status",
      header: "Status",
      cell: (r) => {
        const s = ticketStatusLabel(r.lateRelease && r.ticketStatus === "held" ? "released_late" : r.ticketStatus);
        return (
          <span className="flex flex-col items-start gap-1 max-sm:items-end">
            <Chip tone={s.tone}>{s.label}</Chip>
            {r.waitlistPosition !== null && r.ticketStatus === "waitlisted" && <span className="text-[12px] text-ink-3">Position {r.waitlistPosition}</span>}
            {r.hold && <span className="text-[12px] text-ink-3">Node: {holdStateLabel(r.hold.state).label}</span>}
          </span>
        );
      },
    },
    {
      key: "hash",
      header: "Payment hash",
      cell: (r) =>
        r.holdParts.length > 1 ? (
          // A partial-forfeit bond is two holds: the late-arrival share and the rest.
          <span className="flex flex-col gap-1">
            {r.holdParts.map((h) => (
              <span key={h.holdId} className="whitespace-nowrap">
                <span className="mr-1.5 text-[12px] text-ink-3">{h.part === "share" ? "Share" : "Rest"}</span>
                <Hash value={h.paymentHash} chars={5} className="flex-nowrap" />
              </span>
            ))}
          </span>
        ) : r.hold ? (
          <Hash value={r.hold.paymentHash} chars={5} className="flex-nowrap" />
        ) : r.bondWaived ? (
          <span className="text-ink-3">Bond waived (trusted)</span>
        ) : (
          <span className="text-ink-3">No hold yet</span>
        ),
    },
    {
      key: "expiry",
      header: "TLC expiry",
      // Once a hold is resolved its TLC deadline no longer matters.
      cell: (r) => <TimeCell at={r.hold && !RESOLVED.has(r.hold.state) ? r.hold.tlcExpiry : null} now={now} tz={tz} />,
    },
    {
      key: "guard",
      header: "Guard",
      cell: (r) => (r.hold && (r.hold.state === "held" || r.hold.state === "unknown") ? <TimeCell at={r.hold.guardAt} now={now} tz={tz} /> : <span className="text-ink-3">-</span>),
    },
    {
      key: "checkin",
      header: "Check-in",
      cell: (r) =>
        r.checkin ? (
          <span>
            {checkinMethodLabel(r.checkin.method)} <span className="text-ink-3">at {formatClock(r.checkin.at, tz)}</span>
          </span>
        ) : r.lateAdmit ? (
          <span className="whitespace-normal">
            {checkinMethodLabel(r.lateAdmit.method)} <span className="text-ink-3">at {formatClock(r.lateAdmit.at, tz)}, after doors closed</span>
          </span>
        ) : (
          <span className="text-ink-3">-</span>
        ),
    },
  ];

  return (
    <section className="ov-panel" aria-labelledby="guests-title">
      <div className="panel-head flex-wrap">
        <div className="grid min-w-0 gap-1">
          <h2 id="guests-title" className="panel-title">
            Guests <span className="side-count">{rows.length}</span>
          </h2>
          <p className="panel-sub max-w-3xl">Live from the receiving node. Every status shows its payment hash; the guard releases any hold still open before its deadline.</p>
        </div>
        {rows.length > 5 && (
          <div className="w-full sm:w-64">
            <label htmlFor="holds-filter" className="sr-only">
              Filter guests
            </label>
            <input id="holds-filter" type="search" placeholder="Filter by name or ticket" value={query} onChange={(e) => setQuery(e.target.value)} className="!py-[7px] text-[14px]" />
          </div>
        )}
      </div>
      <DataTable
        caption="Guests and their holds"
        columns={columns}
        rows={filtered}
        rowKey={(r) => r.rsvpId}
        asideKey="status"
        rowAction={(r) =>
          r.lateRelease && r.hold?.state === "held" && r.rsvpState === "released" ? (
            <Button size="sm" variant="secondary" onClick={() => setWaive(r)}>
              Waive
            </Button>
          ) : null
        }
        emptyText={
          rows.length > 0
            ? "No guests match that filter."
            : event.status === "draft"
              ? "No RSVPs yet. Publish the event to get a link guests can use."
              : event.status === "published"
                ? "No RSVPs yet. Share the link to start filling seats."
                : "No RSVPs."
        }
      />
      <ConfirmDialog
        open={waive !== null}
        onClose={() => {
          if (!busy) {
            setWaive(null);
            setError(null);
          }
        }}
        onConfirm={doWaive}
        title={`Waive ${waive?.name ?? "this guest"}'s hold?`}
        confirmLabel="Waive and release the hold"
        busy={busy}
        error={error}
      >
        <p>They released after the cutoff, so their hold would be kept. Waiving releases it now: nothing moves.</p>
      </ConfirmDialog>
    </section>
  );
}

function TimeCell({ at, now, tz }: { at: number | null; now: number; tz: string }): ReactNode {
  if (at === null) return <span className="text-ink-3">-</span>;
  return (
    <span title={`${formatInZone(at, tz)} (${tz})`} className="tabular whitespace-nowrap">
      {formatRelative(at, now)}
      <span className="block text-[12px] text-ink-3">{formatInZone(at, tz, { weekday: false })}</span>
    </span>
  );
}
