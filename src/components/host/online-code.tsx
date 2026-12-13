"use client";
// H7: the rotating 6-digit check-in code for online events, made to be screen-shared. The code
// changes every minute and the server accepts the current and the previous one.
import Link from "next/link";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Button, Notice, cx, useNow } from "@/components/ui";
import type { OnlineCodeDto } from "@/lib/shared/api";
import { ApiClientError, hostApi } from "./api";
import { ErrorBlock, LoadingBlock } from "./blocks";
import { Icon } from "./icon";
import { formatRelative } from "./time";
import { useResource } from "./use-resource";

interface CodeState {
  code: OnlineCodeDto;
  /** serverNow - localNow when the code arrived. */
  skew: number;
}

/** Fetches the code, then again when it rotates, and at least every 10 s for the counts. */
function useRotatingCode(eventId: string) {
  const [state, setState] = useState<CodeState | null>(null);
  const [error, setError] = useState<ApiClientError | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const ctrl = new AbortController();
    const tick = () => {
      hostApi.onlineCode(eventId, ctrl.signal).then(
        ({ data, serverDate }) => {
          if (stopped) return;
          const localNow = Date.now();
          const skew = serverDate !== null ? serverDate - localNow : 0;
          setState({ code: data, skew });
          setError(null);
          const untilRotate = data.rotatesAt - (localNow + skew) + 300;
          timer = setTimeout(tick, Math.max(1_000, Math.min(untilRotate, 10_000)));
        },
        (err: unknown) => {
          if (stopped) return;
          setError(err instanceof ApiClientError ? err : new ApiClientError(0, "unknown", "Could not load the code."));
          timer = setTimeout(tick, 5_000);
        },
      );
    };
    tick();
    return () => {
      stopped = true;
      ctrl.abort();
      if (timer) clearTimeout(timer);
    };
  }, [eventId]);
  return { state, error };
}

/** Time to the start from a negative minute of the event: "45 min", "3h 20m", "2d 4h". */
function untilStart(minute: number): string {
  return formatRelative(-minute * 60_000, 0).replace(/^in /, "");
}

export function formatCode(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}

export function OnlineCode({ eventId }: { eventId: string }) {
  const event = useResource(`event:${eventId}`, (signal) => hostApi.getEvent(eventId, signal));
  const { state, error } = useRotatingCode(eventId);
  const now = useNow(250);
  const stage = useRef<HTMLDivElement>(null);
  const [fullscreen, setFullscreen] = useState(false);

  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement !== null);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void stage.current?.requestFullscreen?.().catch(() => undefined);
  };

  if (!state && error) {
    return (
      <div className="wrap narrow">
        <ErrorBlock title={error.status === 404 ? "No check-in code for this event" : "Could not load the code"} error={error} />
        <Link href={`/host/events/${encodeURIComponent(eventId)}`} className="mt-4 inline-block text-[14px] font-medium text-accent underline underline-offset-2">
          Back to the dashboard
        </Link>
      </div>
    );
  }
  if (!state) return <LoadingBlock label="Loading the check-in code" />;

  const { code, skew } = state;
  const serverNow = now + skew;
  const windowMs = Math.max(1, code.rotatesAt - code.windowStartedAt);
  const left = Math.max(0, code.rotatesAt - serverNow);
  const minute = code.minuteOfEvent;
  const stayedWindow = minute >= 38 && minute <= 48;
  const title = event.data?.title;

  return (
    <div className="wrap grid gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link href={`/host/events/${encodeURIComponent(eventId)}`} className="btn btn-ghost btn-sm">
          <Icon name="arrow" className="rotate-180" /> Back to the dashboard
        </Link>
        <Button variant="secondary" size="sm" onClick={toggleFullscreen}>
          {fullscreen ? "Exit full screen" : "Full screen"}
        </Button>
      </div>

      <div
        ref={stage}
        className={cx(
          "flex flex-col items-center justify-center rounded-[var(--ui-radius)] border border-line bg-surface px-4 py-10 text-center shadow-[var(--ui-shadow-sm)] sm:px-8 sm:py-14",
          fullscreen && "h-full rounded-none border-0 bg-paper",
        )}
      >
        <p className="mb-3 inline-flex items-center gap-2 font-mono text-[10.5px] font-medium uppercase tracking-[0.12em] text-ink-3">
          <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-released motion-safe:animate-pulse" />
          Online check-in
        </p>
        {/* The top bar holds the page heading; the event's name stays inside the stage so full screen shows it. */}
        <p className="mb-2 max-w-3xl break-words text-[16px] font-[580] tracking-[-0.015em] text-ink-2 sm:text-[19px]">{title ?? "Online check-in code"}</p>
        <p className="text-[17px] text-ink sm:text-[24px]">Enter this code on your ticket page</p>
        <p aria-live="polite" aria-atomic="true" className="tabular my-7 font-mono text-[60px] font-semibold leading-none tracking-[0.08em] text-ink sm:my-10 sm:text-[140px]">
          <span className="sr-only">Check-in code </span>
          {formatCode(code.code)}
        </p>
        <div className="w-full max-w-md">
          <div className="h-1.5 overflow-hidden rounded-full bg-sunken" aria-hidden="true">
            <div className="h-full rounded-full bg-ink transition-[width] duration-200 ease-linear" style={{ width: `${(left / windowMs) * 100}%` }} />
          </div>
          <p className="tabular mt-2 font-mono text-[12.5px] text-ink-3">New code in {Math.ceil(left / 1000)} s</p>
        </div>

        <dl className="stats mt-8 w-full max-w-lg text-left" style={{ "--stats-cols": 3 } as CSSProperties}>
          {/* Before the start the countdown spans the first row on phones, so "4d 10h" never wraps. */}
          <div className={cx("stat", minute < 0 && "max-sm:col-span-2")}>
            <dt className="label whitespace-nowrap">{minute < 0 ? "Starts in" : "Minute"}</dt>
            <dd className="value order-first whitespace-nowrap">{minute < 0 ? untilStart(minute) : minute}</dd>
          </div>
          <div className="stat">
            <dt className="label">Joined</dt>
            <dd className="value order-first">{code.joined}</dd>
          </div>
          <div className="stat">
            <dt className="label">Stayed</dt>
            <dd className="value order-first">{code.stayed}</dd>
          </div>
        </dl>

        <div className="mt-6 w-full max-w-lg text-left">
          {stayedWindow ? (
            <Notice tone="success" title="Minute 40: show this code again now">
              Guests who enter it now are recorded as stayed.
            </Notice>
          ) : (
            <p className="text-center text-[14px] text-ink-3">Show the code at the start, and again at minute 40 so guests can confirm they stayed.</p>
          )}
        </div>
        {error && <p className="mt-4 text-[13px] text-held">Reconnecting: {error.message}</p>}
      </div>
    </div>
  );
}
