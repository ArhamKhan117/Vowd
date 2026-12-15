"use client";
// The landing page's live data: the public feed (totals and open events) and the service health,
// fetched once in the browser and shared by every panel, then refreshed gently while the tab is
// visible. Nothing here starts a wallet or a node.
import { createContext, useContext, useEffect, useSyncExternalStore, type ReactNode } from "react";
import { request } from "@/components/host/api";
import { useResource, type ResourceState } from "@/components/host/use-resource";
import type { PublicFeedDto } from "@/lib/shared/api";

/** GET /api/health (src/app/api/health/route.ts). */
interface HealthDto {
  ok: boolean;
  mode: string;
  db: boolean;
  hub: { ok: boolean; pubkey?: string };
  worker: { heartbeatAt: number | null };
}

type Live<T> = ResourceState<T> & { refresh: () => void };

interface LiveData {
  feed: Live<PublicFeedDto>;
  health: Live<HealthDto>;
}

const LiveContext = createContext<LiveData | null>(null);

const FEED_EVERY_MS = 30_000;
// Each health call asks the hub for node_info, so it is polled slowly.
const HEALTH_EVERY_MS = 60_000;

function useWhileVisible(run: () => void, everyMs: number): void {
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState === "visible") run();
    }, everyMs);
    return () => clearInterval(id);
  }, [run, everyMs]);
}

export function LiveDataProvider({ children }: { children: ReactNode }) {
  const feed = useResource("landing-feed", (signal) => request<PublicFeedDto>("/api/public/feed", { signal }));
  const health = useResource("landing-health", (signal) => request<HealthDto>("/api/health", { signal }));
  useWhileVisible(feed.refresh, FEED_EVERY_MS);
  useWhileVisible(health.refresh, HEALTH_EVERY_MS);
  return <LiveContext.Provider value={{ feed, health }}>{children}</LiveContext.Provider>;
}

export function useLiveData(): LiveData {
  const v = useContext(LiveContext);
  if (!v) throw new Error("useLiveData needs LiveDataProvider");
  return v;
}

const noop = () => () => {};

/** False during server render and hydration, true after: for values that depend on the clock. */
export function useMounted(): boolean {
  return useSyncExternalStore(
    noop,
    () => true,
    () => false,
  );
}
