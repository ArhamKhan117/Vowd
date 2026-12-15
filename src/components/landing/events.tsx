"use client";
// Upcoming open events from the public feed, in a blueprint frame. Mainnet lists none: every event
// there is invite only.
import Link from "next/link";
import { formatEventRange } from "@/components/host/time";
import { formatBond } from "@/lib/shared/assets";
import { isMainnetSite } from "@/lib/client/network";
import { useLiveData, useMounted } from "./live-data";
import { SectionTab } from "./sections";

export function Events() {
  return (
    <section className="bp bp-how bp-events" id="events" aria-labelledby="events-title">
      <div className="bp-frame">
        <SectionTab>[06 / Upcoming events]</SectionTab>
        <div className="bp-row bp-head">
          <h2 id="events-title" className="bp-h2">
            {isMainnetSite ? "By invite," : "Open now."}
            <br />
            <span className="dim">{isMainnetSite ? "for now." : "Reserve a free seat."}</span>
          </h2>
          <p className="bp-head-note">
            {isMainnetSite
              ? "Free events on Vowd's mainnet site, each seat with a small refundable bond that Vowd sponsors, so guests never buy anything."
              : "Free events on Vowd's testnet site, each seat with a small refundable bond in test CKB that Vowd's treasury sends."}
          </p>
        </div>
        <EventList />
      </div>
    </section>
  );
}

function EventList() {
  const { feed } = useLiveData();
  const mounted = useMounted();

  if (isMainnetSite) {
    return (
      <div className="bp-row ev-note">
        <p className="step-kicker mono">Invite only</p>
        <p>Every mainnet event is invite only while Vowd grows, so none are listed here. Open an event from the invite link its host sent you.</p>
      </div>
    );
  }

  const list = feed.data?.upcoming;
  if (!list) {
    if (feed.status === "error") {
      return (
        <div className="bp-row ev-note" role="status">
          <p className="step-kicker mono">Offline</p>
          <p>Could not load the events right now.</p>
          <button type="button" className="l-btn l-btn-line" onClick={feed.refresh}>
            Try again
          </button>
        </div>
      );
    }
    return (
      <ul className="steps-grid ev-grid" aria-busy="true">
        {[0, 1, 2].map((i) => (
          <li key={i} className="step-card ev-card ev-skeleton">
            <div className="step-text">
              <i className="w40" />
              <i className="w75" />
              <i className="w50" />
              {i === 0 && <span className="sr-only">Loading events</span>}
            </div>
          </li>
        ))}
      </ul>
    );
  }

  if (list.length === 0) {
    return (
      <div className="bp-row ev-note">
        <p className="step-kicker mono">Nothing open</p>
        <p>No open events right now.</p>
        <Link className="l-btn l-btn-line" href="/host">
          Host one
        </Link>
      </div>
    );
  }

  // Hatched cells close the last row on each layout, so the grid never shows bare gaps.
  const fill2 = (2 - (list.length % 2)) % 2;
  const fill3 = (3 - (list.length % 3)) % 3;
  return (
    <ul className="steps-grid ev-grid">
      {list.map((e, i) => {
        const full = e.capacity > 0 && e.seatsTaken >= e.capacity;
        const share = e.capacity > 0 ? Math.min(1, e.seatsTaken / e.capacity) : 0;
        return (
          <li key={e.slug} className="step-card ev-card">
            <Link href={`/e/${encodeURIComponent(e.slug)}`} className="step-text ev-link">
              <p className="step-kicker mono ev-top">
                <span>
                  {String(i + 1).padStart(2, "0")} / {e.kind === "online" ? "Online" : "In person"}
                </span>
                <span className={full ? "full" : "open"}>{full ? "Full, waitlist" : "Open"}</span>
              </p>
              <h3>{e.title}</h3>
              <p className="ev-time mono">{mounted ? formatEventRange(e.startsAt, e.endsAt, e.timezone) : " "}</p>
              {e.place && <p className="step-body ev-place">{e.place}</p>}
              <div className="ev-foot mono">
                <span className="ev-seats">
                  <span className="l-ticks ev-ticks" aria-hidden="true">
                    <span style={{ width: `${share * 100}%` }} />
                  </span>
                  <span>
                    {e.seatsTaken} of {e.capacity} seats taken
                  </span>
                </span>
                <span className="step-chain">
                  <i aria-hidden="true" />
                  Bond {formatBond(e.bondShannons, e.bondAsset)}, refundable
                </span>
              </div>
            </Link>
          </li>
        );
      })}
      {Array.from({ length: Math.max(fill2, fill3) }, (_, i) => (
        <li key={`fill-${i}`} aria-hidden="true" className={`ev-fill${i < fill2 ? " in2" : ""}${i < fill3 ? " in3" : ""}`} />
      ))}
    </ul>
  );
}
