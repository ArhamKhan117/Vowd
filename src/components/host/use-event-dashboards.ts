"use client";
// The host's per-event figures for the overview, the events list and the attendance log: every
// non-draft event's dashboard from one request (GET /api/host/summary), kept for a short while so
// moving between console pages does not ask again.
import { useEffect, useState } from "react";
import type { DashboardDto } from "@/lib/shared/api";
import { hostApi, type HostEventListItem } from "./api";

/** The server reads at most this many events (newest first); older ones are left out of the figures. */
export const DASHBOARD_LIMIT = 100;
const FRESH_MS = 30_000;

let cache: { at: number; key: string; data: { dashboards: DashboardDto[]; skipped: number } } | null = null;

export interface EventDashboards {
  /** Dashboards by event id. */
  byId: Map<string, DashboardDto>;
  /** Event ids whose figures could not be read (all of them when the request failed). */
  failed: string[];
  /** True until the summary has answered or failed. */
  loading: boolean;
  /** Events left out because of the limit. */
  skipped: number;
}

export function useEventDashboards(events: HostEventListItem[] | undefined, nonce = 0): EventDashboards {
  // Refetch when the set of events or their status changes (a publish, a cancel), or on demand.
  const key = events ? `${nonce}:${events.map((e) => `${e.id}@${e.status}`).join(",")}` : null;
  const [state, setState] = useState<{ key: string | null; data: { dashboards: DashboardDto[]; skipped: number } | null; failed: boolean }>({
    key: null,
    data: null,
    failed: false,
  });

  useEffect(() => {
    if (key === null) return;
    if (cache && cache.key === key && Date.now() - cache.at < FRESH_MS) {
      const data = cache.data;
      queueMicrotask(() => setState({ key, data, failed: false }));
      return;
    }
    const ctrl = new AbortController();
    hostApi
      .summary(ctrl.signal)
      .then((data) => {
        cache = { at: Date.now(), key, data };
        setState({ key, data, failed: false });
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setState({ key, data: null, failed: true });
      });
    return () => ctrl.abort();
  }, [key]);

  const current = state.key === key;
  const byId = new Map((current ? (state.data?.dashboards ?? []) : []).map((d) => [d.event.id, d]));
  return {
    byId,
    failed: current && state.failed ? (events ?? []).filter((e) => e.status !== "draft").map((e) => e.id) : [],
    loading: key !== null && !current,
    skipped: current ? (state.data?.skipped ?? 0) : 0,
  };
}
