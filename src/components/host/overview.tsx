"use client";
// /host: the host's overview. One panel holds the figures across events, RSVPs per week as stacked
// blocks by outcome and the show-up rate of events that ended as a half gauge; below sit the next
// events and what needs the host now, then the receiving node. The events list has no counts, so
// figures come from each event's dashboard (use-event-dashboards.ts). A testnet host with no events
// sees the sample from demo-data.ts instead, marked as such.
import Link from "next/link";
import { useState } from "react";
import { MockLabel, Hash, useNow } from "@/components/ui";
import type { DashboardDto, HostDto } from "@/lib/shared/api";
import type { AssetId } from "@/lib/shared/assets";
import { formatBond } from "@/lib/shared/assets";
import { hostApi, type HostEventListItem } from "./api";
import { AttentionList, ErrorBlock, LoadingBlock, StatusDot, type AttentionEntry } from "./blocks";
import { demoSample, showDemoData } from "./demo-data";
import { DestinationsStatusCard } from "./destinations";
import { EventStatusChip } from "./events-list";
import { Icon } from "./icon";
import { useHostSession } from "./session";
import { formatInZone, formatRelative } from "./time";
import { DASHBOARD_LIMIT, useEventDashboards, type EventDashboards } from "./use-event-dashboards";
import { useResource } from "./use-resource";

const DAY = 24 * 60 * 60 * 1000;
const WEEKS = 8;
const SOON_MS = 2 * DAY;

type KindFilter = "all" | "in_person" | "online";
const KINDS: { value: KindFilter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "in_person", label: "In person" },
  { value: "online", label: "Online" },
];

export function Overview() {
  const { host } = useHostSession();
  const events = useResource("host-events", (signal) => hostApi.listEvents(signal));
  const sample = showDemoData(events.data);
  const dashboards = useEventDashboards(sample ? undefined : events.data);
  const now = useNow(60_000);
  const [kind, setKind] = useState<KindFilter>("all");

  let list: HostEventListItem[] = events.data ?? [];
  let dash: EventDashboards = dashboards;
  if (sample) {
    const s = demoSample(now);
    list = s.events;
    dash = { byId: new Map(s.dashboards.map((d) => [d.event.id, d])), failed: [], loading: false, skipped: 0 };
  }
  const shown = kind === "all" ? list : list.filter((e) => e.kind === kind);

  return (
    <div className="wrap" style={{ maxWidth: 1280 }}>
      {!host.mode && (
        <section className="page-banner slim" aria-label="Receiving">
          <div>
            <h2>Set up receiving to publish events</h2>
            <p>Choose the node that receives guests&apos; holds. You can save drafts until then.</p>
          </div>
          <Link href="/host/settings#receiving" className="btn btn-primary">
            Set up receiving
          </Link>
        </section>
      )}
      {sample && (
        <section className="page-banner slim" aria-label="Sample data">
          <div>
            <div className="row">
              <span className="demo-chip">Demo data</span>
              <h2>No events yet</h2>
            </div>
            <p>Sample data so you can see a filled console. Create your first event to replace it.</p>
          </div>
          <Link href="/host/events/new" className="btn btn-secondary">
            <Icon name="plus" /> Create an event
          </Link>
        </section>
      )}

      {events.status === "error" && !events.data ? (
        <ErrorBlock title="Could not load your events" error={events.error} onRetry={events.refresh} />
      ) : !events.data ? (
        <LoadingBlock label="Loading your overview" />
      ) : list.length === 0 ? (
        <FirstSteps host={host} />
      ) : (
        <>
          <div className="row" style={{ justifyContent: "space-between", marginBottom: 14 }}>
            <p className="eyebrow">{sample ? "Sample events" : "Across all your events"}</p>
            <div className="seg" role="group" aria-label="Event kind">
              {KINDS.map((k) => (
                <button key={k.value} type="button" aria-pressed={kind === k.value} onClick={() => setKind(k.value)}>
                  {k.label}
                </button>
              ))}
            </div>
          </div>
          {(dash.failed.length > 0 || dash.skipped > 0) && (
            <p role="status" className="notice neutral" style={{ marginBottom: 14 }}>
              {dash.failed.length > 0 && `Figures for ${dash.failed.length} ${dash.failed.length === 1 ? "event" : "events"} could not be read and are left out. `}
              {dash.skipped > 0 && `Figures cover your ${DASHBOARD_LIMIT} most recent events.`}
            </p>
          )}
          <Dashboard host={host} events={shown} all={list} dashboards={dash} now={now} sample={sample} />
        </>
      )}
    </div>
  );
}

// ---------- a brand-new host (mainnet, where no sample is shown) ----------

function FirstSteps({ host }: { host: HostDto }) {
  const steps = [
    { title: "Choose how you receive holds", body: "Connect your own Fiber node. Needed before you publish.", done: host.mode !== null },
    { title: "Create your first event", body: "Paste a Luma link or fill in four fields. Save a draft and publish when it is right.", done: false },
    { title: "Share the link and open the door", body: "Guests hold a seat from the event link. At the door, any phone with a door link checks them in.", done: false },
  ];
  return (
    <div className="ov-lower" style={{ marginTop: 0 }}>
      <section className="ov-panel">
        <div className="panel-head">
          <h2 className="panel-title">Get started</h2>
        </div>
        <div className="attention">
          {steps.map((s, i) => (
            <div key={s.title} className="att-item">
              <span className="att-kicker">
                <Icon name={s.done ? "check" : "circle"} /> Step {i + 1}
                {s.done && " - done"}
              </span>
              <h3>{s.title}</h3>
              <p>{s.body}</p>
            </div>
          ))}
        </div>
      </section>
      <section className="ov-panel">
        <div className="empty">
          <Icon name="calendar" className="icon-lg" />
          <h3>No events yet</h3>
          <p>Figures, the weekly RSVP chart and the show-up rate appear here once guests start holding seats.</p>
          <Link href="/host/events/new" className="btn btn-primary">
            <Icon name="plus" /> Create an event
          </Link>
        </div>
      </section>
    </div>
  );
}

// ---------- the dashboard ----------

function Dashboard({
  host,
  events,
  all,
  dashboards,
  now,
  sample,
}: {
  host: HostDto;
  events: HostEventListItem[];
  all: HostEventListItem[];
  dashboards: EventDashboards;
  now: number;
  sample: boolean;
}) {
  const ids = new Set(events.map((e) => e.id));
  const dash = [...dashboards.byId.values()].filter((d) => ids.has(d.event.id));
  const pending = dashboards.loading && dashboards.byId.size === 0;
  const sum = (f: (c: DashboardDto["counts"]) => number) => dash.reduce((a, d) => a + f(d.counts), 0);

  // Bonds held now: every guest whose hold is live on the node (seats, requests waiting for an
  // answer, late releases not yet settled). Per asset: CKB and a stablecoin never add up.
  const heldByAsset = new Map<AssetId, bigint>();
  let liveHolds = 0;
  for (const d of dash) {
    const n = d.rows.filter((r) => r.hold?.state === "held").length;
    if (n === 0) continue;
    liveHolds += n;
    const asset = d.event.bondAsset ?? "ckb";
    heldByAsset.set(asset, (heldByAsset.get(asset) ?? 0n) + BigInt(d.event.bondShannons) * BigInt(n));
  }
  const heldAmounts = [...heldByAsset.entries()].map(([a, v]) => formatBond(v, a)).join(" + ");
  const waiting = sum((c) => c.waitlisted);
  const late = sum((c) => c.admittedLate);
  const checkedIn = sum((c) => c.checkedIn);

  return (
    <>
      <div className="ov-grid">
        <div className="ov-kpis">
          <Kpi label="Events" value={events.length} sub={eventStatusSummary(events)} />
          <Kpi label="RSVPs" value={pending ? null : sum((c) => c.rsvps)} sub={pending ? "reading your events" : waiting > 0 ? `${waiting} on a waitlist` : "across your events"} />
          <Kpi label="Bonds held now" value={pending ? null : liveHolds} sub={pending ? "reading your events" : heldAmounts ? `${heldAmounts} in place` : "no live holds"} />
          <Kpi
            label="Check-ins"
            value={pending ? null : checkedIn}
            sub={pending ? "reading your events" : late > 0 ? `+ ${late} admitted late` : "each one released a hold"}
            good={!pending && checkedIn > 0 && late === 0}
          />
        </div>
        <WeeklyChart dash={dash} pending={pending} now={now} />
        <ShowUp dash={dash} pending={pending} now={now} />
      </div>

      <div className="ov-lower">
        <ComingUp events={events} now={now} sample={sample} />
        <div className="grid min-w-0 content-start gap-4">
          <Attention host={host} events={all} byId={dashboards.byId} now={now} sample={sample} />
          {!sample && <ReceivingPanel host={host} dash={[...dashboards.byId.values()]} />}
          {!sample && <DestinationsStatusCard />}
        </div>
      </div>
    </>
  );
}

function Kpi({ label, value, sub, good }: { label: string; value: number | null; sub: string; good?: boolean }) {
  return (
    <div className="ov-kpi">
      <span className="label">{label}</span>
      <span className="value">{value === null ? "..." : value.toLocaleString("en-GB")}</span>
      <span className="sub">{good ? <b>{sub}</b> : sub}</span>
    </div>
  );
}

// ---------- RSVPs per week ----------

// Bottom to top: checked in, a live hold, kept or late, everything else (released, waiting, no
// hold yet). Held means a live hold on the node, the same test as "Bonds held now".
const SERIES = [
  { label: "Checked in", cls: "seg-checked" },
  { label: "Held now", cls: "seg-held" },
  { label: "Kept or late", cls: "seg-kept" },
  { label: "Other", cls: "seg-left" },
] as const;

function seriesOf(r: DashboardDto["rows"][number]): number {
  if (r.rsvpState === "checked_in") return 0;
  if (r.hold?.state === "held") return 1;
  if (r.rsvpState === "kept" || r.rsvpState === "admitted_late" || r.rsvpState === "no_show") return 2;
  return 3;
}

/** Monday 00:00 (this browser's time) of the week holding `t`. */
function weekStart(t: number): number {
  const d = new Date(t);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}

function WeeklyChart({ dash, pending, now }: { dash: DashboardDto[]; pending: boolean; now: number }) {
  const thisWeek = weekStart(now);
  const starts = Array.from({ length: WEEKS }, (_, i) => {
    const d = new Date(thisWeek);
    d.setDate(d.getDate() - 7 * (WEEKS - 1 - i));
    return d.getTime();
  });
  const values = starts.map(() => SERIES.map(() => 0));
  for (const d of dash) {
    for (const r of d.rows) {
      const i = starts.indexOf(weekStart(r.createdAt));
      if (i >= 0) values[i]![seriesOf(r)]!++;
    }
  }
  const totals = values.map((v) => v.reduce((a, b) => a + b, 0));
  const max = Math.max(1, ...totals);
  // About 24 blocks for the busiest week: several blocks per RSVP when weeks are quiet, several
  // RSVPs per block when they are busy.
  const perRsvp = max <= 24 ? Math.max(1, Math.floor(24 / max)) : 1 / Math.ceil(max / 24);
  const short = (t: number) => new Date(t).toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  return (
    <div className="ov-chart">
      <div className="panel-head">
        <h2 className="panel-title">RSVPs per week</h2>
        <div className="legend" aria-hidden="true">
          {SERIES.map((s) => (
            <span key={s.label}>
              <i className={s.cls} /> {s.label}
            </span>
          ))}
        </div>
      </div>
      {pending ? (
        <LoadingBlock label="Reading RSVPs" />
      ) : totals.every((t) => t === 0) ? (
        <p className="muted small" style={{ marginTop: 18 }}>
          No RSVPs in the last {WEEKS} weeks. Share an event link to start filling seats.
        </p>
      ) : (
        <div className="bars" role="list" aria-label={`RSVPs per week for the last ${WEEKS} weeks, by outcome`}>
          {starts.map((s, i) => {
            const v = values[i]!;
            const n = totals[i]! === 0 ? 0 : Math.max(1, Math.round(totals[i]! * perRsvp));
            // Blocks per series, rounded so they add up to n.
            const blocks: string[] = [];
            let acc = 0;
            SERIES.forEach((x, j) => {
              acc += v[j]!;
              const upto = totals[i]! === 0 ? 0 : Math.round((acc / totals[i]!) * n);
              while (blocks.length < upto) blocks.push(x.cls);
            });
            const label = i === WEEKS - 1 ? "This wk" : short(s);
            const text = `Week of ${short(s)}: ${totals[i]} ${totals[i] === 1 ? "RSVP" : "RSVPs"}, ${SERIES.map((x, j) => `${v[j]} ${x.label.toLowerCase()}`).join(", ")}`;
            return (
              <div key={s} className="bars-col" role="listitem" tabIndex={0} aria-label={text}>
                <span className="bars-tip" aria-hidden="true">
                  <b>Week of {short(s)}</b>
                  <span>
                    {totals[i]} {totals[i] === 1 ? "RSVP" : "RSVPs"}
                  </span>
                  {SERIES.map((x, j) => (v[j]! > 0 ? <span key={x.label}>{`${v[j]} ${x.label.toLowerCase()}`}</span> : null))}
                </span>
                <span className="bars-stack" style={{ height: `${(totals[i]! / max) * 100}%` }}>
                  {blocks.map((cls, k) => (
                    <i key={k} className={cls} />
                  ))}
                </span>
                <span className={`bars-label${(WEEKS - 1 - i) % 2 === 1 ? " bars-label-alt" : ""}`}>{label}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---------- show-up rate ----------

function ShowUp({ dash, pending, now }: { dash: DashboardDto[]; pending: boolean; now: number }) {
  const ended = dash.filter((d) => d.event.endsAt < now && d.event.status !== "cancelled");
  const came = ended.reduce((a, d) => a + d.counts.checkedIn + d.counts.admittedLate, 0);
  const missed = ended.reduce((a, d) => a + d.counts.noShows, 0);
  const kept = ended.reduce((a, d) => a + d.counts.kept, 0);
  const total = came + missed;
  const share = total > 0 ? came / total : 0;
  const R = 80;
  const C = Math.PI * R;
  return (
    <div className="ov-live">
      <div>
        <h2 className="panel-title">Show-up rate</h2>
        <div className="gauge" role="img" aria-label={total ? `Show-up rate ${Math.round(share * 100)}%: ${came} of ${total} came` : "Show-up rate: no ended events yet"}>
          <svg viewBox="0 0 200 118" aria-hidden="true">
            <path d="M20 100A80 80 0 0 1 180 100" fill="none" stroke="var(--line-2)" strokeWidth="16" strokeLinecap="round" />
            {share > 0 && <path d="M20 100A80 80 0 0 1 180 100" fill="none" stroke="var(--ink)" strokeWidth="16" strokeLinecap="round" strokeDasharray={`${C * share} ${C}`} />}
            {Array.from({ length: 21 }, (_, i) => {
              const a = Math.PI - (i / 20) * Math.PI;
              const outer = i % 5 === 0 ? 100 : 98;
              return (
                <line
                  key={i}
                  x1={100 + Math.cos(a) * 94}
                  y1={100 - Math.sin(a) * 94}
                  x2={100 + Math.cos(a) * outer}
                  y2={100 - Math.sin(a) * outer}
                  stroke="var(--faint)"
                  strokeWidth="1"
                />
              );
            })}
          </svg>
          <div className="gauge-text">
            <span className="value">{pending ? "..." : total ? `${Math.round(share * 100)}%` : "-"}</span>
            <span className="label">{total ? `${came} of ${total} came` : "No ended events yet"}</span>
          </div>
        </div>
        <div className="gauge-scale" aria-hidden="true">
          <span>0</span>
          <span>{total}</span>
        </div>
      </div>
      <div className="live-list">
        <div>
          <span>
            <i /> Came
          </span>
          <b>{came}</b>
        </div>
        <div>
          <span>
            <i className="mid" /> Did not come
          </span>
          <b>{missed}</b>
        </div>
        <div>
          <span>
            <i className="low" /> Holds kept
          </span>
          <b>{kept}</b>
        </div>
      </div>
    </div>
  );
}

// ---------- coming up ----------

function ComingUp({ events, now, sample }: { events: HostEventListItem[]; now: number; sample: boolean }) {
  const next = events
    .filter((e) => e.endsAt >= now && e.status !== "cancelled")
    .sort((a, b) => a.startsAt - b.startsAt)
    .slice(0, 6);
  return (
    <section className="ov-panel">
      <div className="panel-head">
        <h2 className="panel-title">
          Coming up <span className="side-count">{next.length}</span>
        </h2>
        {!sample && (
          <Link href="/host/events" className="btn btn-ghost btn-sm">
            All events <Icon name="arrow" />
          </Link>
        )}
      </div>
      {next.length === 0 ? (
        <p className="muted small" style={{ padding: 18 }}>
          Nothing coming up. <Link href="/host/events/new">Create an event</Link> or move a draft forward.
        </p>
      ) : (
        <div className="table-wrap">
          <table className="data">
            <caption className="sr-only">Coming up</caption>
            <thead>
              <tr>
                <th scope="col">Event</th>
                <th scope="col">Status</th>
                <th scope="col">Seats taken</th>
                <th scope="col" className="num">
                  Bond
                </th>
              </tr>
            </thead>
            <tbody>
              {next.map((e) => (
                <tr key={e.id}>
                  <td className="cell-wrap">
                    <span className="ev-cell">
                      {sample ? <b>{e.title}</b> : <Link href={`/host/events/${encodeURIComponent(e.id)}`}>{e.title}</Link>}
                      <span>
                        {e.startsAt <= now ? "Happening now" : formatRelative(e.startsAt, now)}, {e.kind === "online" ? "online" : e.place || "in person"}
                      </span>
                    </span>
                  </td>
                  <td>
                    <EventStatusChip status={e.status} />
                  </td>
                  <td>
                    <SeatMeter taken={e.seatsHeld} capacity={e.capacity} waiting={e.waitlistCount} />
                  </td>
                  <td className="num mono">{formatBond(e.bondShannons, e.bondAsset)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

/** Seats taken as "12/30" over a thin bar, like the events list. */
export function SeatMeter({ taken, capacity, waiting = 0 }: { taken: number; capacity: number; waiting?: number }) {
  return (
    <span className="meter" aria-label={`${taken} of ${capacity} seats taken${waiting ? `, ${waiting} waiting` : ""}`}>
      <span aria-hidden="true">
        {taken}/{capacity} taken{waiting > 0 ? ` - ${waiting} waiting` : ""}
      </span>
      <span className="meter-bar" aria-hidden="true">
        <span style={{ width: `${Math.min(100, (taken / Math.max(1, capacity)) * 100)}%` }} />
      </span>
    </span>
  );
}

// ---------- needs attention ----------

function attentionItems(events: HostEventListItem[], byId: Map<string, DashboardDto>, now: number): AttentionEntry[] {
  const out: AttentionEntry[] = [];
  const page = (e: HostEventListItem) => `/host/events/${encodeURIComponent(e.id)}`;
  for (const e of [...events].sort((a, b) => a.startsAt - b.startsAt)) {
    const d = byId.get(e.id);
    if (d) {
      for (const a of d.alarms.filter((x) => x.level !== "info").slice(0, 2)) {
        out.push({ key: `alarm-${a.id}`, kicker: e.title, title: a.message, href: page(e), action: "Open", tone: a.level === "critical" ? "kept" : "held" });
      }
      if (d.counts.requests > 0 && e.status === "published") {
        out.push({
          key: `req-${e.id}`,
          kicker: e.title,
          title: `${d.counts.requests} ${d.counts.requests === 1 ? "request" : "requests"} to answer`,
          body: e.approval ? `Unanswered requests are declined for free ${formatRelative(e.approval.decideAt, now)}.` : undefined,
          href: page(e),
          action: "Review",
          tone: "accent",
        });
      }
      const settleAt = e.endsAt + e.graceMinutes * 60_000;
      const came = d.counts.checkedIn + d.counts.admittedLate;
      if (e.status === "published" && now >= e.startsAt && now < settleAt && !e.hostConfirmedAt && came === 0 && d.counts.held > 0) {
        out.push({
          key: `confirm-${e.id}`,
          kicker: e.title,
          title: "Confirm the event took place",
          body: `No one is checked in yet. Without a check-in or your confirmation, every hold is returned after ${formatInZone(settleAt, e.timezone)}.`,
          href: page(e),
          action: "Confirm",
          tone: "held",
        });
      }
      if (e.status === "published" && now >= e.startsAt && now < e.endsAt && came > 0) {
        out.push({
          key: `live-${e.id}`,
          kicker: e.title,
          title: "Doors are open",
          body: `${came} checked in, ${d.counts.held} ${d.counts.held === 1 ? "hold" : "holds"} still waiting at the door.`,
          href: `/host/door?event=${encodeURIComponent(e.id)}`,
          action: "Door check",
          tone: "accent",
        });
      }
    }
    if (e.status === "draft" && e.startsAt > now) {
      out.push({ key: `draft-${e.id}`, kicker: e.title, title: "Draft, not published", body: `Starts ${formatRelative(e.startsAt, now)}. Guests cannot see it yet.`, href: page(e), action: "Publish", tone: "neutral" });
    }
    if (e.status === "published" && e.startsAt > now && e.startsAt - now <= SOON_MS) {
      out.push({
        key: `soon-${e.id}`,
        kicker: e.title,
        title: `Starts ${formatRelative(e.startsAt, now)}`,
        body: e.kind === "online" ? "Have the online check-in code ready to share on screen." : "Make a door link for each phone at the door.",
        href: e.kind === "online" ? `${page(e)}/code` : `/host/door?event=${encodeURIComponent(e.id)}`,
        action: e.kind === "online" ? "Code" : "Door",
        tone: "accent",
      });
    }
  }
  return out;
}

function Attention({ host, events, byId, now, sample }: { host: HostDto; events: HostEventListItem[]; byId: Map<string, DashboardDto>; now: number; sample: boolean }) {
  // Sample items keep their text but lose their links: the sample events have no pages.
  const items = attentionItems(events, byId, now).map((i) => (sample ? { ...i, href: undefined, action: undefined } : i));
  return (
    <section className="ov-panel">
      <div className="panel-head">
        <h2 className="panel-title">
          Needs attention <span className="side-count">{items.length}</span>
        </h2>
      </div>
      {items.length === 0 ? (
        <div className="attention">
          <div className="att-item">
            <span className="att-kicker">
              <Icon name="check" /> All clear
            </span>
            <h3>Nothing needs you</h3>
            <p>{host.mode ? "No requests waiting, no drafts left behind and nothing to confirm." : "Set up receiving above, then create your first event."}</p>
          </div>
        </div>
      ) : (
        <AttentionList items={items} max={5} />
      )}
    </section>
  );
}

// ---------- receiving node ----------

function ReceivingPanel({ host, dash }: { host: HostDto; dash: DashboardDto[] }) {
  // Node health is the same on every dashboard of this host; take the freshest. Events whose kept
  // bonds go to a destination report that node instead, so they are left out.
  const latest = dash.filter((d) => d.event.keptBondGoesTo?.kind !== "destination").reduce<DashboardDto | null>((a, d) => (!a || d.serverTime > a.serverTime ? d : a), null);
  const nodes = latest?.nodes;
  const fallback = host.mode === "fallback";
  if (!host.mode) return null;
  return (
    <section className="ov-panel">
      <div className="panel-head">
        <h2 className="panel-title">Receiving node</h2>
        <Link href="/host/settings#receiving" className="btn btn-ghost btn-sm">
          Settings <Icon name="arrow" />
        </Link>
      </div>
      <div className="panel-body grid gap-2.5 text-[13.5px] text-ink-2">
        <p className="font-medium text-ink">{fallback ? "Fallback mode (custodial for forfeits)" : host.isDemoNode ? "Vowd's demo host node" : "Your own node"}</p>
        {host.isDemoNode && (
          <span>
            <MockLabel>receiving node operated by Vowd</MockLabel>
          </span>
        )}
        {!fallback && host.nodePubkey && <Hash label="Node" value={host.nodePubkey} chars={6} />}
        <div className="live-list" style={{ marginTop: 4 }}>
          {!fallback && (
            <div>
              <span>
                <i className={host.hubChannelReady ? "ok" : "warn"} /> Hub channel
              </span>
              <b>{host.hubChannelReady ? "ready" : "opening"}</b>
            </div>
          )}
          {nodes && (
            <>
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
                  <i className="low" /> Pending holds
                </span>
                <b>
                  {nodes.pendingTlcs ?? "?"} / {nodes.tlcCap}
                </b>
              </div>
            </>
          )}
        </div>
        <p className="tiny muted">
          <StatusDot tone="idle">Up to {host.liveHoldCap} live holds at once</StatusDot>
        </p>
      </div>
    </section>
  );
}

/** "3 published, 1 draft, 4 completed": only the statuses the host has, live ones first. */
function eventStatusSummary(events: HostEventListItem[]): string {
  const order: [HostEventListItem["status"], string, string][] = [
    ["published", "published", "published"],
    ["draft", "draft", "drafts"],
    ["completed", "completed", "completed"],
    ["cancelled", "cancelled", "cancelled"],
  ];
  const parts = order
    .map(([status, one, many]) => {
      const n = events.filter((e) => e.status === status).length;
      return n ? `${n} ${n === 1 ? one : many}` : null;
    })
    .filter(Boolean);
  return parts.length ? parts.join(", ") : "none yet";
}
