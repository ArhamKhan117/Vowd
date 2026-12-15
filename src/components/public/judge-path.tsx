"use client";
// The judge path on the landing page: the standing judge event (always open, holds returned
// automatically after 2 hours and never kept) and its self check-in page, plus the host side.
// It sits on the landing page's dark picture band, inside a dark-theme wrapper, so it uses the tokens.
import Link from "next/link";
import type { ReactNode } from "react";
import { MockLabel, Spinner } from "@/components/ui";
import { formatCkb } from "@/lib/shared/units";
import { hostApi, publicApi } from "@/components/host/api";
import { DemoHostButton } from "@/components/host/demo-login";
import { useResource } from "@/components/host/use-resource";
import { usePublicConfig } from "@/lib/client/public-config";

const btnBase =
  "inline-flex min-h-11 items-center justify-center gap-3 rounded-[2px] border px-4 font-mono text-[12.5px] font-medium tracking-[0.01em] whitespace-nowrap no-underline transition-colors";
const primaryBtn = `${btnBase} border-[#f6f6f4] bg-[#f6f6f4] text-[#0b0c0e] hover:bg-white`;
const frameBtn = `${btnBase} border-white/55 bg-transparent text-white hover:border-white hover:bg-white/10`;

function PathCard({ role, time, children }: { role: string; time: string; children: ReactNode }) {
  return (
    <div className="flex flex-col bg-[rgba(10,8,14,0.78)] p-5 backdrop-blur-[6px] sm:p-6">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-3 font-mono text-[11.5px] uppercase tracking-[0.06em]">
        <span className="text-accent">
          <span aria-hidden="true" className="text-ink-3">
            [{" "}
          </span>
          {role}
          <span aria-hidden="true" className="text-ink-3">
            {" "}]
          </span>
        </span>
        <span className="text-ink-3">{time}</span>
      </div>
      {children}
    </div>
  );
}

function Steps({ children }: { children: ReactNode }) {
  return <ol className="mt-4 flex flex-col gap-3 text-[14.5px] leading-relaxed text-ink-2 [counter-reset:step]">{children}</ol>;
}

function Step({ children }: { children: ReactNode }) {
  return (
    <li className="grid grid-cols-[2.25rem_minmax(0,1fr)] gap-1 [counter-increment:step] before:pt-[3px] before:font-mono before:text-[12px] before:text-ink-3 before:content-['0'_counter(step)]">
      <span>{children}</span>
    </li>
  );
}

export function JudgePath() {
  const cfg = usePublicConfig();
  const ev = useResource("judge-event", (signal) => publicApi.judgeEvent(signal));
  const demoStatus = useResource("demo-login-status", (signal) => hostApi.demoLoginStatus(signal));
  const demo = demoStatus.status === "ok" && demoStatus.data.enabled;
  const selfCheckin = ev.data ? (ev.data.selfCheckinUrl ?? `/door/self/${encodeURIComponent(ev.data.slug)}`) : null;

  return (
    <div className="grid gap-px border border-white/15 bg-white/15 md:grid-cols-2">
      <PathCard role="As a guest" time="about 3 minutes in a new browser">
        {ev.status === "loading" && !ev.data && (
          <p className="flex items-center gap-2 text-[14px] text-ink-3" role="status">
            <Spinner className="h-4 w-4" /> Finding the judge event...
          </p>
        )}
        {ev.status === "error" && !ev.data && (
          <p className="text-[14px] text-ink-2" role="status">
            {ev.error.status === 404 ? "Judge event not set up yet." : `Could not load the judge event: ${ev.error.message}`}
          </p>
        )}
        {ev.data && (
          <>
            <h3 className="text-[19px] font-semibold tracking-tight text-ink">{ev.data.title}</h3>
            <p className="mt-1.5 font-mono text-[12px] leading-relaxed text-ink-3">
              <span className="tabular text-ink-2">
                {ev.data.seatsHeld} of {ev.data.capacity}
              </span>{" "}
              seats held / {formatCkb(ev.data.bondShannons)} bond / returned automatically after 2 hours, never kept
            </p>
          </>
        )}
        <Steps>
          <Step>Open the judge event and reserve a seat. One passkey prompt creates a wallet in your browser.</Step>
          <Step>
            Vowd sends test CKB, your wallet opens a channel to Vowd&apos;s hub, and your hold locks.
            <span className="mt-1.5 block">
              <MockLabel>test CKB from Vowd&apos;s treasury</MockLabel>
            </span>
          </Step>
          <Step>Enter the code from the self check-in page on your ticket and watch it flip to Released.</Step>
        </Steps>
        {ev.data && (
          <div className="mt-auto flex flex-col gap-3 pt-6 sm:flex-row sm:flex-wrap">
            <Link href={publicApi.guestEventUrl(ev.data.slug)} className={primaryBtn}>
              Open the judge event
            </Link>
            {selfCheckin && (
              <Link href={selfCheckin} className={frameBtn}>
                Self check-in page
              </Link>
            )}
          </div>
        )}
      </PathCard>

      <PathCard role="As a host" time="about 2 minutes">
        <h3 className="text-[19px] font-semibold tracking-tight text-ink">Run your own event</h3>
        <Steps>
          {demo ? (
            <Step>Start a labelled demo host account. No email needed.</Step>
          ) : (
            <Step>
              Sign in with any email address.
              {cfg?.emailDelivery === "dev_mailbox" && (
                <span className="mt-1.5 block">
                  <MockLabel>email opens in a dev mailbox</MockLabel>
                </span>
              )}
            </Step>
          )}
          <Step>
            Choose Vowd&apos;s demo host node and create an event.
            <span className="mt-1.5 block">
              <MockLabel>receiving node operated by Vowd</MockLabel>
            </span>
          </Step>
          <Step>Watch the dashboard live, open a door link on your phone to scan tickets, and share the signed attendance log.</Step>
        </Steps>
        {demo ? (
          <div className="mt-auto flex flex-col gap-3 pt-6">
            <DemoHostButton variant="primary" size="md" className="sm:items-start" />
            <Link href="/host/login" className="self-start text-[14px] font-medium text-accent underline underline-offset-2 hover:text-accent-hover">
              Or sign in with email
            </Link>
          </div>
        ) : (
          <div className="mt-auto flex flex-col gap-3 pt-6 sm:flex-row">
            <Link href="/host/login" className={primaryBtn}>
              Sign in as a host
            </Link>
          </div>
        )}
      </PathCard>
    </div>
  );
}
