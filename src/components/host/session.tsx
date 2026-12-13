"use client";
// The signed-in host for every console page. Loads GET /api/host/me once per visit, sends
// signed-out visitors to /host/login, and hands the CSRF token to mutations.
import { useRouter } from "next/navigation";
import { createContext, useContext, useEffect, type ReactNode } from "react";
import { HostShell } from "@/components/shell/host-shell";
import type { HostDto } from "@/lib/shared/api";
import { hostApi } from "./api";
import { ErrorBlock, LoadingBlock } from "./blocks";
import { useResource } from "./use-resource";

interface HostSession {
  host: HostDto;
  csrf: string;
  refresh: () => void;
}

const SessionContext = createContext<HostSession | null>(null);

export function useHostSession(): HostSession {
  const s = useContext(SessionContext);
  if (!s) throw new Error("useHostSession outside HostSessionProvider");
  return s;
}

export function HostSessionProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const me = useResource("me", (signal) => hostApi.me(signal));
  const signedOut = me.status === "error" && me.error.status === 401;

  useEffect(() => {
    if (signedOut) router.replace("/host/login");
  }, [signedOut, router]);

  if (me.status === "error" && !signedOut) {
    return (
      <div className="mx-auto max-w-xl px-4 py-16">
        <ErrorBlock title="Could not load your host account" error={me.error} onRetry={me.refresh} />
      </div>
    );
  }
  if (!me.data || signedOut)
    return (
      <div className="mx-auto max-w-xl px-4 py-16">
        <LoadingBlock label={signedOut ? "Taking you to sign in" : "Loading your account"} />
      </div>
    );

  return (
    <SessionContext.Provider value={{ host: me.data, csrf: me.data.csrfToken, refresh: me.refresh }}>
      <HostShell host={me.data}>{children}</HostShell>
    </SessionContext.Provider>
  );
}
