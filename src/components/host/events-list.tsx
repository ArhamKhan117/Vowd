"use client";
// /host/events: every event of this host as rows (date, title and place, status, seats taken, the
// bond). Single events share one panel; events made with Repeat get one panel per series. Tabs
// narrow the list to upcoming, past or draft events. A testnet host with no events sees the sample.
import Link from "next/link";
import { useState } from "react";
import { Chip, cx, useNow } from "@/components/ui";
import type { DashboardDto } from "@/lib/shared/api";
import { formatBond } from "@/lib/shared/assets";
import { hostApi, type HostEventListItem } from "./api";
import { ErrorBlock, LoadingBlock, PageHeader } from "./blocks";
import { demoSample, showDemoData } from "./demo-data";
import { Icon } from "./icon";
import { eventStatusLabel } from "./status";
import { formatInZone, formatRelative } from "./time";
import { useEventDashboards } from "./use-event-dashboards";
import { useResource } from "./use-resource";

type Filter = "all" | "upcoming" | "past" | "drafts";

const FILTERS: { value: Filter; label: string }[] = [
  { value: "all", label: "All" },
  { value: "upcoming", label: "Upcoming" },
  { value: "past", label: "Past" },
  { value: "drafts", label: "Drafts" },
];

function matches(e: HostEventListItem, f: Filter, now: number): boolean {
  if (f === "drafts") return e.status === "draft";
  if (f === "upcoming") return e.endsAt >= now && e.status !== "cancelled" && e.status !== "draft";
  if (f === "past") return e.endsAt < now || e.status === "cancelled";
  return true;
}

export function EventsList() {
  const events = useResource("host-events", (signal) => hostApi.listEvents(signal));
  const sample = showDemoData(events.data);
  const dashboards = useEventDashboards(sample ? undefined : events.data);
  const now = useNow(60_000);
  const [filter, setFilter] = useState<Filter>("all");
  const demo = sample ? demoSample(now) : null;
  const list = demo ? demo.events : (events.data ?? []);
  const byId = demo ? new Map(demo.dashboards.map((d) => [d.event.id, d])) : dashboards.byId;
  const shown = list.filter((e) => matches(e, filter, now));

  return (
    <div className="wrap">
      <PageHeader>Guests hold a refundable amount to save a seat and get it back the moment they are checked in. Open an event for its guests, door and log.</PageHeader>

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
        <LoadingBlock label="Loading events" />
      ) : list.length === 0 ? (
        <section className="ov-panel">
          <div className="empty">
            <Icon name="calendar" className="icon-lg" />
            <h3>No events yet</h3>
            <p>Paste a Luma link or fill in four fields. You can save a draft and publish later.</p>
            <Link href="/host/events/new" className="btn btn-primary">
              <Icon name="plus" /> Create an event
            </Link>
          </div>
        </section>
      ) : (
        <GroupedEvents
          events={shown}
          total={list.length}
          now={now}
          dashboards={byId}
          sample={sample}
          tabs={
            <div className="seg" role="group" aria-label="Show">
              {FILTERS.map((f) => (
                <button key={f.value} type="button" aria-pressed={f.value === filter} onClick={() => setFilter(f.value)}>
                  {f.label} <span className="seg-count">{list.filter((e) => matches(e, f.value, now)).length}</span>
                </button>
              ))}
            </div>
          }
          onRefresh={sample ? undefined : events.refresh}
          refreshing={events.status === "loading"}
          emptyText={filter === "drafts" ? "No drafts" : filter === "upcoming" ? "Nothing coming up" : "No past events yet"}
        />
      )}
    </div>
  );
}

/** Single events in one panel (with the tabs), then one panel per series (events made with Repeat). */
function GroupedEvents({
  events,
  total,
  now,
  dashboards,
  sample,
  tabs,
  onRefresh,
  refreshing,
  emptyText,
}: {
  events: HostEventListItem[];
  total: number;
  now: number;
  dashboards: Map<string, DashboardDto>;
  sample: boolean;
  tabs: React.ReactNode;
  onRefresh?: () => void;
  refreshing: boolean;
  emptyText: string;
}) {
  const single = events.filter((e) => !e.seriesId);
  const series = new Map<string, HostEventListItem[]>();
  for (const e of events) {
    if (e.seriesId) series.set(e.seriesId, [...(series.get(e.seriesId) ?? []), e]);
  }
  const groups = [...series.entries()]
    .map(([id, list]) => ({ id, list: [...list].sort((a, b) => a.startsAt - b.startsAt) }))
    .sort((a, b) => (nextStart(a.list, now) ?? Infinity) - (nextStart(b.list, now) ?? Infinity));
  return (
    <div className="grid gap-4">
      <section className="ov-panel">
        <div className="panel-head">
          <h2 className="panel-title">
            {groups.length > 0 ? "Single events" : "Events"} <span className="side-count">{sample ? total : single.length}</span>
          </h2>
          <div className="row">
            {tabs}
            {onRefresh && (
              <button type="button" className="icon-square" aria-label="Refresh" onClick={onRefresh}>
                <Icon name={refreshing ? "spinner" : "refresh"} />
              </button>
            )}
          </div>
        </div>
        {single.length === 0 ? (
          <div className="empty">
            <h3>{groups.length > 0 ? "No single events here" : emptyText}</h3>
            <p>Change the tab to see your other events.</p>
          </div>
        ) : (
          <EventRows events={single} now={now} dashboards={dashboards} sample={sample} />
        )}
      </section>
      {groups.map((g) => {
        const next = nextStart(g.list, now);
        const first = g.list[0]!;
        return (
          <section key={g.id} className="ov-panel">
            <div className="panel-head">
              <h2 className="panel-title">
                {first.title} <Chip tone="neutral">Series</Chip>
              </h2>
              <span className="panel-sub">
                {g.list.length} events{next !== null ? `, next on ${formatInZone(next, first.timezone)}` : ", all past"}
              </span>
            </div>
            <EventRows events={g.list} now={now} dashboards={dashboards} sample={sample} />
          </section>
        );
      })}
    </div>
  );
}

function nextStart(list: HostEventListItem[], now: number): number | null {
  const upcoming = list.filter((e) => e.endsAt >= now && e.status !== "cancelled").map((e) => e.startsAt);
  return upcoming.length > 0 ? Math.min(...upcoming) : null;
}

/** Upcoming and live events first (soonest first), then past ones (most recent first). */
function sortForList(events: HostEventListItem[], now: number): HostEventListItem[] {
  return [...events].sort((a, b) => {
    const aPast = a.endsAt < now;
    const bPast = b.endsAt < now;
    if (aPast !== bPast) return aPast ? 1 : -1;
    return aPast ? b.startsAt - a.startsAt : a.startsAt - b.startsAt;
  });
}

export function EventStatusChip({ status }: { status: string }) {
  const s = eventStatusLabel(status);
  return <Chip tone={s.tone}>{s.label}</Chip>;
}

/** "12 Dec" in the event's own zone, for the date column. */
function dayLabel(e: HostEventListItem): string {
  return new Date(e.startsAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: e.timezone });
}

function EventRows({ events, now, dashboards, sample }: { events: HostEventListItem[]; now: number; dashboards: Map<string, DashboardDto>; sample: boolean }) {
  return (
    <div className="ev-rows">
      {sortForList(events, now).map((e) => {
        const c = dashboards.get(e.id)?.counts ?? e.counts;
        const live = e.status === "published" && e.startsAt <= now && e.endsAt > now;
        const when = live ? "happening now" : formatRelative(e.startsAt, now);
        const where = e.kind === "online" ? "Online" : e.place || "In person";
        const figures = e.status === "draft" ? "not published" : `${c?.checkedIn ?? "-"} in${c?.kept ? `, ${c.kept} kept` : ""}`;
        const body = (
          <>
            <span className="id">{dayLabel(e).toUpperCase()}</span>
            <span className="name">
              <b>{e.title}</b>
              <span>
                {where} - {formatInZone(e.startsAt, e.timezone)} ({when})
                <span className="show-md">
                  {" "}
                  - {eventStatusLabel(e.status).label.toLowerCase()}, {e.seatsHeld}/{e.capacity} taken
                </span>
              </span>
            </span>
            <span className="hide-md">
              <EventStatusChip status={e.status} />
            </span>
            <span className="meter hide-md" aria-label={`${e.seatsHeld} of ${e.capacity} seats taken, ${figures}`}>
              <span aria-hidden="true">
                {e.seatsHeld}/{e.capacity} taken - {figures}
              </span>
              <span className="meter-bar" aria-hidden="true">
                <span style={{ width: `${Math.min(100, (e.seatsHeld / Math.max(1, e.capacity)) * 100)}%` }} />
              </span>
            </span>
            <span className="mono tiny" style={{ textAlign: "right" }}>
              {formatBond(e.bondShannons, e.bondAsset)}
            </span>
            {sample ? <span aria-hidden="true" /> : <Icon name="chevron" className="chev" />}
          </>
        );
        return sample ? (
          <div key={e.id} className={cx("ev-row", "is-static")}>
            {body}
          </div>
        ) : (
          <Link key={e.id} href={`/host/events/${encodeURIComponent(e.id)}`} className="ev-row">
            {body}
          </Link>
        );
      })}
    </div>
  );
}
