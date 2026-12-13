"use client";
// The self check-in door page: shows an event's venue code so guests check themselves in from
// their ticket page. Public only for demo events (the judge event and the testnet showcase
// events), whose holds are never kept.
import Link from "next/link";
import { Bracketed, Notice } from "@/components/ui";
import { publicApi } from "@/components/host/api";
import { ErrorBlock, LoadingBlock } from "@/components/host/blocks";
import { formatCode } from "@/components/host/online-code";
import { useResource } from "@/components/host/use-resource";

export function SelfCheckin({ slug }: { slug: string }) {
  const event = useResource(`event:${slug}`, (signal) => publicApi.event(slug, signal));
  const code = useResource(`self-code:${slug}`, (signal) => publicApi.venueCode(slug, signal));

  if (code.status === "error" && !code.data) {
    return (
      <div className="mx-auto max-w-xl">
        <ErrorBlock title={code.error.status === 404 ? "Self check-in is not open for this event" : "Could not load the self check-in code"} error={code.error} onRetry={code.error.status === 404 ? undefined : code.refresh} />
      </div>
    );
  }
  if (!code.data) return <LoadingBlock label="Loading the self check-in code" />;

  return (
    <div className="mx-auto flex max-w-2xl flex-col items-center gap-6 text-center">
      <div className="flex flex-col items-center gap-2">
        <Bracketed className="text-accent">Self check-in</Bracketed>
        {event.data ? (
          <h1 className="text-[26px] font-semibold leading-tight tracking-tight text-ink [overflow-wrap:anywhere] sm:text-[34px]">{event.data.title}</h1>
        ) : (
          <h1 className="sr-only">Self check-in</h1>
        )}
      </div>
      <div className="w-full overflow-hidden rounded-[var(--radius-card)] border border-line bg-surface shadow-[var(--shadow-card)]">
        <div aria-hidden="true" className="flex items-center justify-between border-b border-line bg-sunken/60 px-4 py-2 font-mono text-[11.5px] uppercase tracking-[0.08em] text-ink-3 sm:px-5">
          <span>[ Venue code ]</span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-1.5 w-1.5 rounded-full bg-released" />
            live
          </span>
        </div>
        <div className="bg-grid px-4 py-10 sm:py-14">
          <p className="text-[17px] text-ink sm:text-xl">Enter this code on your ticket page</p>
          <p className="tabular my-6 whitespace-nowrap font-mono text-[52px] font-semibold leading-none tracking-[0.06em] text-ink min-[400px]:text-[60px] sm:text-[112px]">
            <span className="sr-only">Self check-in code </span>
            {formatCode(code.data.code)}
          </p>
          <p className="mx-auto max-w-md text-[14px] text-ink-3">Your ticket signs the code with its key, and your hold is released at once. Nothing moves.</p>
        </div>
      </div>
      <div className="w-full text-left">
        <Notice tone="info">This page is open to everyone for Vowd&apos;s demo events only. Their holds are returned automatically 2 hours after the lock and are never kept.</Notice>
      </div>
      {event.data && (
        <Link href={publicApi.guestEventUrl(slug)} className="text-[14px] font-medium text-accent underline underline-offset-2">
          Back to the event page
        </Link>
      )}
    </div>
  );
}
