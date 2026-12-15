"use client";
// /host/door: get the door ready for one event. Pick the event (today and upcoming first), then
// make or revoke door links for the phones at the door, open the online check-in code for online
// events, and read the short how-to. The scanner itself is /door/<token> (door-scanner.tsx). A
// testnet host with no events sees the sample events here, with the door tools shown but inert.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { ButtonLink, Chip, Notice, cx, useNow } from "@/components/ui";
import type { DashboardDto } from "@/lib/shared/api";
import { hostApi, type HostEventListItem } from "./api";
import {
  EmptyBlock,
  ErrorBlock,
  LoadingBlock,
  PageHeader,
  SectionCard,
} from "./blocks";
import { demoSample, showDemoData } from "./demo-data";
import { EventStatusChip } from "./events-list";
import { Icon } from "./icon";
import { DoorLinks } from "./share-panel";
import { formatEventRange, formatRelative } from "./time";
import { useResource } from "./use-resource";

type Group = { title: string; events: HostEventListItem[] };

/** Live now, then upcoming (soonest first), then past (latest first); drafts and cancelled last. */
export function groupForDoor(
  events: HostEventListItem[],
  now: number,
): Group[] {
  const live = events
    .filter(
      (e) => e.status === "published" && e.startsAt <= now && e.endsAt > now,
    )
    .sort((a, b) => a.startsAt - b.startsAt);
  const upcoming = events
    .filter((e) => e.status === "published" && e.startsAt > now)
    .sort((a, b) => a.startsAt - b.startsAt);
  const past = events
    .filter(
      (e) =>
        (e.status === "published" || e.status === "completed") &&
        e.endsAt <= now,
    )
    .sort((a, b) => b.startsAt - a.startsAt);
  const other = events
    .filter((e) => e.status === "draft" || e.status === "cancelled")
    .sort((a, b) => b.startsAt - a.startsAt);
  return [
    { title: "Happening now", events: live },
    { title: "Coming up", events: upcoming },
    { title: "Past", events: past },
    { title: "Drafts and cancelled", events: other },
  ].filter((g) => g.events.length > 0);
}

/** An event picker shared by the door and log pages: a list on wide screens, a select on phones. */
export function EventPicker({
  groups,
  selected,
  onSelect,
  now,
  label,
}: {
  groups: Group[];
  selected: string;
  onSelect: (id: string) => void;
  now: number;
  label: string;
}) {
  return (
    <>
      <div className="lg:hidden">
        <label
          htmlFor="event-picker"
          className="text-[13.5px] font-[560] text-ink-2"
        >
          {label}
        </label>
        <select
          id="event-picker"
          value={selected}
          onChange={(e) => onSelect(e.target.value)}
          className="mt-1.5 min-h-10 w-full min-w-0 rounded-[9px] border border-line bg-surface px-3 py-[9px] text-[14.5px] text-ink focus:border-ink focus:shadow-[0_0_0_3px_color-mix(in_srgb,var(--color-ink)_12%,transparent)] focus:outline-none"
        >
          {groups.map((g) => (
            <optgroup key={g.title} label={g.title}>
              {g.events.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.title}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>
      <nav aria-label={label} className="hidden min-w-0 lg:block">
        <div className="flex flex-col gap-4">
          {groups.map((g) => (
            <div key={g.title}>
              <p className="mb-1.5 px-1 font-mono text-[10.5px] uppercase tracking-[0.12em] text-ink-3">
                {g.title}
              </p>
              <ul className="flex flex-col gap-1">
                {g.events.map((e) => {
                  const on = e.id === selected;
                  return (
                    <li key={e.id}>
                      <button
                        type="button"
                        aria-current={on ? "true" : undefined}
                        onClick={() => onSelect(e.id)}
                        className={cx(
                          "w-full rounded-[8px] border px-2.5 py-2 text-left transition-colors",
                          on
                            ? "border-line bg-surface shadow-[var(--ui-shadow-sm)]"
                            : "border-transparent hover:bg-sunken",
                        )}
                      >
                        <span className="block truncate text-[14px] font-medium text-ink">
                          {e.title}
                        </span>
                        <span className="mt-0.5 block text-[12.5px] text-ink-3">
                          {formatRelative(e.startsAt, now)}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      </nav>
    </>
  );
}

export function DoorCheck({
  initialEventId,
}: {
  initialEventId: string | null;
}) {
  const router = useRouter();
  const events = useResource("host-events", (signal) =>
    hostApi.listEvents(signal),
  );
  const now = useNow(60_000);
  const [picked, setPicked] = useState<string | null>(initialEventId);
  const sample = showDemoData(events.data) ? demoSample(now) : null;

  const list = sample ? sample.events : (events.data ?? []);
  const groups = groupForDoor(list, now);
  const ordered = groups.flatMap((g) => g.events);
  const selected = ordered.find((e) => e.id === picked) ?? ordered[0] ?? null;

  const select = (id: string) => {
    setPicked(id);
    // Sample events stay in this page's state only; they have no address of their own.
    if (!sample)
      router.replace(`/host/door?event=${encodeURIComponent(id)}`, {
        scroll: false,
      });
  };

  return (
    <div className="wrap">
      <PageHeader eyebrow="At the door">
        Get the door ready: a door link for each phone that scans tickets, or
        the rotating code for an online event.
      </PageHeader>
      {sample && (
        <section className="page-banner slim" aria-label="Sample data">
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
      ) : !selected ? (
        <EmptyBlock
          title="No events yet"
          action={
            <ButtonLink href="/host/events/new">Create an event</ButtonLink>
          }
        >
          Door links belong to an event. Create one and publish it, then come
          back here.
        </EmptyBlock>
      ) : (
        <div className="grid gap-5 lg:grid-cols-[250px_minmax(0,1fr)]">
          <EventPicker
            groups={groups}
            selected={selected.id}
            onSelect={select}
            now={now}
            label="Event"
          />
          {sample ? (
            <DoorTools
              key={selected.id}
              event={selected}
              now={now}
              sample={
                sample.dashboards.find((d) => d.event.id === selected.id) ??
                null
              }
            />
          ) : (
            <DoorTools key={selected.id} event={selected} now={now} />
          )}
        </div>
      )}
    </div>
  );
}

function DoorTools({
  event,
  now,
  sample,
}: {
  event: HostEventListItem;
  now: number;
  sample?: DashboardDto | null;
}) {
  // A sample event is never fetched: its figures come with it and its door links are not real.
  const demo = sample !== undefined;
  const full = useResource(demo ? null : `event:${event.id}`, (signal) =>
    hostApi.getEvent(event.id, signal),
  );
  const dash = useResource(
    demo || event.status === "draft" ? null : `door-dashboard:${event.id}`,
    (signal) => hostApi.dashboard(event.id, signal),
  );
  const counts = demo ? sample?.counts : dash.data?.counts;
  const page = `/host/events/${encodeURIComponent(event.id)}`;
  const online = event.kind === "online";

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <section aria-label="Selected event" className="card">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <EventStatusChip status={event.status} />
              <Chip tone="neutral">{online ? "Online" : "In person"}</Chip>
            </div>
            <p className="mt-2 break-words text-[18px] font-[580] tracking-[-0.02em] text-ink">
              {event.title}
            </p>
            <p className="mt-0.5 text-[13.5px] text-ink-3">
              {formatEventRange(event.startsAt, event.endsAt, event.timezone)}
              {!online && event.place && <> · {event.place}</>}
            </p>
          </div>
          {!demo && (
            <Link href={page} className="btn btn-ghost btn-sm">
              Event dashboard <Icon name="arrow" />
            </Link>
          )}
        </div>
        {event.status !== "draft" && (
          <dl
            className="stats mt-4"
            style={{ "--stats-cols": 4 } as React.CSSProperties}
          >
            {[
              {
                label: "Seats taken",
                value: `${event.seatsHeld} of ${event.capacity}`,
              },
              { label: "Held now", value: counts?.held ?? "..." },
              { label: "Checked in", value: counts?.checkedIn ?? "..." },
              { label: "Admitted late", value: counts?.admittedLate ?? "..." },
            ].map((f) => (
              <div key={f.label} className="stat">
                <dd className="value">{f.value}</dd>
                <dt className="label">{f.label}</dt>
              </div>
            ))}
          </dl>
        )}
        {dash.status === "error" && !dash.data && (
          <p className="mt-3 text-[13px] text-kept">
            Counts could not be read: {dash.error.message}
          </p>
        )}
      </section>

      {event.status === "draft" ? (
        <Notice tone="info" title="Publish this event first">
          <p>
            Door links and the check-in code work once guests can hold seats.
          </p>
          {!demo && (
            <Link
              href={page}
              className="mt-2 inline-block font-semibold underline underline-offset-2"
            >
              Open the event to publish it
            </Link>
          )}
        </Notice>
      ) : event.status === "cancelled" ? (
        <Notice tone="info" title="This event was cancelled">
          Every hold was released, so there is no one to check in. Revoke any
          door link still active below.
        </Notice>
      ) : (
        online && (
          <SectionCard
            title="Online check-in code"
            description="A 6-digit code that changes every minute. Share it on screen at the start and again at minute 40; guests enter it on their ticket page."
          >
            {demo ? (
              <button type="button" className="btn btn-primary" disabled>
                Show online code
              </button>
            ) : (
              <ButtonLink href={`${page}/code`}>Show online code</ButtonLink>
            )}
          </SectionCard>
        )
      )}

      {event.status !== "draft" && demo && (
        <SectionCard
          title="Door links"
          description="Each phone at the door opens its own link to scan tickets. Links are made for your own events."
        >
          <div className="row">
            <button type="button" className="btn btn-primary" disabled>
              <Icon name="plus" /> Create door link
            </button>
            <span className="demo-chip">Sample</span>
          </div>
        </SectionCard>
      )}

      {event.status !== "draft" &&
        !demo &&
        (full.status === "error" && !full.data ? (
          <ErrorBlock
            title="Could not load the door links"
            error={full.error}
            onRetry={full.refresh}
          />
        ) : !full.data ? (
          <LoadingBlock label="Loading door links" />
        ) : (
          <DoorLinks event={full.data} />
        ))}

      <SectionCard title="At the door">
        <ol className="grid gap-3 text-[14px] text-ink-2 sm:grid-cols-2">
          {(online
            ? [
                "Open the online code on the screen you share and keep it visible for the first minutes.",
                "Guests type the code on their ticket page. Each correct code releases that guest's hold at once.",
                "Show the code again at minute 40 so guests can confirm they stayed.",
                "A guest who cannot enter the code? Check them in by name from a door link.",
              ]
            : [
                "Create one door link per phone and open it on that phone. It needs no sign-in.",
                "Scan each guest's ticket QR. A check-in releases their hold at once: nothing moves.",
                "No ticket? Search by name on the same screen. The log notes which door did it.",
                "No signal? Let the guest in. The scan waits on the phone and is sent when it reconnects.",
              ]
          ).map((t, i) => (
            <li key={t} className="flex gap-3">
              <span
                aria-hidden="true"
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[7px] border border-line bg-sunken font-mono text-[12px] text-ink-2"
              >
                {i + 1}
              </span>
              <span className="leading-snug">{t}</span>
            </li>
          ))}
        </ol>
        {now >= event.endsAt && event.status !== "draft" && (
          <p className="mt-4 text-[13px] text-ink-3">
            This event has ended. Revoke its door links so the phones stop
            working.
          </p>
        )}
      </SectionCard>
    </div>
  );
}
