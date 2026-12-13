// One wallet per browser profile at a time: two tabs running the same Fiber node would fight
// over its IndexedDB store. The Web Locks API holds a lock only while the callback's promise is
// pending, so we keep that promise open until the wallet stops (or the tab closes).

let release: (() => void) | null = null;
let pending: Promise<boolean> | null = null;

export const WALLET_LOCK = "vowd-wallet";

export function acquireWalletLock(): Promise<boolean> {
  if (release) return Promise.resolve(true);
  if (pending) return pending;
  if (typeof navigator === "undefined" || !("locks" in navigator) || !navigator.locks) {
    // Without Web Locks, fiber-js itself refuses a second start ("Node already in use").
    return Promise.resolve(true);
  }
  pending = new Promise<boolean>((resolve) => {
    void navigator.locks
      .request(WALLET_LOCK, { ifAvailable: true }, async (lock) => {
        if (!lock) {
          resolve(false);
          return;
        }
        await new Promise<void>((done) => {
          release = done;
          resolve(true);
        });
      })
      .catch(() => resolve(false))
      .finally(() => {
        pending = null;
      });
  });
  const p = pending;
  return p.then((ok) => {
    if (!ok) pending = null;
    return ok;
  });
}

export function releaseWalletLock(): void {
  const r = release;
  release = null;
  pending = null;
  r?.();
}

/** True when another tab currently holds the wallet. */
export async function walletBusyElsewhere(): Promise<boolean> {
  if (release) return false;
  if (typeof navigator === "undefined" || !navigator.locks?.query) return false;
  const q = await navigator.locks.query();
  return (q.held ?? []).some((l) => l.name === WALLET_LOCK);
}
