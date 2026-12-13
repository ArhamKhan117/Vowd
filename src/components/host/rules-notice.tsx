"use client";
// The minimum seats rule as the host sees it on the dashboard: progress while it is open, then
// confirmed. A cancellation for too few seats is told by the cancelled banner.
import { Notice } from "@/components/ui";
import type { HostEventDto } from "@/lib/shared/api";
import { formatInZone } from "./time";

function seats(n: number): string {
  return `${n} ${n === 1 ? "seat" : "seats"}`;
}

export function QuorumNotice({ event }: { event: HostEventDto }) {
  const q = event.quorum;
  if (!q || q.failedAt !== null || event.status === "cancelled") return null;
  if (q.metAt !== null) {
    return (
      <Notice tone="success" title={`Confirmed: ${seats(q.min)} reached`}>
        The minimum was reached at {formatInZone(q.metAt, event.timezone)}. The event goes ahead whatever happens to single seats from here.
      </Notice>
    );
  }
  return (
    <Notice tone="info" title={`Minimum seats: ${q.held} of ${seats(q.min)} held`}>
      Decided at {formatInZone(q.decideAt, event.timezone)}. If fewer than {seats(q.min)} are held then, Vowd cancels the event and releases every hold. Nothing moves, and
      guests are emailed.
    </Notice>
  );
}
