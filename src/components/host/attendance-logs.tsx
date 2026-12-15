"use client";
// /host/log: the record of each event. Every event has a public, signed attendance log (/log/<slug>)
// anyone can verify, and a CSV export for the host. Counts come from each event's dashboard. Below,
// a Luma guest export can be matched against one event's bonded seats (luma-match.tsx). A testnet
// host with no events sees the sample events' figures, without links.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ButtonLink, useNow } from "@/components/ui";
import { hostApi, type HostEventListItem } from "./api";
import {
  EmptyBlock,
  ErrorBlock,
  LoadingBlock,
  PageHeader,
  ResponsiveTable,
  SectionCard,
  type Column,
} from "./blocks";
import { demoSample, showDemoData } from "./demo-data";
import { Icon } from "./icon";
import { EventPicker, groupForDoor } from "./door-check";
import { EventStatusChip } from "./events-list";
import { LumaCsvMatch } from "./luma-match";
import { formatInZone } from "./time";
import { DASHBOARD_LIMIT, useEventDashboards } from "./use-event-dashboards";
import { useResource } from "./use-resource";

const linkClass =
  "whitespace-nowrap text-[13px] font-medium text-ink underline underline-offset-2 hover:text-accent";

export function AttendanceLogs({
  initialEventId,
}: {
  initialEventId: string | null;
}) {
  const router = useRouter();
  const events = useResource("host-events", (signal) =>
    hostApi.listEvents(signal),
  );
  const sample = showDemoData(events.data);
  const dashboards = useEventDashboards(sample ? undefined : events.data);
  const now = useNow(60_000);
  const [picked, setPicked] = useState<string | null>(initialEventId);
  const demo = sample ? demoSample(now) : null;
  const byId = demo
    ? new Map(demo.dashboards.map((d) => [d.event.id, d]))
    : dashboards.byId;

  // Drafts have no guests and no log yet.
  const open = (demo ? demo.events : (events.data ?? [])).filter(
    (e) => e.status !== "draft",
  );
  const rows = [...open].sort((a, b) => b.startsAt - a.startsAt);
  const groups = groupForDoor(open, now);
  const ordered = groups.flatMap((g) => g.events);
  const selected = ordered.find((e) => e.id === picked) ?? ordered[0] ?? null;
  const counts = (e: HostEventListItem) => byId.get(e.id)?.counts;
  const figure = (
    e: HostEventListItem,
    f: (c: NonNullable<ReturnType<typeof counts>>) => number,
  ) => {
    const c = counts(e);
    if (c) return <span className="tabular">{f(c)}</span>;
    return (
      <span className="text-ink-3">
        {dashboards.failed.includes(e.id) ? "-" : "..."}
      </span>
    );
  };

  const select = (id: string) => {
    setPicked(id);
    router.replace(`/host/log?event=${encodeURIComponent(id)}`, {
      scroll: false,
    });
  };

  const columns: Column<HostEventListItem>[] = [
    {
      key: "event",
      header: "Event",
      primary: true,
      cell: (e) => (
        <div className="min-w-0">
          {sample ? (
            <span className="font-medium text-ink">{e.title}</span>
          ) : (
            <Link
              href={`/host/events/${encodeURIComponent(e.id)}`}
              className="font-medium text-ink underline-offset-2 hover:underline"
            >
              {e.title}
            </Link>
          )}
          <p className="mt-0.5 text-[13px] text-ink-3">
            {formatInZone(e.startsAt, e.timezone)}
          </p>
        </div>
      ),
    },
    {
      key: "status",
      header: "Status",
      cell: (e) => <EventStatusChip status={e.status} />,
    },
    {
      key: "checked",
      header: "Checked in",
      className: "tabular",
      cell: (e) => figure(e, (c) => c.checkedIn),
    },
    {
      key: "released",
      header: "Released",
      className: "tabular",
      cell: (e) => figure(e, (c) => c.released),
    },
    {
      key: "kept",
      header: "Kept",
      className: "tabular",
      cell: (e) => figure(e, (c) => c.kept),
    },
    {
      key: "late",
      header: "Late",
      className: "tabular",
      cell: (e) => figure(e, (c) => c.admittedLate),
    },
    {
      key: "links",
      header: "Records",
      cell: (e) =>
        sample ? (
          <span className="text-ink-3">Signed log, CSV</span>
        ) : (
          <span className="flex flex-wrap gap-x-3 gap-y-1">
            <a
              href={`/log/${encodeURIComponent(e.slug)}`}
              className={linkClass}
            >
              Signed log<span className="sr-only"> of {e.title}</span>
            </a>
            <a href={hostApi.csvUrl(e.id)} download className={linkClass}>
              CSV<span className="sr-only"> export of {e.title}</span>
            </a>
          </span>
        ),
    },
  ];

  return (
    <div className="wrap flex flex-col gap-4">
      <PageHeader eyebrow="Signed records">
        Each event keeps a signed log of every check-in, release and kept hold,
        with its payment hash. Anyone with the link can verify it; you can also
        export a CSV.
      </PageHeader>
      {sample && (
        <section
          className="page-banner slim"
          aria-label="Sample data"
          style={{ marginBottom: 0 }}
        >
          <div>
            <div className="row">
              <span className="demo-chip">Demo data</span>
              <h2>No events yet</h2>
            </div>
            <p>
              Sample data so you can see a filled console. Create your first
              event to replace it.
            </p>
          </div>
          <Link href="/host/events/new" className="btn btn-secondary">
            <Icon name="plus" /> Create an event
          </Link>
        </section>
      )}

      {events.status === "error" && !events.data ? (
        <ErrorBlock
          title="Could not load your events"
          error={events.error}
          onRetry={events.refresh}
        />
      ) : !events.data ? (
        <LoadingBlock label="Loading events" />
      ) : open.length === 0 ? (
        <EmptyBlock
          title="No logs yet"
          action={<ButtonLink href="/host/events">Events</ButtonLink>}
        >
          A log starts when an event is published. Drafts have no guests yet.
        </EmptyBlock>
      ) : (
        <>
          <SectionCard
            title="Logs by event"
            description={
              <>
                Released: freed before the cutoff. Kept: no-shows and late
                arrivals whose hold was settled. Late: admitted after the doors
                closed.
                {dashboards.skipped > 0 &&
                  ` Counts cover your ${DASHBOARD_LIMIT} most recent events.`}
              </>
            }
            flush
          >
            <ResponsiveTable
              caption="Attendance logs"
              columns={columns}
              rows={rows}
              rowKey={(e) => e.id}
              inset
            />
          </SectionCard>

          {selected && !sample && (
            <SectionCard
              title="Match a Luma guest export"
              description="Running the same event on Luma? See who registered there and who holds a bonded seat here."
            >
              <div className="grid gap-5 lg:grid-cols-[260px_minmax(0,1fr)]">
                <EventPicker
                  groups={groups}
                  selected={selected.id}
                  onSelect={select}
                  now={now}
                  label="Event to match"
                />
                <div className="min-w-0">
                  <p className="mb-3 text-[14px] font-medium text-ink">
                    {selected.title}
                  </p>
                  <LumaCsvMatch key={selected.id} event={selected} />
                </div>
              </div>
            </SectionCard>
          )}
        </>
      )}
    </div>
  );
}
