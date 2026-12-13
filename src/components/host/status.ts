// One label and one colour per status, so a status reads the same on every host screen.
import type { TicketStatus } from "@/lib/shared/api";
import type { CheckinMethod, EventStatus } from "@/lib/shared/domain";

export type Tone = "held" | "released" | "kept" | "returned" | "neutral" | "accent" | "sim";

export interface StatusLabel {
  label: string;
  tone: Tone;
}

const TICKET: Record<TicketStatus, StatusLabel> = {
  waitlisted: { label: "Waitlisted", tone: "neutral" },
  offered: { label: "Seat offered", tone: "accent" },
  needs_setup: { label: "Setting up", tone: "neutral" },
  securing: { label: "Securing hold", tone: "held" },
  held: { label: "Held", tone: "held" },
  released: { label: "Released", tone: "released" },
  released_late: { label: "Released late", tone: "held" },
  checked_in: { label: "Checked in", tone: "released" },
  kept: { label: "Kept by host", tone: "kept" },
  returned: { label: "Returned automatically", tone: "returned" },
  event_cancelled: { label: "Event cancelled", tone: "neutral" },
  admitted_late: { label: "Admitted late", tone: "held" },
  requested: { label: "Requested", tone: "accent" },
  declined: { label: "Declined", tone: "neutral" },
  waived: { label: "Bond waived (trusted)", tone: "released" },
  no_show: { label: "No-show (no bond)", tone: "kept" },
};

export function ticketStatusLabel(status: string): StatusLabel {
  return (TICKET as Record<string, StatusLabel | undefined>)[status] ?? { label: humanize(status), tone: "neutral" };
}

const EVENT: Record<EventStatus, StatusLabel> = {
  draft: { label: "Draft", tone: "neutral" },
  published: { label: "Published", tone: "released" },
  cancelled: { label: "Cancelled", tone: "kept" },
  completed: { label: "Completed", tone: "returned" },
};

export function eventStatusLabel(status: string): StatusLabel {
  return (EVENT as Record<string, StatusLabel | undefined>)[status] ?? { label: humanize(status), tone: "neutral" };
}

const METHOD: Record<CheckinMethod, string> = {
  door_scan: "Door scan",
  name: "By name",
  online_code: "Online code",
  self_code: "Self check-in",
};

/** Check-in methods plus the other ways a log entry can come about. */
const LOG_METHOD: Record<string, string> = {
  ...METHOD,
  free_release: "Released before cutoff",
  late_release_waived: "Late release waived",
  no_show: "No-show",
  guard: "Deadline guard",
  judge_sandbox: "Judge sandbox auto-release",
  no_checkins: "No check-ins recorded",
  event_cancelled: "Event cancelled",
  event_moved: "Event moved",
  late_arrival: "Arrived after doors closed",
  quorum_not_met: "Minimum seats not reached",
  declined: "Request declined",
  request_expired: "Request not answered in time",
  late_release: "Released after the cutoff",
};

export function checkinMethodLabel(method: string): string {
  return LOG_METHOD[method] ?? humanize(method);
}

const OUTCOME: Record<string, StatusLabel> = {
  released: { label: "Released", tone: "released" },
  checked_in: { label: "Checked in", tone: "released" },
  kept: { label: "Kept", tone: "kept" },
  returned: { label: "Returned", tone: "returned" },
  stayed: { label: "Stayed", tone: "accent" },
  admitted_late: { label: "Admitted late", tone: "held" },
  no_bond: { label: "No bond to keep", tone: "kept" },
};

export function outcomeLabel(outcome: string): StatusLabel {
  return OUTCOME[outcome] ?? { label: humanize(outcome), tone: "neutral" };
}

/** Hold state from the node, for the dashboard's technical column. */
const HOLD: Record<string, StatusLabel> = {
  invoice_pending: { label: "Creating invoice", tone: "neutral" },
  invoice_open: { label: "Invoice open", tone: "neutral" },
  held: { label: "Held", tone: "held" },
  cancel_requested: { label: "Release sent", tone: "released" },
  cancelled: { label: "Released", tone: "released" },
  settle_requested: { label: "Keeping", tone: "kept" },
  settled: { label: "Kept", tone: "kept" },
  failed: { label: "Not received", tone: "neutral" },
  unknown: { label: "Checking node", tone: "held" },
};

export function holdStateLabel(state: string): StatusLabel {
  return HOLD[state] ?? { label: humanize(state), tone: "neutral" };
}

export function humanize(raw: string): string {
  const s = raw.replace(/[_-]+/g, " ").trim();
  return s ? s[0]!.toUpperCase() + s.slice(1) : "Unknown";
}
