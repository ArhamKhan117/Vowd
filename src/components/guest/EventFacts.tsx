"use client";
// When and where, shared by the event page, the ticket and the offer page. The time renders after
// mount only: the viewer's time zone is not known on the server.
import type { ReactNode } from "react";
import { cx } from "@/components/ui";
import { describeEventTime, viewerTimeZone } from "@/lib/client/time";
import { CalendarIcon, PinIcon, VideoIcon } from "./icons";
import { useMounted } from "./hooks";

export function FactRow({ icon, children, className }: { icon: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cx("flex items-start gap-3", className)}>
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-line bg-sunken text-ink-2">{icon}</span>
      <div className="min-w-0 flex-1 pt-[6px] text-[15px] leading-snug text-ink">{children}</div>
    </div>
  );
}

export function EventTimeText({ startsAt, endsAt, timezone }: { startsAt: number; endsAt: number; timezone: string }) {
  const mounted = useMounted();
  if (!mounted) {
    return (
      <span>
        <span aria-hidden="true" className="inline-block h-4 w-56 max-w-full animate-pulse rounded bg-sunken align-middle" />
        <span className="sr-only">Loading time</span>
      </span>
    );
  }
  const t = describeEventTime({ startsAt, endsAt, hostZone: timezone, viewerZone: viewerTimeZone() });
  return (
    <span>
      <span className="font-medium">{t.viewer}</span>
      {t.host && <span className="text-ink-3"> {t.host}</span>}
    </span>
  );
}

export function EventFacts({
  startsAt,
  endsAt,
  timezone,
  kind,
  place,
  callLink,
  divided = false,
}: {
  startsAt: number;
  endsAt: number;
  timezone: string;
  kind: "in_person" | "online";
  place: string;
  callLink?: string | null;
  /** Rendered as rows of a divided list (the parent draws the lines and padding). */
  divided?: boolean;
}) {
  const rows = (
    <>
      <FactRow icon={<CalendarIcon />}>
        <EventTimeText startsAt={startsAt} endsAt={endsAt} timezone={timezone} />
      </FactRow>
      {kind === "online" ? (
        <FactRow icon={<VideoIcon />}>
          {callLink ? (
            <a href={callLink} target="_blank" rel="noopener noreferrer" className="font-medium text-accent underline underline-offset-2">
              Join the call (opens in a new tab)
            </a>
          ) : (
            <span>
              Online. <span className="text-ink-3">Call link appears after you hold your seat.</span>
            </span>
          )}
        </FactRow>
      ) : (
        <FactRow icon={<PinIcon />}>{place || <span className="text-ink-3">Place to be announced</span>}</FactRow>
      )}
    </>
  );
  // As rows of a divided list the parent draws the lines and padding, so no wrapper of our own.
  return divided ? rows : <div className="flex flex-col gap-3">{rows}</div>;
}
