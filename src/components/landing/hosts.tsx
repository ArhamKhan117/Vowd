"use client";
// What hosts get, on the night-sky band: three ways into Vowd on the left (run it, read a public
// log, export a CSV), the host features on the right. Only features Vowd has (README, "What hosts get").
import Link from "next/link";
import { useState } from "react";
import { isMainnetSite } from "@/lib/client/network";

const SNIPPETS: Record<string, { label: string; lines: string[] }> = {
  run: {
    label: "Run",
    lines: [
      "# the whole app with a simulated Fiber network, no Docker",
      "npm install",
      "npm run local          # http://localhost:41000",
      "",
      "# then check every README claim against it",
      "npm run verify",
      "",
      "# the on-chain Fiber scripts and the fnn binary",
      "npm run verify:fiber",
    ],
  },
  log: {
    label: "Public log",
    lines: [
      "# any event's signed attendance log, read with no keys",
      isMainnetSite ? "GET /api/log/<event>" : "GET /api/log/judge-demo",
      "",
      '{ "algorithm": "Ed25519", "logPublicKey": "...",',
      '  "entries": [{ "seq", "ticketId", "paymentHash",',
      '                "outcome", "at", "guestSignature",',
      '                "prevHash", "body", "signature" }] }',
      "",
      "# ticket ids and payment hashes, never names or emails",
    ],
  },
  csv: {
    label: "CSV",
    lines: [
      "# host console, an event, Export CSV",
      "name,email,ticket_id,status,payment_hash,",
      "checkin_method,checkin_at_utc,outcome",
      "",
      "# outcome, in plain words",
      "released (checked in)        kept by host (no-show)",
      "released before the cutoff   returned automatically",
      "event cancelled (nothing moved)",
    ],
  },
};

const FEATURES: { no: string; name: string; detail: string; badge: string; ok?: boolean }[] = [
  { no: "01", name: "Door scanner", detail: "QR scan and check-in by name on any phone", badge: "every event", ok: true },
  { no: "02", name: "Online codes", detail: "A rotating 6-digit code for online sessions", badge: "online", ok: true },
  { no: "03", name: "Waitlist", detail: "A released seat is offered to the next person for two hours", badge: "automatic", ok: true },
  { no: "04", name: "Event rules", detail: "Minimum seats, doors close, approvals, trusted guests", badge: "per event" },
  { no: "05", name: "Kept bonds", detail: "To your node or another, for example a charity's", badge: "per event" },
  {
    no: "06",
    name: "Stablecoin bonds",
    detail: "A dollar stablecoin over its own Fiber channel",
    badge: isMainnetSite ? "not on mainnet yet" : "testnet",
  },
  { no: "07", name: "Attendance badges", detail: "A Spore badge in a checked-in guest's own wallet", badge: "on chain", ok: true },
  { no: "08", name: "Luma alongside", detail: "Bonded seats matched with your Luma guests", badge: "Luma Plus or CSV" },
];

export function Hosts() {
  const [tab, setTab] = useState<keyof typeof SNIPPETS>("run");
  const snippet = SNIPPETS[tab]!;
  return (
    <section className="for-hosts" id="hosts" aria-labelledby="hosts-title">
      <picture className="for-hosts-bg">
        <img src="/landing/stars-1600.webp" srcSet="/landing/stars-900.webp 900w, /landing/stars-1600.webp 1600w" sizes="100vw" alt="" loading="lazy" decoding="async" />
      </picture>
      <div className="for-hosts-inner">
        <div className="for-hosts-head">
          <p className="for-hosts-kicker mono">[05 / For hosts]</p>
          <h2 id="hosts-title" className="for-hosts-title">
            Built for hosts.
            <br />
            <span>Proof at the door.</span>
          </h2>
          <p className="for-hosts-lead">
            A headcount you can plan around and prove. The bond is capped at your cost per head and its basis is shown to guests; guests who show up never pay anything.
          </p>
          <div className="for-hosts-links mono">
            <Link href="/host">Host console</Link>
            <Link href="/how-it-runs">How it runs</Link>
            <Link href="/check">Check this browser</Link>
          </div>
        </div>
        <div className="for-hosts-grid">
          <div className="term">
            <div className="term-bar">
              <span className="term-dots" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              <div className="term-tabs" role="tablist" aria-label="Ways in">
                {Object.entries(SNIPPETS).map(([k, v]) => (
                  <button
                    key={k}
                    id={`hosts-tab-${k}`}
                    type="button"
                    role="tab"
                    aria-selected={tab === k}
                    aria-controls="hosts-term"
                    onClick={() => setTab(k as keyof typeof SNIPPETS)}
                  >
                    {v.label}
                  </button>
                ))}
              </div>
            </div>
            <pre id="hosts-term" className="term-body mono" role="tabpanel" aria-labelledby={`hosts-tab-${tab}`} tabIndex={0}>
              {snippet.lines.map((l, i) => (
                <span key={i} className={l.startsWith("#") ? "c" : undefined}>
                  {l || " "}
                  {"\n"}
                </span>
              ))}
            </pre>
          </div>
          <div className="host-features">
            <p className="host-features-head mono">
              <span>What hosts get</span>
              <span>Where</span>
            </p>
            <ul className="host-features-rows">
              {FEATURES.map((f) => (
                <li key={f.no} className="host-feature">
                  <span className="host-feature-no mono">{f.no}</span>
                  <span className="host-feature-name">
                    <b>{f.name}</b>
                    <span>{f.detail}</span>
                  </span>
                  <span className={`host-feature-badge mono${f.ok ? " ok" : ""}`}>{f.badge}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}
