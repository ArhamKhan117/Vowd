"use client";
// Deployment facts for labels that depend on configuration, fetched once per page.
import { useEffect, useState } from "react";
import type { PublicConfigDto } from "@/lib/shared/api";

let pending: Promise<PublicConfigDto | null> | null = null;

function load(): Promise<PublicConfigDto | null> {
  pending ??= fetch("/api/public-config")
    .then((r) => (r.ok ? (r.json() as Promise<PublicConfigDto>) : null))
    .catch(() => null);
  return pending;
}

/** null while loading or unknown; labels about email show only once the answer is "dev_mailbox". */
export function usePublicConfig(): PublicConfigDto | null {
  const [cfg, setCfg] = useState<PublicConfigDto | null>(null);
  useEffect(() => {
    let live = true;
    void load().then((c) => live && setCfg(c));
    return () => {
      live = false;
    };
  }, []);
  return cfg;
}
