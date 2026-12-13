// What a guest sees for each ticket status: chip tone and label, headline and one line of
// explanation. Plain words only: "hold", "release", "kept if you do not show".
import type { ChipTone } from "@/components/ui";
import type { ApprovalDto, HoldDto, QuorumDto, TicketDto, TicketStatus } from "@/lib/shared/api";
import type { EventKind } from "@/lib/shared/domain";
import { formatBond, type AssetId } from "@/lib/shared/assets";

export interface StatusView {
  tone: ChipTone;
  chip: string;
  headline: string;
  body: string;
}

export const ALL_TICKET_STATUSES: readonly TicketStatus[] = [
  "waitlisted",
  "offered",
  "needs_setup",
  "securing",
  "held",
  "released",
  "released_late",
  "checked_in",
  "kept",
  "returned",
  "event_cancelled",
  "admitted_late",
  "requested",
  "declined",
  "waived",
  "no_show",
];

function seats(n: number): string {
  return `${n} ${n === 1 ? "seat" : "seats"}`;
}

function cancelledView(hold: HoldDto | null, quorum: QuorumDto | null | undefined): StatusView {
  const released = !!hold?.receivedAt;
  if (quorum?.failedAt) {
    return {
      tone: "neutral",
      chip: "Event cancelled",
      headline: `This event did not reach ${seats(quorum.min)}`,
      body: released ? "Your hold was released. Nothing moved." : "So it was cancelled. Nothing was held, and nothing moved.",
    };
  }
  return {
    tone: "neutral",
    chip: "Event cancelled",
    headline: "Event cancelled",
    body: released ? "Your hold was released. Nothing moved." : "The host cancelled this event. Nothing was held.",
  };
}

function admittedLateView(hold: HoldDto | null, amount: string, split: SplitView | null): StatusView {
  const base = { tone: "kept" as const, chip: "Admitted late" };
  if (!hold) return { ...base, headline: "Admitted late", body: "You arrived after the doors closed. You had no hold, so nothing is kept." };
  if (split) {
    // Partial forfeit: the share is kept, the rest was released at the door.
    if (split.share?.state === "settled") {
      return { ...base, headline: "Admitted late. Part of your hold was kept", body: `You arrived after the doors closed, so per the host's rule ${split.shareAmount} went to the host. The other ${split.restAmount} was released.` };
    }
    if (split.share?.state === "cancelled") {
      return { ...base, headline: "Admitted late. Your hold came back", body: "Your hold was released in the end. Nothing moved." };
    }
    return {
      ...base,
      headline: "Admitted late. Part of your hold is kept",
      body: `You arrived after the doors closed. Per the host's rule ${split.shareAmount} goes to the host after the end plus grace; the other ${split.restAmount} is released now.`,
    };
  }
  if (hold.state === "settled") {
    return { ...base, headline: "Admitted late. Your hold was kept", body: `You arrived after the doors closed, so per the host's rule ${amount} went to the host.` };
  }
  if (hold.state === "cancelled") {
    return { ...base, headline: "Admitted late. Your hold came back", body: "Your hold was released in the end. Nothing moved." };
  }
  return {
    ...base,
    headline: "Admitted late. Your hold is kept",
    body: `You arrived after the doors closed, so per the host's rule ${amount} goes to the host after the end plus grace.`,
  };
}

function amountOf(t: Pick<TicketDto, "hold"> & { holdParts?: HoldDto[]; bondAsset?: AssetId }, bondShannons?: string): string {
  // A bond in two parts is shown as its total.
  const parts = t.holdParts ?? [];
  const s = parts.length > 1 ? parts.reduce((sum, h) => sum + BigInt(h.amountShannons), 0n).toString() : (t.hold?.amountShannons ?? bondShannons);
  return s ? formatBond(s, t.bondAsset) : "your hold";
}

interface SplitView {
  share: HoldDto | null;
  rest: HoldDto | null;
  shareAmount: string;
  restAmount: string;
}

function splitOf(t: { holdParts?: HoldDto[]; bondAsset?: AssetId }): SplitView | null {
  const parts = t.holdParts ?? [];
  if (parts.length < 2) return null;
  const share = parts.find((h) => h.part === "share") ?? null;
  const rest = parts.find((h) => h.part === "rest") ?? null;
  return { share, rest, shareAmount: share ? formatBond(share.amountShannons, t.bondAsset) : "the share", restAmount: rest ? formatBond(rest.amountShannons, t.bondAsset) : "the rest" };
}

function returnedBody(hold: HoldDto | null): string {
  switch (hold?.cancelReason) {
    case "judge_sandbox":
      return "This demo event returns every hold after 2 hours. Nothing moved.";
    case "no_checkins":
      return "No check-ins were recorded, so nothing was kept. Nothing moved.";
    case "event_moved":
      return "The event moved and this hold could not stay, so it came back to you. Nothing moved.";
    default:
      return "Your hold came back to your wallet on its own before its deadline. Nothing moved.";
  }
}

export function statusView(
  t: Pick<TicketDto, "status" | "hold" | "waitlistPosition" | "lateRelease"> & {
    kind?: EventKind;
    quorum?: QuorumDto | null;
    approval?: ApprovalDto | null;
    bondWaived?: boolean;
    holdParts?: HoldDto[];
    /** What the hold is paid in (absent: CKB). */
    bondAsset?: AssetId;
  },
  bondShannons?: string,
): StatusView {
  const amount = amountOf(t, bondShannons);
  const pending = t.approval?.state === "pending";
  switch (t.status) {
    case "waitlisted":
      return {
        tone: "neutral",
        chip: t.waitlistPosition ? `Waitlist #${t.waitlistPosition}` : "Waitlist",
        headline: t.waitlistPosition ? `You are number ${t.waitlistPosition} on the waitlist` : "You are on the waitlist",
        body: "If a seat frees up, we email you an offer you can claim for 2 hours.",
      };
    case "offered":
      return {
        tone: "accent",
        chip: "Seat offered",
        headline: "A seat is waiting for you",
        body: "Claim it within the 2-hour window, then hold it from this browser.",
      };
    case "needs_setup":
      if (pending) {
        return {
          tone: "accent",
          chip: "Request: bond needed",
          headline: "Hold your bond to send your request",
          body: `The host approves each guest. Hold ${amount} with your request; if the host declines, or does not answer in time, it is released and nothing moves.`,
        };
      }
      return {
        tone: "neutral",
        chip: "Not held yet",
        headline: "Finish holding your seat",
        body: `Your seat is reserved for a few minutes. Hold ${amount} to keep it.`,
      };
    case "securing":
      return {
        tone: "held",
        chip: "Securing",
        headline: `Holding ${amount} for your seat`,
        body: "Waiting for the host's node to confirm the hold.",
      };
    case "held":
      return {
        tone: "held",
        chip: "Held",
        headline: "Your seat is held",
        body:
          t.kind === "online"
            ? `${amount} is held in your own channel. Enter the host's on-screen code during the event and it is released.`
            : `${amount} is held in your own channel. Show this code at the door and it is released.`,
      };
    case "released":
      return {
        tone: "released",
        chip: "Released",
        headline: "You released your seat",
        body: "Your hold was released before the cutoff. Nothing moved, and your seat went to the next guest.",
      };
    case "released_late":
      if (t.bondWaived) {
        return {
          tone: "kept",
          chip: "Released late",
          headline: "Released after the cutoff",
          body: "No bond was held, so nothing is kept. A release this late counts like a no-show on your attendance record.",
        };
      }
      return {
        tone: "kept",
        chip: "Released late",
        headline: "Released late: your hold will be kept unless the host waives it",
        body: "Your seat went to the next guest. The hold stays until end plus grace, when it is kept unless the host waives it.",
      };
    case "checked_in":
      return {
        tone: "released",
        chip: "Released",
        headline: "Checked in. Your hold is released",
        body: "You were checked in, so the host's node cancelled the hold and it went back to your channel.",
      };
    case "kept":
      return {
        tone: "kept",
        chip: "Kept by host",
        headline: "Kept by host: no check-in",
        body: `No check-in was recorded, so ${amount} went to the host after end plus grace.`,
      };
    case "returned":
      return { tone: "returned", chip: "Returned automatically", headline: "Returned automatically", body: returnedBody(t.hold) };
    case "event_cancelled":
      return cancelledView(t.hold, t.quorum);
    case "admitted_late":
      return admittedLateView(t.hold, amount, splitOf(t));
    case "requested":
      return {
        tone: "accent",
        chip: "Waiting for the host",
        headline: "The host is reviewing your request",
        body: t.bondWaived
          ? "No bond needed: your attendance record. Your ticket code appears here once the host approves."
          : `${amount} is held in your own channel with your request. If the host approves, your seat is confirmed. If they decline or do not answer in time, the hold is released and nothing moves.`,
      };
    case "declined": {
      const expired = t.approval?.declinedBy === "expired";
      const released = !!t.hold?.receivedAt;
      return {
        tone: "neutral",
        chip: expired ? "Not answered" : "Declined",
        headline: expired ? "Your request was not answered in time" : "The host declined your request",
        body: released ? "Your hold was released. Nothing moved, and there is no fee." : "Nothing was held, and nothing moved.",
      };
    }
    case "waived":
      return {
        tone: "released",
        chip: "Bond waived",
        headline: "Your seat is confirmed",
        body:
          t.kind === "online"
            ? "No bond needed: your attendance record. Enter the host's on-screen code during the event."
            : "No bond needed: your attendance record. Show this code at the door.",
      };
    case "no_show":
      return {
        tone: "kept",
        chip: "No-show",
        headline: "No check-in was recorded",
        body: "No bond was held, so nothing was kept. Your next RSVP needs the bond again.",
      };
  }
}

/** Ticket statuses where a hold may still be pending on the guest's channel. */
export function holdIsLive(status: TicketStatus): boolean {
  return status === "held" || status === "securing" || status === "released_late" || status === "requested";
}

/** Final statuses: nothing more will change for this ticket. */
export function isFinal(status: TicketStatus): boolean {
  return ["released", "checked_in", "kept", "returned", "event_cancelled", "declined", "no_show"].includes(status);
}
