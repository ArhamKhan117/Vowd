"use client";
// Who holds what: the guest's money stays in the guest's channel, the host's node receives only a
// no-show's bond, Vowd routes, guards and records, and the passkey restores the wallet. Facts follow
// README.md ("Custody", "Built for reliability") and SECURITY.md.
import { useState, type KeyboardEvent, type ReactNode } from "react";
import { isMainnetSite } from "@/lib/client/network";

type Tab = { key: string; label: string; title: string; body: string; features: [string, string][]; img: string; pos: string; card: ReactNode };

const BOND = isMainnetSite ? "10 CKB" : "100 CKB";

const TABS: Tab[] = [
  {
    key: "hold",
    label: "Your hold",
    title: "The money stays in your channel",
    body: "The bond is a hold in the guest's own channel until it is released or kept. The wallet's keys come from a passkey inside the browser, and Vowd never sees them.",
    features: [
      ["Hold", "Locked in your own channel"],
      ["Check-in", "Released at once, fee 0"],
      ["Cutoff", "Release free before it"],
      ["Worst case", "The hold comes back on its own"],
    ],
    img: "/landing/snow-900.webp",
    pos: "70% 40%",
    card: (
      <MockCard title="Your ticket" badge="Held">
        <MockRow k="Bond" v={`${BOND}, refundable`} />
        <MockRow k="Where" v="your own channel" />
        <MockRow k="Release free" v="until the cutoff" />
        <MockRow k="Worst case" v="comes back on its own" />
        <MockFoot>QR signed by your ticket key</MockFoot>
      </MockCard>
    ),
  },
  {
    key: "host",
    label: "Host's node",
    title: "The host receives kept bonds only",
    body: "The host's own Fiber node receives each hold through a private channel from Vowd's hub. It receives a bond only when a hold is kept: a no-show's after the end plus grace, or a late arrival's (or its late share) at an event whose doors close.",
    features: [
      ["Receives", "Kept bonds, nothing else"],
      ["When", "After the end plus grace"],
      ["Token", "Invoice-only, held by Vowd"],
      ["Elsewhere", "Another node per event, such as a charity's"],
    ],
    img: "/landing/hall-900.webp",
    pos: "50% 50%",
    card: (
      <MockCard title="Receiving node" badge="Invoice-only">
        <MockRow k="Invoices" v="create, read, cancel, settle" />
        <MockRow k="Node info" v="read" />
        <MockRow k="Channels" v="refused" />
        <MockRow k="Payments, peers" v="refused" />
        <MockFoot>Biscuit token, checked by fnn</MockFoot>
      </MockCard>
    ),
  },
  {
    key: "vowd",
    label: "Vowd",
    title: "Vowd routes, guards and records",
    body: "Vowd runs the hub that routes every hold and keeps each preimage sealed. Its state machine never settles a payment hash with a recorded check-in, and check-ins carry the guest's signature.",
    features: [
      ["Hub", "Routes every hold, fee 0"],
      ["Preimages", "Sealed with AES-256-GCM"],
      ["Rule", "No settle after a check-in"],
      ["Log", "Signed and hash-chained"],
    ],
    img: "/landing/aqueduct-900.webp",
    pos: "50% 50%",
    card: (
      <MockCard title="Hold at the door" badge="Guarded">
        <MockRow k="Check-in" v="signed by the guest" />
        <MockRow k="Hold" v="cancelled" />
        <MockRow k="Settle" v="refused for this hash" />
        <MockRow k="Log entry" v="released" mono />
        <MockFoot>A checked-in hash is never settled</MockFoot>
      </MockCard>
    ),
  },
  {
    key: "recovery",
    label: "Recovery",
    title: "The passkey restores your wallet",
    body: "Each browser node streams its channel states to Vowd's watchtower. Clear the browser and the passkey restores the same wallet; the old channel's money comes back to it about four hours later.",
    features: [
      ["Watchtower", "Guards the channel after the tab closes"],
      ["Old state", "Claimed for the guest"],
      ["Passkey", "Restores the same wallet"],
      ["Limit", "Vowd runs the hub and the tower"],
    ],
    img: "/landing/temple-900.webp",
    pos: "85% 60%",
    card: (
      <MockCard title="Wallet restored" badge="Same key">
        <MockRow k="Passkey" v="same wallet" />
        <MockRow k="Old channel" v="closed by the hub" />
        <MockRow k="Settled" v="after about 4 hours" />
        <MockRow k="Forwarded" v="to your wallet" />
        <MockFoot>Run on testnet and mainnet</MockFoot>
      </MockCard>
    ),
  },
];

function MockCard({ title, badge, children }: { title: string; badge: string; children: ReactNode }) {
  return (
    <div className="mock-card" aria-hidden="true">
      <div className="mock-head">
        <span>{title}</span>
        <span className="mock-badge">
          <i />
          {badge}
        </span>
      </div>
      <div className="mock-rows">{children}</div>
    </div>
  );
}

function MockRow({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <div className="mock-row">
      <span>{k}</span>
      <span className={mono ? "mono" : undefined}>{v}</span>
    </div>
  );
}

function MockFoot({ children }: { children: ReactNode }) {
  return <div className="mock-foot mono">{children}</div>;
}

export function Guests() {
  const [tab, setTab] = useState(0);
  const t = TABS[tab]!;
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const next = (tab + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length;
    setTab(next);
    document.getElementById(`guests-tab-${TABS[next]!.key}`)?.focus();
  };
  return (
    <section className="holders" id="guests" aria-labelledby="guests-title">
      <div className="holders-frame">
        <div className="holders-hero">
          <img
            src="/landing/eye-clouds-1400.webp"
            srcSet="/landing/eye-clouds-800.webp 800w, /landing/eye-clouds-1400.webp 1400w"
            sizes="(max-width: 900px) 100vw, 1400px"
            alt=""
            loading="lazy"
            decoding="async"
          />
        </div>
        <div className="holders-intro">
          <p className="holders-kicker">
            <i aria-hidden="true" />
            <span>Who holds what, on the Fiber Network</span>
            <i aria-hidden="true" />
          </p>
          <h2 id="guests-title" className="holders-title">
            You hold the key.
            <br />
            Your money stays yours.
          </h2>
        </div>
        <div className="holders-strip mono" aria-hidden="true">
          {["Passkey wallet", "Own channel", "Hold invoice", "Signed check-in", "Watchtower", "Restore"].map((s) => (
            <span key={s}>{s}</span>
          ))}
        </div>
        <div className="holders-body">
          <div className="holders-copy">
            <div className="holders-tabs" role="tablist" aria-label="Who holds what" onKeyDown={onKey}>
              {TABS.map((x, i) => (
                <button
                  key={x.key}
                  id={`guests-tab-${x.key}`}
                  type="button"
                  role="tab"
                  aria-selected={i === tab}
                  aria-controls="guests-panel"
                  tabIndex={i === tab ? 0 : -1}
                  onClick={() => setTab(i)}
                >
                  {x.label}
                </button>
              ))}
            </div>
            <div id="guests-panel" role="tabpanel" aria-labelledby={`guests-tab-${t.key}`} className="holders-panel">
              <h3 className="holders-h3">{t.title}</h3>
              <p className="holders-p">{t.body}</p>
              <ul className="holders-features">
                {t.features.map(([k, v]) => (
                  <li key={k}>
                    <span className="holders-fk">
                      <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
                        <circle cx="8" cy="8" r="6" />
                        <path d="M5.5 8.2l1.7 1.7 3.4-3.6" />
                      </svg>
                      {k}
                    </span>
                    <span className="holders-fv">{v}</span>
                  </li>
                ))}
              </ul>
            </div>
          </div>
          <div className="holders-visual">
            <img key={t.key} src={t.img} alt="" loading="lazy" decoding="async" style={{ objectPosition: t.pos }} />
            {t.card}
          </div>
        </div>
      </div>
    </section>
  );
}
