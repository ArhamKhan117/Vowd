"use client";
// P1: the public, signed attendance log of one event. Ticket ids, payment hashes and outcomes
// only; never names or emails. Anyone can re-check every signature here in their own browser.
import { useState } from "react";
import { Bracketed, Button, Chip, Hash, Notice, Stat } from "@/components/ui";
import type { AttendanceLogDto, AttendanceLogEntryDto } from "@/lib/shared/api";
import { publicApi } from "@/components/host/api";
import { EmptyBlock, ErrorBlock, LoadingBlock, SectionCard } from "@/components/host/blocks";
import { checkinMethodLabel, outcomeLabel } from "@/components/host/status";
import { describeEventTime, formatDayTime, viewerTimeZone, zoneLabel } from "@/lib/client/time";
import { useResource } from "@/components/host/use-resource";
import { BadgesSection } from "./badges-section";
import { verifyAttendanceLog, type VerifyOutcome } from "./verify-log";

export function AttendanceLog({ slug }: { slug: string }) {
  const log = useResource(`log:${slug}`, (signal) => publicApi.log(slug, signal));
  if (log.status === "error" && !log.data) {
    return (
      <ErrorBlock
        title={log.error.status === 404 ? "No attendance log for this event" : "Could not load the attendance log"}
        error={log.error}
        onRetry={log.error.status === 404 ? undefined : log.refresh}
      />
    );
  }
  if (!log.data) return <LoadingBlock label="Loading the attendance log" />;
  return <LogView log={log.data} slug={slug} />;
}

function LogView({ log, slug }: { log: AttendanceLogDto; slug: string }) {
  const [tz] = useState(viewerTimeZone);
  return (
    <div className="flex flex-col gap-6">
      <header>
        <Bracketed className="text-accent">Signed attendance log</Bracketed>
        <h1 className="mt-2 text-[28px] font-semibold leading-tight tracking-tight text-ink [overflow-wrap:anywhere] sm:text-[36px]">{log.title}</h1>
        <p className="mt-2 text-[15px] text-ink-2">{describeEventTime({ startsAt: log.startsAt, endsAt: log.endsAt, hostZone: tz, viewerZone: tz }).viewer}</p>
        {log.hostName && <p className="mt-0.5 text-[15px] text-ink-3">Hosted by {log.hostName}</p>}
        <div className="mt-4 flex flex-wrap items-center gap-x-3 gap-y-2">
          {log.verified ? <Chip tone="released">Verified: signatures and chain intact</Chip> : <Chip tone="kept">Verification failed</Chip>}
          <span className="font-mono text-[12.5px] text-ink-3">
            {log.entries.length} {log.entries.length === 1 ? "entry" : "entries"} / no names or emails
          </span>
        </div>
      </header>

      <section aria-label="Counts" className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Released" value={log.counts.released} hint="checked in or released in time" />
        <Stat label="Kept" value={log.counts.kept} hint={(log.counts.admitted_late ?? 0) > 0 ? `includes ${log.counts.admitted_late} admitted late` : "no-shows"} />
        <Stat label="Returned" value={log.counts.returned} hint="returned automatically" />
        <Stat label="Stayed" value={log.counts.stayed} hint="confirmed later in the event" />
      </section>

      <SectionCard
        title="Entries"
        actions={
          <a
            href={publicApi.logJsonUrl(slug)}
            download={`vowd-log-${slug}.json`}
            className="inline-flex h-9 items-center justify-center rounded-lg border border-line-strong bg-surface px-3 text-[13.5px] font-medium text-ink hover:border-ink-3 hover:bg-sunken"
          >
            Download JSON
          </a>
        }
      >
        {log.entries.length === 0 ? (
          <EmptyBlock title="No outcomes yet">Entries appear as guests check in or release, and when holds are kept or returned.</EmptyBlock>
        ) : (
          <Entries entries={log.entries} tz={tz} />
        )}
      </SectionCard>

      {log.badges && <BadgesSection badges={log.badges} tz={tz} />}

      <VerifyPanel log={log} />
    </div>
  );
}

/**
 * The entries as cards below 1280 px (two across from 768) and as a table above, where all eight
 * columns fit on one line each.
 */
function Entries({ entries, tz }: { entries: AttendanceLogEntryDto[]; tz: string }) {
  const zone = zoneLabel(entries[0]?.at ?? 0, tz);
  return (
    <>
      <div className="hidden xl:block">
        <table className="w-full border-collapse text-left text-[14px]">
          <caption className="sr-only">Attendance log entries</caption>
          <thead>
            <tr className="border-b border-line">
              {["#", "Ticket", "Payment hash", "Method", "Outcome", `Time (${zone})`, "Guest signed", "Vowd signature"].map((h) => (
                <th key={h} scope="col" className="label-mono whitespace-nowrap px-3 py-2.5 font-normal text-ink-3 first:pl-0 last:pr-0">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {entries.map((e) => (
              <tr key={e.seq} className="border-b border-line align-middle transition-colors last:border-0 hover:bg-sunken/50 [&>td]:px-3 [&>td]:py-3 [&>td:first-child]:pl-0 [&>td:last-child]:pr-0">
                <td className="tabular w-10 text-ink-3">{e.seq}</td>
                <td className="whitespace-nowrap font-mono text-[13px] text-ink">{e.ticketId}</td>
                <td>
                  <EntryHash value={e.paymentHash} />
                </td>
                <td className="whitespace-nowrap text-ink">{checkinMethodLabel(e.method)}</td>
                <td>
                  <EntryOutcome outcome={e.outcome} />
                </td>
                <td className="tabular whitespace-nowrap text-ink">{formatDayTime(e.at, tz)}</td>
                <td className="whitespace-nowrap">
                  <GuestSigned value={e.guestSignature} />
                </td>
                <td className="whitespace-nowrap">
                  <VowdSignature value={e.signature} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:hidden" aria-label="Attendance log entries">
        {entries.map((e) => (
          <li key={e.seq} className="min-w-0 rounded-xl border border-line bg-surface px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="tabular font-mono text-[12px] text-ink-3">#{e.seq}</span>
                <span className="font-mono text-[14px] font-medium text-ink">{e.ticketId}</span>
              </span>
              <EntryOutcome outcome={e.outcome} />
            </div>
            <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-2.5 text-[14px]">
              <div className="col-span-2 min-w-0">
                <dt className="text-[12.5px] text-ink-3">Payment hash</dt>
                <dd className="mt-0.5">
                  <EntryHash value={e.paymentHash} />
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-[12.5px] text-ink-3">Method</dt>
                <dd className="mt-0.5 text-ink">{checkinMethodLabel(e.method)}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-[12.5px] text-ink-3">Time ({zone})</dt>
                <dd className="tabular mt-0.5 text-ink">{formatDayTime(e.at, tz)}</dd>
              </div>
              <div className="min-w-0">
                <dt className="text-[12.5px] text-ink-3">Guest signed</dt>
                <dd className="mt-0.5">
                  <GuestSigned value={e.guestSignature} />
                </dd>
              </div>
              <div className="min-w-0">
                <dt className="text-[12.5px] text-ink-3">Vowd signature</dt>
                <dd className="mt-0.5">
                  <VowdSignature value={e.signature} />
                </dd>
              </div>
            </dl>
          </li>
        ))}
      </ul>
    </>
  );
}

function EntryHash({ value }: { value: string | null }) {
  return value ? <Hash value={value} chars={5} className="flex-nowrap whitespace-nowrap" /> : <span className="text-ink-3">None</span>;
}

function EntryOutcome({ outcome }: { outcome: string }) {
  const o = outcomeLabel(outcome);
  return <Chip tone={o.tone}>{o.label}</Chip>;
}

function GuestSigned({ value }: { value: string | null }) {
  return value ? <span className="text-released">Yes</span> : <span className="text-ink-3">No</span>;
}

function VowdSignature({ value }: { value: string }) {
  return (
    <span title={value} className="font-mono text-[12px] text-ink-3">
      {value.slice(0, 10)}...
    </span>
  );
}

function VerifyPanel({ log }: { log: AttendanceLogDto }) {
  const [state, setState] = useState<{ status: "idle" | "running" } | { status: "done"; result: VerifyOutcome }>({ status: "idle" });
  const run = () => {
    if (!globalThis.crypto?.subtle) {
      setState({ status: "done", result: { ok: false, checked: 0, badSeq: 0, reason: "unsupported" } });
      return;
    }
    setState({ status: "running" });
    verifyAttendanceLog(crypto.subtle, log.logPublicKey, log.entries).then(
      (result) => setState({ status: "done", result }),
      () => setState({ status: "done", result: { ok: false, checked: 0, badSeq: 0, reason: "unsupported" } }),
    );
  };
  const reasons = {
    signature: "its Vowd signature does not match",
    chain: "its link to the previous entry is broken",
    body: "it could not be read",
    key: "the public key could not be read",
    unsupported: "this browser cannot check Ed25519 signatures; use a current Chrome, Safari or Firefox, or the steps below",
  } as const;

  return (
    <SectionCard
      title="Check it yourself"
      description="Vowd signs every entry with its log key and chains each entry to the one before, so an entry cannot be changed, removed or reordered without it showing."
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-1.5">
          <p className="label-mono text-ink-3">Vowd log public key ({log.algorithm}, SPKI, base64url)</p>
          <Hash value={log.logPublicKey} chars={12} />
        </div>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
          <Button variant="secondary" onClick={run} loading={state.status === "running"} className="self-start">
            Verify in this browser
          </Button>
          {state.status === "done" && (
            <div className="min-w-0 flex-1">
              {state.result.ok ? (
                <Notice tone="success">
                  Checked {state.result.checked} {state.result.checked === 1 ? "entry" : "entries"} here: every signature is valid and the chain is intact.
                </Notice>
              ) : (
                <Notice tone="error">
                  {state.result.reason === "unsupported" || state.result.reason === "key"
                    ? `Could not verify: ${reasons[state.result.reason]}.`
                    : `Entry ${state.result.badSeq} failed: ${reasons[state.result.reason]}.`}
                </Notice>
              )}
            </div>
          )}
        </div>
        <details className="rounded-lg border border-line bg-sunken px-4 py-3 text-[14px] text-ink-2">
          <summary className="cursor-pointer font-medium text-ink marker:text-ink-3">How to verify without this page</summary>
          <ol className="mt-3 flex list-decimal flex-col gap-1.5 pl-5 leading-relaxed">
            <li>
              Download the JSON. Each entry has a <code className="font-mono text-[13px]">body</code> string and a <code className="font-mono text-[13px]">signature</code> (base64url).
            </li>
            <li>
              Check the signature with Ed25519 over the exact <code className="font-mono text-[13px]">body</code> string, using the public key above (DER SPKI, base64url).
            </li>
            <li>
              Parse each body: its <code className="font-mono text-[13px]">prev_hash</code> must equal SHA-256 (hex) of the previous entry&apos;s{" "}
              <code className="font-mono text-[13px]">body + &quot;.&quot; + signature</code>. Entry 1 has <code className="font-mono text-[13px]">genesis</code>.
            </li>
            <li>
              Where an entry has a guest signature, it is ECDSA P-256 by the guest&apos;s ticket key over <code className="font-mono text-[13px]">signed_message</code>, with the guest key included in
              the body.
            </li>
          </ol>
        </details>
      </div>
    </SectionCard>
  );
}
