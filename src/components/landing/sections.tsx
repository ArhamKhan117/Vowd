// The landing page's two blueprint sections: the problem Vowd solves, and how one seat works.
// Every claim follows README.md and SECURITY.md.
import Link from "next/link";
import type { ReactNode } from "react";
import { assetWords, isMainnetSite } from "@/lib/client/network";
import { Chip, CrossBoxes, Pixels, Screw, Ticks } from "./deco";

/* ---------- 01 The problem ---------- */

const STACK = ["Fiber hold invoices", "fiber-js in the browser", "Passkey wallet", "fnn v0.10.1", "Watchtower", "Ed25519 signed log", "Spore badges", "CKB"];

export function SectionTab({ children }: { children: ReactNode }) {
  return (
    <div className="bp-tab mono">
      <span>{children}</span>
    </div>
  );
}

export function Problem() {
  return (
    <section className="bp" id="problem" aria-labelledby="problem-title">
      <div className="bp-frame">
        <SectionTab>[01 / The problem]</SectionTab>
        <div className="bp-row bp-row-top" aria-hidden="true">
          <div className="bp-cell bp-cell-chip">
            <Ticks count={9} className="bp-ticks-a" />
            <Chip className="bp-chip" />
            <CrossBoxes count={3} className="bp-cross" />
            <Ticks count={9} className="bp-ticks-b" />
          </div>
          <div className="bp-cell" />
          <div className="bp-cell bp-cell-img">
            <img src="/landing/halftone-clouds-b.webp" alt="" loading="lazy" decoding="async" />
          </div>
        </div>
        <div className="bp-row bp-row-main">
          <div className="bp-side bp-side-left" aria-hidden="true">
            <img src="/landing/halftone-clouds-a.webp" alt="" loading="lazy" decoding="async" />
          </div>
          <div className="bp-center">
            <p className="bp-label mono">[A refundable bond for every free seat]</p>
            <h2 id="problem-title" className="bp-title">
              <span>free to reserve,</span>
              <span className="dim">free to attend.</span>
            </h2>
            <p className="bp-lead">
              Free events often see only about half their RSVPs walk in, so food, rooms and waitlists are planned on guesswork. Vowd makes a seat count with a small
              refundable bond: guests who show up never pay anything, and a seat released in time goes to the waitlist.
            </p>
            <div className="bp-actions">
              <a className="l-btn l-btn-ink" href="#how">
                How it works
              </a>
              <Link className="l-btn l-btn-line" href="/how-it-runs">
                How it runs
              </Link>
            </div>
          </div>
          <div className="bp-side bp-side-right" aria-hidden="true">
            <Screw className="bp-screw" />
            <Screw className="bp-screw" />
          </div>
        </div>
        <div className="bp-row bp-row-strip">
          <p className="bp-strip-label mono">Built on Fiber {isMainnetSite ? "mainnet" : "testnet"}</p>
          <div className="bp-marquee" role="img" aria-label={`Built with ${STACK.join(", ")}`}>
            <div className="bp-marquee-track" aria-hidden="true">
              {[...STACK, ...STACK].map((s, i) => (
                <span key={i} className="bp-tech mono">
                  <i />
                  {s}
                </span>
              ))}
            </div>
          </div>
          <div className="bp-cell bp-cell-pixels" aria-hidden="true">
            <Pixels seed={11} cols={16} rows={8} />
          </div>
        </div>
        <div className="bp-row bp-row-stats">
          <div className="bp-cell bp-cell-img dark" aria-hidden="true">
            <img src="/landing/halftone-bridge.webp" alt="" loading="lazy" decoding="async" />
          </div>
          <Stat figure="13 ms" label="to cancel a hold when the door scans" />
          <Stat figure="0 CKB" label="moved or charged at check-in" />
          <div className="bp-cell bp-cell-note">
            <p className="mono">Source</p>
            <p>Vowd&apos;s measured runs on Fiber testnet (fnn v0.10.1, desktop Chrome). The guest&apos;s screen shows the release 0.85 to 1.04 s after the scan.</p>
            <Chip className="bp-chip-sm" />
          </div>
        </div>
      </div>
    </section>
  );
}

function Stat({ figure, label }: { figure: string; label: string }) {
  return (
    <div className="bp-cell bp-stat">
      <span className="bp-stat-figure">{figure}</span>
      <span className="bp-stat-label mono">{label}</span>
    </div>
  );
}

/* ---------- 02 How it works ---------- */

const STEPS: { no: string; kicker: string; title: string; body: string; chain: string; img: string; pos?: string }[] = [
  {
    no: "01",
    kicker: "Reserve",
    title: "Reserve with one passkey",
    body: "Answer one question, give a name and an email, tap Reserve. One passkey prompt starts a Fiber node inside the page: no wallet app, no seed phrase, no faucet.",
    chain: "Wallet from a passkey",
    img: "/landing/hall-900.webp",
  },
  {
    no: "02",
    kicker: "Hold",
    title: "A bond, held not charged",
    body: `Vowd's treasury sends the wallet ${assetWords} and it opens a channel to Vowd's hub. The bond is locked as a Fiber hold invoice paid from that channel, so the money stays in it, held.`,
    chain: "Hold invoice on the host's node",
    img: "/landing/library-900.webp",
    pos: "70% 50%",
  },
  {
    no: "03",
    kicker: "Door",
    title: "Scanned in, released",
    body: "The host scans the guest's signed QR on any phone; online guests type a rotating 6-digit code. The hold is cancelled at once: nothing moves and the fee is 0.",
    chain: "cancel_invoice in 13 ms",
    img: "/landing/aqueduct-900.webp",
  },
  {
    no: "04",
    kicker: "Release",
    title: "Can't come? Release it free",
    body: "Before the host's cutoff the guest gives the seat back with one tap and the hold is cancelled. The seat is offered to the next person on the waitlist for two hours.",
    chain: "Seat offered to the waitlist",
    img: "/landing/stars-900.webp",
    pos: "30% 50%",
  },
  {
    no: "05",
    kicker: "Keep",
    title: "A no-show's bond is kept",
    body: "After the end plus grace, a no-show's hold is settled to the host's node, and only if someone checked in or the host confirmed the event took place. A hash with a check-in is never settled.",
    chain: "settle_invoice after the grace",
    img: "/landing/temple-900.webp",
    pos: "80% 60%",
  },
  {
    no: "06",
    kicker: "Guard",
    title: "Every hold resolves in time",
    body: "Vowd reads each hold's real expiry from the node and resolves it at least 30 minutes before Fiber's own fail-back point. On every start the worker rebuilds each hold from node state.",
    chain: "Deadline guard and reconciliation",
    img: "/landing/bridge-900.webp",
  },
];

export function HowItWorks() {
  return (
    <section className="bp bp-how" id="how" aria-labelledby="how-title">
      <div className="bp-frame">
        <SectionTab>[02 / How it works]</SectionTab>
        <div className="bp-row bp-head">
          <h2 id="how-title" className="bp-h2">
            From one passkey tap
            <br />
            <span className="dim">to a seat at the door.</span>
          </h2>
          <p className="bp-head-note">
            Six steps, each one a real Fiber call or check. The guest&apos;s browser runs its own node; the host&apos;s node receives the hold; Vowd routes it, guards it and
            records the outcome.
          </p>
        </div>
        <ol className="steps-grid">
          {STEPS.map((s) => (
            <li key={s.no} className="step-card">
              <div className="step-img">
                <img src={s.img} alt="" loading="lazy" decoding="async" style={s.pos ? { objectPosition: s.pos } : undefined} />
                <span className="step-no mono">{s.no}</span>
              </div>
              <div className="step-text">
                <p className="step-kicker mono">{s.kicker}</p>
                <h3>{s.title}</h3>
                <p className="step-body">{s.body}</p>
                <p className="step-chain mono">
                  <i aria-hidden="true" />
                  {s.chain}
                </p>
              </div>
            </li>
          ))}
        </ol>
        <div className="bp-row step-after">
          <div className="step-after-img" aria-hidden="true">
            <img src="/landing/snow-900.webp" alt="" loading="lazy" decoding="async" />
          </div>
          <div className="step-after-text">
            <p className="step-kicker mono">And after</p>
            <h3>Every outcome goes into a signed log</h3>
            <p>
              Released, kept or returned, each outcome is appended to the event&apos;s public attendance log, signed with Ed25519 and chained by SHA-256. The host also gets a
              CSV of every RSVP and how it ended.
            </p>
          </div>
          <div className="step-after-deco" aria-hidden="true">
            <CrossBoxes count={2} />
            <Ticks count={7} />
          </div>
        </div>
      </div>
    </section>
  );
}
