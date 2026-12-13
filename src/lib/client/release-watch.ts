// Measures a release as the guest sees it: once the ticket stream says "checked in", poll the
// browser node's get_payment every 250 ms for up to 30 s until the hold fails back. Polling only
// after the server's push means the number measures the release, not the poll period.
import type { PaymentStatus } from "./channels";

export const RELEASE_POLL_MS = 250;
export const RELEASE_WINDOW_MS = 30_000;

export interface BalanceSnapshot {
  /** Spendable on the guest's side. */
  local: bigint;
  /** Still locked in pending holds. */
  held: bigint;
}

export interface ReleaseWatchResult {
  outcome: "released" | "kept" | "timeout" | "aborted";
  latencyMs: number | null;
  after: BalanceSnapshot | null;
}

export interface ReleaseWatchDeps {
  paymentStatus: (hash: string) => Promise<PaymentStatus | null>;
  balance: () => Promise<BalanceSnapshot | null>;
  /** Monotonic clock (performance.now in the browser). */
  now: () => number;
  sleep: (ms: number) => Promise<void>;
}

export async function watchRelease(
  paymentHash: string,
  deps: ReleaseWatchDeps,
  opts: { startedAt?: number; intervalMs?: number; windowMs?: number; signal?: AbortSignal } = {},
): Promise<ReleaseWatchResult> {
  const t0 = opts.startedAt ?? deps.now();
  const interval = opts.intervalMs ?? RELEASE_POLL_MS;
  const windowMs = opts.windowMs ?? RELEASE_WINDOW_MS;
  while (deps.now() - t0 <= windowMs) {
    if (opts.signal?.aborted) return { outcome: "aborted", latencyMs: null, after: null };
    let st: PaymentStatus | null = null;
    try {
      st = await deps.paymentStatus(paymentHash);
    } catch {
      st = null;
    }
    if (st === "Failed") {
      const latencyMs = Math.max(0, Math.round(deps.now() - t0));
      const after = await deps.balance().catch(() => null);
      return { outcome: "released", latencyMs, after };
    }
    if (st === "Success") return { outcome: "kept", latencyMs: null, after: await deps.balance().catch(() => null) };
    await deps.sleep(interval);
  }
  return { outcome: "timeout", latencyMs: null, after: null };
}

/** Total in the channel stays the same across a release: that is "nothing moved". */
export function totalOf(b: BalanceSnapshot): bigint {
  return b.local + b.held;
}
