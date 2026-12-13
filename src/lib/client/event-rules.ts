// Plain-words lines for the minimum seats, the doors time and the guests preview, shared by the
// event page and the ticket. Pure: the viewer's time zone is passed in.
import type { GuestsPreviewDto, LateShareDto, QuorumDto, TrustedWaiverDto } from "@/lib/shared/api";
import { formatBond, type AssetId } from "@/lib/shared/assets";
import { formatDayTime, formatDayTimeZone } from "./time";

function seats(n: number): string {
  return `${n} ${n === 1 ? "seat" : "seats"}`;
}

export type QuorumPhase = "pending" | "met" | "failed";

export interface QuorumView {
  phase: QuorumPhase;
  /** "7 of 10 seats needed by Tue 15 Dec, 18:00" */
  progress: string;
  /** The rule, said once before the guest locks. */
  rule: string;
  /** 0..1 for a progress bar. */
  ratio: number;
}

export function quorumView(q: QuorumDto, tz: string): QuorumView {
  const by = formatDayTime(q.decideAt, tz);
  const ratio = q.min > 0 ? Math.min(1, q.held / q.min) : 1;
  if (q.failedAt !== null) {
    return {
      phase: "failed",
      progress: `Did not reach ${seats(q.min)} by ${by}`,
      rule: "The event was cancelled and every hold was released. Nothing moved.",
      ratio,
    };
  }
  if (q.metAt !== null) {
    return {
      phase: "met",
      progress: `Minimum of ${seats(q.min)} reached`,
      rule: `The host needed ${seats(q.min)} held, and they were. The event goes ahead.`,
      ratio: 1,
    };
  }
  return {
    phase: "pending",
    progress: `${q.held} of ${seats(q.min)} needed by ${by}`,
    rule: `The event goes ahead only if ${seats(q.min)} are held by ${formatDayTimeZone(q.decideAt, tz)}. If not, it is cancelled and every hold is released. Nothing moves.`,
    ratio,
  };
}

/** The doors rule in one sentence, or null when the host set no doors time. */
export function doorsRule(doorsCloseAt: number | null, tz: string, lateShare: LateShareDto | null = null, bondAsset?: AssetId): string | null {
  if (doorsCloseAt === null) return null;
  if (lateShare) {
    return `Doors close at ${formatDayTimeZone(doorsCloseAt, tz)}. Arrive later and you are still let in: the host keeps ${formatBond(lateShare.shareShannons, bondAsset)} (${lateShare.pct}%) and the other ${formatBond(lateShare.restShannons, bondAsset)} is released. A no-show loses the whole hold.`;
  }
  return `Doors close at ${formatDayTimeZone(doorsCloseAt, tz)}. Arrive later and you are still let in, but the host keeps your hold.`;
}

/** The approval rule, or null when the host approves nobody by hand. */
export function approvalRule(approval: { decideAt: number } | null, tz: string): string | null {
  if (!approval) return null;
  return `The host approves each guest by ${formatDayTimeZone(approval.decideAt, tz)}. Your hold goes with your request; if the host declines or does not answer in time it is released and nothing moves.`;
}

/** The bond waiver for guests with a good record, or null when off. */
export function trustedRule(t: TrustedWaiverDto | null): string | null {
  if (!t) return null;
  return `No bond for guests whose wallet has checked in to ${t.minCheckins} or more Vowd events and never had a hold kept. Checked when you hold your seat, in the browser that holds your wallet.`;
}

/** "Ada, Grace and 9 others hold a seat"; null when nobody chose to show a name. */
export function guestsLine(p: GuestsPreviewDto): string | null {
  const names = p.names.filter((n) => n.trim() !== "");
  if (names.length === 0) return null;
  const others = Math.max(0, p.others);
  const parts = [...names];
  if (others > 0) parts.push(`${others} ${others === 1 ? "other" : "others"}`);
  const list = parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)!}`;
  const one = parts.length === 1;
  return `${list} ${one ? "holds" : "hold"} a seat`;
}
