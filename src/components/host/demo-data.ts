// A filled sample console for a testnet host with no events yet: four events (one happening now,
// one coming up, one that ended with check-ins and kept bonds, one draft) with their guests, built
// in the same shapes the console pages read from the API. Nothing here is sent to or stored on the
// server, the pages render it with a "DEMO DATA" chip and no links into it, and mainnet never
// shows it. Guests are numbered ("Guest 01"), never named.
import type { DashboardDto, DashboardHoldRow, HoldDto, TicketStatus } from "@/lib/shared/api";
import type { RsvpState } from "@/lib/shared/domain";
import { isMainnetSite } from "@/lib/client/network";
import type { HostEventListItem } from "./api";
import { browserTimeZone } from "./time";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const BOND = "10000000000"; // 100 CKB in shannons

/** True when the console should show the sample: a testnet host whose event list loaded empty. */
export function showDemoData(events: HostEventListItem[] | undefined): boolean {
  return !isMainnetSite && events !== undefined && events.length === 0;
}

/** Sample event ids start with this, so a page can tell a sample row from a real one. */
export const DEMO_PREFIX = "sample-";

export function isDemoId(id: string): boolean {
  return id.startsWith(DEMO_PREFIX);
}

export interface DemoSample {
  events: HostEventListItem[];
  dashboards: DashboardDto[];
}

interface EventSpec {
  key: string;
  title: string;
  kind: "in_person" | "online";
  place: string;
  status: "draft" | "published";
  /** Start relative to now. */
  startIn: number;
  length: number;
  capacity: number;
  /** Guest outcomes in order; each entry is [rsvp state, how many]. */
  guests: [RsvpState, number][];
  waitlist: number;
}

const SPECS: EventSpec[] = [
  {
    key: "now",
    title: "Fiber builders meetup",
    kind: "in_person",
    place: "Community hall, room 2",
    status: "published",
    startIn: -70 * MIN,
    length: 3 * HOUR,
    capacity: 30,
    guests: [
      ["checked_in", 14],
      ["held", 10],
      ["reserved", 1],
    ],
    waitlist: 3,
  },
  {
    key: "next",
    title: "Online office hours",
    kind: "online",
    place: "",
    status: "published",
    startIn: 3 * DAY + 2 * HOUR,
    length: HOUR,
    capacity: 20,
    guests: [
      ["held", 11],
      ["waived", 1],
    ],
    waitlist: 0,
  },
  {
    key: "past",
    title: "Payments workshop",
    kind: "in_person",
    place: "Library, workshop room",
    status: "published",
    startIn: -9 * DAY,
    length: 2 * HOUR,
    capacity: 24,
    guests: [
      ["checked_in", 17],
      ["admitted_late", 1],
      ["kept", 3],
      ["released", 2],
    ],
    waitlist: 0,
  },
  {
    key: "draft",
    title: "Community dinner",
    kind: "in_person",
    place: "Riverside kitchen",
    status: "draft",
    startIn: 20 * DAY,
    length: 3 * HOUR,
    capacity: 40,
    guests: [],
    waitlist: 0,
  },
];

const TICKET: Partial<Record<RsvpState, TicketStatus>> = {
  checked_in: "checked_in",
  held: "held",
  reserved: "needs_setup",
  waived: "waived",
  admitted_late: "admitted_late",
  kept: "kept",
  released: "released",
  waitlisted: "waitlisted",
};

const HOLD_STATE: Partial<Record<RsvpState, string>> = {
  checked_in: "cancelled",
  held: "held",
  admitted_late: "settled",
  kept: "settled",
  released: "cancelled",
};

const pad = (n: number) => String(n).padStart(2, "0");
const fakeHash = (seed: number) => `0x${seed.toString(16).padStart(8, "0").repeat(8)}`;

function hold(state: string, seed: number, at: number, end: number): HoldDto {
  return {
    holdId: `${DEMO_PREFIX}hold-${seed}`,
    paymentHash: fakeHash(seed),
    state,
    amountShannons: BOND,
    receiver: "host",
    invoiceStatus: state === "held" ? "Received" : state === "settled" ? "Paid" : "Cancelled",
    invoiceStatusAt: at,
    statusSource: "sample data",
    tlcExpiry: end + 6 * HOUR,
    guardAt: end + 2 * HOUR,
    receivedAt: at,
    resolvedAt: state === "held" ? null : at,
    cancelReason: null,
    releaseLatencyMs: state === "cancelled" ? 420 : null,
  };
}

/** The whole sample, with times relative to `now` so "happening now" stays true. */
export function demoSample(now: number): DemoSample {
  // Whole minutes, so a re-render within the same minute gives the same figures.
  const t0 = Math.floor(now / MIN) * MIN;
  let guestNo = 0;
  const events: HostEventListItem[] = [];
  const dashboards: DashboardDto[] = [];
  for (const [i, s] of SPECS.entries()) {
    const id = `${DEMO_PREFIX}${s.key}`;
    const startsAt = t0 + s.startIn;
    const endsAt = startsAt + s.length;
    const rows: DashboardHoldRow[] = [];
    // RSVPs arrive over the five weeks before the event (or before now, if it is still ahead).
    const last = Math.min(startsAt, t0) - HOUR;
    const total = s.guests.reduce((a, [, n]) => a + n, 0) + s.waitlist;
    let k = 0;
    for (const [state, n] of [...s.guests, ["waitlisted", s.waitlist] as [RsvpState, number]]) {
      for (let j = 0; j < n; j++, k++) {
        guestNo++;
        const createdAt = last - Math.round(((total - k) / Math.max(1, total)) * 35 * DAY * (0.35 + 0.65 * ((k * 7) % 11) / 10));
        const checkedAt = state === "checked_in" ? Math.min(t0, startsAt + (5 + k * 3) * MIN) : null;
        const holdState = HOLD_STATE[state];
        rows.push({
          rsvpId: `${DEMO_PREFIX}rsvp-${guestNo}`,
          ticketId: `${DEMO_PREFIX}t${guestNo}`,
          name: `Guest ${pad(guestNo)}`,
          email: "",
          rsvpState: state,
          ticketStatus: TICKET[state] ?? "held",
          waitlistPosition: state === "waitlisted" ? j + 1 : null,
          hold: holdState ? hold(holdState, i * 100 + k + 1, checkedAt ?? createdAt + 2 * MIN, endsAt) : null,
          checkin: checkedAt ? { method: s.kind === "online" ? "online_code" : "door_scan", at: checkedAt } : null,
          lateAdmit: state === "admitted_late" ? { method: "door_scan", at: startsAt + 50 * MIN } : null,
          lateRelease: false,
          createdAt,
          bondWaived: state === "waived",
          approval: null,
          holdParts: [],
        });
      }
    }
    const count = (st: RsvpState) => rows.filter((r) => r.rsvpState === st).length;
    const seats = rows.filter((r) => r.rsvpState !== "waitlisted" && r.rsvpState !== "released").length;
    const event: HostEventListItem = {
      id,
      slug: id,
      title: s.title,
      description: "Sample event.",
      hostName: "Sample host",
      startsAt,
      endsAt,
      timezone: browserTimeZone(),
      kind: s.kind,
      place: s.place,
      capacity: s.capacity,
      seatsHeld: seats,
      waitlistCount: s.waitlist,
      bondShannons: BOND,
      usdLabel: "",
      costBasis: "",
      releaseCutoffAt: startsAt - 2 * HOUR,
      graceMinutes: 30,
      commitmentQuestion: "",
      status: s.status,
      holdProfile: "standard",
      receiver: "host",
      receiverLabel: "host_node",
      lockWindowOpensAt: startsAt - 30 * DAY,
      hubPubkey: "",
      hubMultiaddr: "",
      ckbRpcUrl: "",
      fiberMode: "testnet",
      watchtowerUrl: null,
      inviteOnly: false,
      guestChannelCkb: 0,
      serverTime: t0,
      quorum: null,
      doorsCloseAt: s.key === "past" ? startsAt + 45 * MIN : null,
      guestsPreview: { names: [], others: seats },
      approval: null,
      trustedWaiver: s.key === "next" ? { minCheckins: 2 } : null,
      lateShare: null,
      lumaUrl: "",
      callLink: "",
      forfeitDestination: "host",
      hostConfirmedAt: null,
      settledAt: s.key === "past" ? endsAt + HOUR : null,
      shareUrl: "",
      logUrl: "",
      seriesId: null,
    };
    events.push(event);
    if (s.status === "draft") continue;
    dashboards.push({
      event,
      counts: {
        rsvps: rows.length,
        held: count("held"),
        released: count("released"),
        checkedIn: count("checked_in"),
        noShows: count("kept"),
        kept: count("kept") + count("admitted_late"),
        returned: count("returned"),
        waitlisted: count("waitlisted"),
        admittedLate: count("admitted_late"),
        requests: 0,
        waived: count("waived"),
      },
      rows,
      series: null,
      alarms: [],
      reconciliation: null,
      nodes: { hubOk: true, receiverOk: true, pendingTlcs: rows.filter((r) => r.hold?.state === "held").length, tlcCap: 125 },
      paymentsPaused: false,
      version: 1,
      serverTime: t0,
    });
  }
  return { events, dashboards };
}
