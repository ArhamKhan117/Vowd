// Starting a browser Fiber node reads the Fiber scripts' cells from a public CKB RPC. A hiccup there
// ("failed to init contracts context: Cannot resolve cell dep ...") fails the start although nothing
// is wrong; it clears on a second try. Retry only those errors, each time with a fresh node.
import { sleep } from "./sleep";

export const TRANSIENT_START_ERROR = /contracts context|resolve cell dep|failed to fetch|network ?error|timed? ?out|\b(429|502|503|504)\b/i;

interface Startable {
  stop(): Promise<unknown>;
}

export async function startWithRetry<F extends Startable>(
  make: () => F,
  start: (node: F) => Promise<unknown>,
  { attempts = 3, backoffMs = 1500, signal }: { attempts?: number; backoffMs?: number; signal?: AbortSignal } = {},
): Promise<F> {
  for (let attempt = 1; ; attempt++) {
    const node = make();
    try {
      await start(node);
      return node;
    } catch (err) {
      await Promise.resolve()
        .then(() => node.stop())
        .catch(() => undefined);
      const msg = err instanceof Error ? err.message : String(err);
      // A watchtower that cannot be reached is not retried: the wallet starts without it at once.
      if (attempt >= attempts || !TRANSIENT_START_ERROR.test(msg) || /watchtower/i.test(msg)) throw err;
      await sleep(backoffMs * attempt, signal);
    }
  }
}
