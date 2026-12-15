"use client";
// The top of the landing page: a black frame with the figure on the right and Vowd's live readouts over
// it. Every figure comes from /api/public/feed and /api/health; until they answer, each readout says it
// is waiting, and a failed read says so instead of showing old numbers as live.
import Link from "next/link";
import { useId } from "react";
import { formatInZone } from "@/components/host/time";
import { useNow } from "@/components/ui";
import { SiteHeader } from "@/components/shell/site-chrome";
import { formatBond } from "@/lib/shared/assets";
import type { PublicFeedDto } from "@/lib/shared/api";
import { SITE_MODE, isMainnetSite } from "@/lib/client/network";
import { monotonePath, toPoints } from "./charts";
import { useLiveData, useMounted } from "./live-data";

const NETWORK_TAG = isMainnetSite ? "MAINNET" : SITE_MODE === "sim" ? "TESTNET, SIMULATED" : "TESTNET";
const NETWORK_WORDS = isMainnetSite ? "Fiber mainnet" : SITE_MODE === "sim" ? "Fiber testnet (simulated)" : "Fiber testnet";
/** The worker counts as up while its heartbeat is younger than this. */
const WORKER_FRESH_MS = 2 * 60_000;

type Live = ReturnType<typeof useLiveData>;
type Totals = PublicFeedDto["totals"];
type Upcoming = PublicFeedDto["upcoming"][number];

function useUtcClock(): string | null {
  const mounted = useMounted();
  const now = useNow(1000);
  return mounted ? new Date(now).toISOString().slice(11, 19) : null;
}

function shortKey(pk: string): string {
  return `${pk.slice(0, 10)}...${pk.slice(-6)}`;
}

function servicesUp(health: Live["health"], now: number): { up: number; total: number } | null {
  const h = health.data;
  if (!h) return null;
  const fresh = h.worker.heartbeatAt !== null && now - h.worker.heartbeatAt < WORKER_FRESH_MS;
  return { up: [h.db, h.hub.ok, fresh].filter(Boolean).length, total: 3 };
}

export function Hero() {
  const { feed, health } = useLiveData();
  const clock = useUtcClock();
  const now = useNow(5_000);
  const t = feed.data?.totals;
  const upcoming = feed.data?.upcoming ?? [];
  const loading = !feed.data && feed.status !== "error";
  const failed = feed.status === "error";
  const svc = servicesUp(health, now);
  const pk = health.data?.hub.pubkey;

  return (
    <section className="l-hero" aria-labelledby="hero-title">
      <div className="l-hero-grid" aria-hidden="true">
        <i className="v v1" />
        <i className="v v2" />
        <i className="v v3" />
        <i className="v v4" />
        <i className="h h1" />
        <i className="h h2" />
        <i className="h h3" />
        <i className="hatch hatch-a" />
        <i className="hatch hatch-b" />
      </div>
      <SiteHeader surface="landing" />

      <div className="l-hero-figure">
        <img src="/landing/figure-660.webp" alt="" width={660} height={730} fetchPriority="high" decoding="async" />
        <SeatsPanel upcoming={upcoming} loading={loading} failed={failed && !feed.data} />
        <HubPanel health={health} now={now} />
        <HoldBoard totals={t} open={upcoming.length} loading={loading} failed={failed} />
      </div>
      <HoldBoard totals={t} open={upcoming.length} loading={loading} failed={failed} className="l-panel-table-m" />

      <div className="l-hero-copy">
        <p className="l-feed mono">
          {loading
            ? "// VOWD_FEED CONNECTING ..."
            : !t
              ? `// VOWD_FEED UNREACHABLE - [${NETWORK_TAG}]`
              : `// VOWD_FEED ${failed ? "LAST READING" : "ACTIVE"} - EVENTS: ${t.events} - RSVPS: ${t.rsvps} - HOLDS LIVE: ${t.holdsLive} - [${NETWORK_TAG}]`}
        </p>
        {/* What Vowd is, in one line, before the headline. */}
        <p className="l-kicker">
          <span className="l-kicker-dot" aria-hidden="true" />
          Refundable RSVPs for free events, on the Fiber Network
        </p>
        <h1 id="hero-title" className="l-hero-title">
          <span>Free seats.</span>
          <span>
            Held, not{" "}
            <span className="l-bracket" aria-hidden="true">
              [
            </span>
            charged
            <span className="l-bracket" aria-hidden="true">
              ]
            </span>
            .
          </span>
        </h1>
        <p className="l-hero-lead">
          Free events often see only about half their RSVPs walk in. Vowd holds a small refundable bond in each guest&apos;s own Fiber channel; at the door it is
          released, nothing moves, fee 0. Only a no-show&apos;s bond (or a late guest&apos;s, where the host closes the doors) goes to the host.
        </p>
        <div className="l-hero-actions">
          <Link className="l-btn l-btn-frame" href="/host">
            Host console
          </Link>
          <a className="l-btn l-btn-solid" href="#how">
            How it works
            <svg viewBox="0 0 22 12" width="22" height="12" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="M1 1l5 5-5 5M8 1l5 5-5 5M15 1l5 5-5 5" />
            </svg>
          </a>
        </div>
      </div>

      <div className="l-statusbar mono" role="status">
        <span>
          <i className={`l-dot${svc && svc.up === svc.total ? " ok" : svc || health.status === "error" ? " warn" : ""}`} />
          {!svc ? (health.status === "error" ? "SERVICES NOT ANSWERING" : "CHECKING SERVICES") : svc.up === svc.total ? "ALL SERVICES NOMINAL" : `${svc.up} OF ${svc.total} SERVICES UP`}
        </span>
        <span className="l-hide-sm">HUB &lt;{pk ? shortKey(pk) : health.data ? "UNREACHABLE" : health.status === "error" ? "NO ANSWER" : "CHECKING"}&gt;</span>
        <span className="l-hide-sm">VOWD - {NETWORK_WORDS.toUpperCase()}</span>
        <span>UTC {clock ?? "--:--:--"}</span>
      </div>
    </section>
  );
}

function PanelHead({ title, href, label }: { title: string; href?: string; label?: string }) {
  return (
    <div className="l-panel-head mono">
      <span>{title}</span>
      {href && (
        <Link href={href} aria-label={label ?? `Open ${title.replace("//", "")}`}>
          <svg viewBox="0 0 12 12" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
            <path d="M3 9l6-6M4 3h5v5" />
          </svg>
        </Link>
      )}
    </div>
  );
}

/** Seats taken in each open event, as a share of its seats; the first is the next open event. */
function SeatsPanel({ upcoming, loading, failed }: { upcoming: Upcoming[]; loading: boolean; failed: boolean }) {
  const gid = useId().replace(/:/g, "");
  const mounted = useMounted();
  const W = 240;
  const H = 92;
  const pad = { l: 22, r: 6, t: 8, b: 14 };
  const shown = upcoming.slice(0, 9);
  const values = shown.map((e) => (e.seatsTaken / Math.max(1, e.capacity)) * 100);
  const pts = toPoints(values.length > 1 ? values : [0, 0], W, H, pad, 0, 100);
  const line = monotonePath(pts);
  const area = `${line}L${pts.at(-1)!.x} ${H - pad.b}L${pts[0]!.x} ${H - pad.b}Z`;
  const next = shown[0];
  const label = shown.length
    ? `Seats taken in open events: ${shown.map((e, i) => `${e.title} ${Math.round(values[i]!)}%`).join(", ")}`
    : isMainnetSite
      ? "Mainnet events are invite only, so none are listed"
      : "No open events listed";
  return (
    <div className="l-panel l-panel-top">
      <PanelHead title="//SEATS_TAKEN" href={next ? `/e/${encodeURIComponent(next.slug)}` : "#events"} label={next ? `Open ${next.title}` : "See upcoming events"} />
      <svg className="l-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label}>
        <defs>
          <linearGradient id={`g${gid}`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0" stopColor="#fff" stopOpacity="0.22" />
            <stop offset="1" stopColor="#fff" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0, 50, 100].map((v) => {
          const y = pad.t + (1 - v / 100) * (H - pad.t - pad.b);
          return (
            <g key={v}>
              <path d={`M${pad.l} ${y}H${W - pad.r}`} stroke="#fff" strokeOpacity="0.07" />
              <text x="0" y={y + 3}>
                {v}%
              </text>
            </g>
          );
        })}
        {shown.length > 1 && (
          <>
            <path d={area} fill={`url(#g${gid})`} />
            <path d={line} fill="none" stroke="#f1f1f1" strokeWidth="1.4" />
            {pts.map((p, i) => (
              <circle key={i} cx={p.x} cy={p.y} r="1.8" fill="#0a0a0a" stroke="#f1f1f1" strokeWidth="1" />
            ))}
          </>
        )}
        {shown.length === 1 && <circle cx={W / 2} cy={pts[0]!.y} r="2.2" fill="#0a0a0a" stroke="#f1f1f1" strokeWidth="1" />}
        {shown.map((e, i) => (
          <text key={e.slug} x={shown.length === 1 ? W / 2 : (pts[i]?.x ?? 0)} y={H - 2} textAnchor="middle">
            {i + 1}
          </text>
        ))}
      </svg>
      <div className="l-panel-foot mono">
        {isMainnetSite ? (
          <>
            <span>Events: invite only on mainnet</span>
            <span>Network: {NETWORK_WORDS}</span>
          </>
        ) : next ? (
          <>
            <span>Next: {next.title}</span>
            <span>
              {mounted ? `${formatInZone(next.startsAt, next.timezone)} ${next.timezone === "UTC" ? "UTC" : next.timezone.replace(/_/g, " ")}` : "-"} - bond{" "}
              {formatBond(next.bondShannons, next.bondAsset)}
            </span>
          </>
        ) : (
          <>
            <span>Next: {loading ? "waiting for the server" : failed ? "server not answering" : "no open events right now"}</span>
            <span>Network: {NETWORK_WORDS}</span>
          </>
        )}
      </div>
    </div>
  );
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s ago`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m} min ago` : `${Math.round(m / 60)} h ago`;
}

/** Vowd's hub: its node key drawn as a waveform of its hex digits, and the worker's last heartbeat. */
function HubPanel({ health, now }: { health: Live["health"]; now: number }) {
  const pk = health.data?.hub.pubkey ?? "";
  const W = 240;
  const H = 72;
  const pad = { l: 4, r: 4, t: 6, b: 6 };
  const values = /^[0-9a-f]+$/i.test(pk) ? [...pk].map((c) => parseInt(c, 16)) : [];
  const pts = values.length ? toPoints(values, W, H, pad, 0, 15) : [];
  const beat = health.data?.worker.heartbeatAt ?? null;
  const hub = health.data ? (health.data.hub.ok ? "online" : "unreachable") : health.status === "error" ? "no answer" : "checking";
  return (
    <div className="l-panel l-panel-left">
      <PanelHead title={`//VOWD_HUB ${hub.toUpperCase()}`} href="/how-it-runs" label="How Vowd runs" />
      <svg className="l-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={pk ? `Vowd hub node key ${pk}` : "Hub node key not read yet"}>
        {pts.length > 0 && (
          <>
            <path d={monotonePath(pts)} fill="none" stroke="#e8e8e8" strokeWidth="1.1" />
            <path d={`${monotonePath(pts)}L${W - pad.r} ${H}L${pad.l} ${H}Z`} fill="#fff" fillOpacity="0.06" />
          </>
        )}
      </svg>
      <div className="l-panel-foot mono">
        <span>{pk ? `Node: ${shortKey(pk)}` : `Node: ${hub}`}</span>
        <span>Worker: {beat ? `heartbeat ${ago(now - beat)}` : health.data ? "no heartbeat yet" : "-"}</span>
      </div>
    </div>
  );
}

function TickBar({ share }: { share: number }) {
  const s = Number.isFinite(share) ? Math.max(0, Math.min(1, share)) : 0;
  return (
    <span className="l-ticks" aria-hidden="true">
      <span style={{ width: `${s * 100}%` }} />
    </span>
  );
}

function Row({ sym, share, value, tone, state }: { sym: string; share: number; value: number | string; tone: "up" | "down" | "flat"; state: string }) {
  return (
    <div className="l-trow static">
      <span className="l-tsym">{sym}</span>
      <TickBar share={share} />
      <span className="l-tval">{value}</span>
      <span className={`l-tchg ${tone}`}>
        <i aria-hidden="true" />
        {state}
      </span>
    </div>
  );
}

function Pending({ sym, state }: { sym: string; state: string }) {
  return (
    <div className="l-trow static pending">
      <span className="l-tsym">{sym}</span>
      <TickBar share={0} />
      <span className="l-tval">-</span>
      <span className="l-tchg flat">
        <i aria-hidden="true" />
        {state}
      </span>
    </div>
  );
}

/** Totals across Vowd as a board: each outcome as a share of the seats reserved. */
function HoldBoard({ totals: t, open, loading, failed, className = "" }: { totals: Totals | undefined; open: number; loading: boolean; failed: boolean; className?: string }) {
  const cls = `l-panel l-panel-table mono${className ? ` ${className}` : ""}`;
  if (!t) {
    const state = loading ? "LOADING" : "NO FEED";
    return (
      <div className={cls} aria-busy={loading}>
        <div className="l-tgroup">
          <Pending sym="RESERVED" state={state} />
          <Pending sym="HELD" state={state} />
        </div>
        <div className="l-tgroup">
          <Pending sym="ARRIVED" state="-" />
          <Pending sym="NO-SHOW" state="-" />
        </div>
        <div className="l-tgroup">
          <Pending sym="EVENTS" state="-" />
        </div>
      </div>
    );
  }
  const of = (n: number) => (t.rsvps > 0 ? n / t.rsvps : 0);
  return (
    <div className={cls}>
      <div className="l-tgroup">
        <Row sym="RESERVED" share={t.rsvps > 0 ? 1 : 0} value={t.rsvps} tone="flat" state={failed ? "LAST READ" : "SEATS"} />
        <Row sym="HELD" share={of(t.holdsLive)} value={t.holdsLive} tone={t.holdsLive ? "up" : "flat"} state={t.holdsLive ? "LIVE" : "NONE"} />
      </div>
      <div className="l-tgroup">
        <Row sym="ARRIVED" share={of(t.checkedIn)} value={t.checkedIn} tone={t.checkedIn ? "up" : "flat"} state="RELEASED" />
        <Row sym="NO-SHOW" share={of(t.kept)} value={t.kept} tone={t.kept ? "down" : "flat"} state={t.kept ? "KEPT" : "NONE"} />
      </div>
      <div className="l-tgroup">
        <Row
          sym="EVENTS"
          share={t.events > 0 ? open / t.events : 0}
          value={t.events}
          tone="flat"
          state={isMainnetSite ? "INVITE" : `${open} OPEN`}
        />
      </div>
    </div>
  );
}
