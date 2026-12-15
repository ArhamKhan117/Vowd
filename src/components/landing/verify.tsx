"use client";
// The public signed attendance log. On testnet it reads the judge event's log live and checks it in
// this browser on request (WebCrypto: Ed25519 signatures plus the SHA-256 chain, as on the log page).
// Mainnet logs belong to invite-only events, so the section describes them without a link.
import Link from "next/link";
import { useState } from "react";
import { publicApi } from "@/components/host/api";
import { outcomeLabel } from "@/components/host/status";
import { formatInZone } from "@/components/host/time";
import { useResource } from "@/components/host/use-resource";
import { verifyAttendanceLog, type VerifyOutcome } from "@/components/public/verify-log";
import { isMainnetSite } from "@/lib/client/network";
import { Ruler } from "./deco";
import { useMounted } from "./live-data";

const SLUG = "judge-demo";
const SHOWN = 5;

type Check = { state: "idle" } | { state: "running" } | { state: "done"; result: VerifyOutcome } | { state: "failed" };

const CHECKS: { title: string; body: string; href: string; label: string }[] = [
  {
    title: "Ed25519 signatures",
    body: "Every entry is signed with Vowd's log key; a browser checks each one with WebCrypto, no keys needed.",
    href: isMainnetSite ? "/how-it-runs" : `/log/${SLUG}`,
    label: isMainnetSite ? "How it runs" : "Open the log",
  },
  {
    title: "SHA-256 chain",
    body: "Each entry carries the hash of the one before, so none can be removed, changed or reordered unseen.",
    href: isMainnetSite ? "/how-it-runs" : `/log/${SLUG}`,
    label: isMainnetSite ? "How it runs" : "Check the chain",
  },
  {
    title: "Guest signatures",
    body: "A check-in carries the guest's own signature, made by the ticket key in their browser.",
    href: isMainnetSite ? "/#guests" : `/e/${SLUG}`,
    label: isMainnetSite ? "Who holds what" : "Try a check-in",
  },
  {
    title: "CSV export",
    body: "Hosts download every RSVP and its outcome as a CSV for a sponsor or a grant committee.",
    href: "/host",
    label: "Host console",
  },
];

export function Verify() {
  return (
    <section className="verify" id="log" aria-labelledby="log-title">
      <Ruler className="verify-ruler left" marks={14} />
      <Ruler className="verify-ruler right" marks={14} />
      <div className="verify-inner">
        <div className="verify-art">
          <img src="/landing/satellite-860.webp" alt="" width={860} height={470} loading="lazy" decoding="async" />
        </div>
        {isMainnetSite ? <MainnetRow /> : <LiveLog />}
        <div className="verify-checks">
          {CHECKS.map((c) => (
            <div key={c.title} className="verify-check">
              <h3>{c.title}</h3>
              <p>{c.body}</p>
              <Link href={c.href} className="mono">
                {c.label} <span aria-hidden="true">-&gt;</span>
              </Link>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

function Title() {
  return (
    <h2 id="log-title" className="verify-title">
      Records you can
      <br />
      check from <span>afar.</span>
    </h2>
  );
}

const SIDE =
  "Every outcome goes into the event's public attendance log: ticket ids and payment hashes, never names or emails. Each entry is signed and chained to the one before, so anyone can check it without trusting Vowd.";

function MainnetRow() {
  return (
    <div className="verify-row">
      <div>
        <p className="verify-kicker mono">Verify / Mainnet / One log per event</p>
        <Title />
      </div>
      <div className="verify-side">
        <p>{SIDE}</p>
        <p>Mainnet events are invite only: each one&apos;s log lives at /log/ followed by the event&apos;s name, and its host shares the link.</p>
      </div>
    </div>
  );
}

function LiveLog() {
  const log = useResource(`landing-log:${SLUG}`, (signal) => publicApi.log(SLUG, signal));
  const mounted = useMounted();
  const [check, setCheck] = useState<Check>({ state: "idle" });

  const run = () => {
    if (!log.data) return;
    if (!globalThis.crypto?.subtle) {
      setCheck({ state: "failed" });
      return;
    }
    setCheck({ state: "running" });
    verifyAttendanceLog(crypto.subtle, log.data.logPublicKey, log.data.entries).then(
      (result) => setCheck({ state: "done", result }),
      () => setCheck({ state: "failed" }),
    );
  };

  const count = log.data?.entries.length;
  const entries = log.data ? log.data.entries.slice(-SHOWN).reverse() : [];
  const kicker = count !== undefined ? `${count} ${count === 1 ? "entry" : "entries"} in the judge log` : log.status === "error" ? "Log offline" : "Reading the log";
  return (
    <>
      <div className="verify-row">
        <div>
          <p className="verify-kicker mono">Verify / Testnet / {kicker}</p>
          <Title />
        </div>
        <div className="verify-side">
          <p>{SIDE}</p>
          <div className="verify-actions">
            <button type="button" className="l-btn l-btn-mono" onClick={run} disabled={!log.data || log.data.entries.length === 0 || check.state === "running"}>
              Verify in this browser
            </button>
            <Link className="l-btn l-btn-dash" href={`/log/${SLUG}`}>
              Open the signed log
            </Link>
          </div>
        </div>
      </div>
      <div className="verify-log mono">
        <div className="verify-log-head">
          <span>Log / {SLUG}</span>
          <span aria-live="polite" className={check.state === "done" ? (check.result.ok ? "ok" : "bad") : check.state === "failed" ? "bad" : undefined}>
            {check.state === "idle" && "Ed25519 signatures and a SHA-256 chain"}
            {check.state === "running" && "Checking in this browser..."}
            {check.state === "done" &&
              (check.result.ok
                ? `Verified here: ${check.result.checked} ${check.result.checked === 1 ? "entry" : "entries"}, signatures and chain`
                : `Check failed at entry #${check.result.badSeq} (${check.result.reason})`)}
            {check.state === "failed" && "This browser cannot run the check"}
          </span>
        </div>
        {!log.data && log.status !== "error" && (
          <p className="verify-log-note" role="status">
            Reading the log...
          </p>
        )}
        {!log.data && log.status === "error" && (
          <p className="verify-log-note" role="status">
            {log.error.status === 404 ? "The judge event has no log yet." : "Could not read the log right now."}{" "}
            <button type="button" className="verify-log-retry" onClick={log.refresh}>
              Try again
            </button>
          </p>
        )}
        {log.data && entries.length === 0 && <p className="verify-log-note">No outcomes recorded yet. The first check-in or release adds one.</p>}
        {entries.length > 0 && (
          <ol className="verify-log-rows">
            {entries.map((e) => (
              <li key={e.seq}>
                <span className="seq">#{e.seq}</span>
                <span className="ticket">{e.ticketId}</span>
                <span className="hash" title={e.paymentHash ?? undefined}>
                  {e.paymentHash ? `${e.paymentHash.slice(0, 10)}...${e.paymentHash.slice(-6)}` : "no hash"}
                </span>
                <span className="at">{mounted ? `${formatInZone(e.at, "UTC", { weekday: false })} UTC` : ""}</span>
                <span className={`outcome ${outcomeLabel(e.outcome).tone}`}>{outcomeLabel(e.outcome).label}</span>
              </li>
            ))}
          </ol>
        )}
      </div>
    </>
  );
}
