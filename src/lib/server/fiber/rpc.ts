// JSON-RPC transport for fnn with a per-node concurrency limit, a priority lane for door
// actions, exponential backoff on HTTP 429 (upstream issue 1742: ~100 concurrent requests
// then 429) and timeouts. Biscuit tokens go in the Authorization header and are never logged.

export class FiberRpcError extends Error {
  constructor(
    readonly method: string,
    message: string,
    readonly code?: number,
    readonly httpStatus?: number,
  ) {
    super(`${method}: ${message}`);
    this.name = "FiberRpcError";
  }
  /** True when the node could not be reached at all (so the outcome of a write is unknown). */
  get unreachable(): boolean {
    return this.httpStatus === undefined && this.code === undefined;
  }
}

export type Priority = "high" | "normal";

export interface FiberTransport {
  readonly name: string;
  call<T>(method: string, params?: unknown[], opts?: { priority?: Priority; timeoutMs?: number }): Promise<T>;
}

interface Waiter {
  priority: Priority;
  resolve: () => void;
}

class Semaphore {
  private active = 0;
  private readonly queue: Waiter[] = [];
  constructor(private readonly limit: number) {}
  async acquire(priority: Priority): Promise<() => void> {
    if (this.active < this.limit) {
      this.active++;
      return () => this.release();
    }
    await new Promise<void>((resolve) => {
      const w = { priority, resolve };
      if (priority === "high") {
        const firstNormal = this.queue.findIndex((q) => q.priority === "normal");
        this.queue.splice(firstNormal < 0 ? this.queue.length : firstNormal, 0, w);
      } else this.queue.push(w);
    });
    this.active++;
    return () => this.release();
  }
  private release(): void {
    this.active--;
    this.queue.shift()?.resolve();
  }
}

export interface HttpTransportOptions {
  name: string;
  url: string;
  token?: string;
  maxConcurrent?: number;
  timeoutMs?: number;
  maxRetries429?: number;
  fetchImpl?: typeof fetch;
}

export class HttpFiberTransport implements FiberTransport {
  readonly name: string;
  private readonly sem: Semaphore;
  private id = 0;
  constructor(private readonly opts: HttpTransportOptions) {
    this.name = opts.name;
    this.sem = new Semaphore(opts.maxConcurrent ?? 8);
  }

  async call<T>(method: string, params: unknown[] = [], o: { priority?: Priority; timeoutMs?: number } = {}): Promise<T> {
    const release = await this.sem.acquire(o.priority ?? "normal");
    try {
      const maxRetries = this.opts.maxRetries429 ?? 5;
      for (let attempt = 0; ; attempt++) {
        let res: Response;
        try {
          res = await (this.opts.fetchImpl ?? fetch)(this.opts.url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(this.opts.token ? { authorization: `Bearer ${this.opts.token}` } : {}),
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: ++this.id, method, params }),
            signal: AbortSignal.timeout(o.timeoutMs ?? this.opts.timeoutMs ?? 15_000),
          });
        } catch (err) {
          throw new FiberRpcError(method, `unreachable (${err instanceof Error ? err.name : "error"})`);
        }
        if (res.status === 429 && attempt < maxRetries) {
          await sleep(Math.min(250 * 2 ** attempt, 4000) + Math.floor(Math.random() * 100));
          continue;
        }
        if (res.status === 401 || res.status === 403) throw new FiberRpcError(method, "unauthorized", undefined, res.status);
        if (!res.ok) throw new FiberRpcError(method, `HTTP ${res.status}`, undefined, res.status);
        const body = (await res.json()) as { result?: T; error?: { code: number; message: string } };
        if (body.error) throw new FiberRpcError(method, body.error.message, body.error.code, res.status);
        return body.result as T;
      }
    } finally {
      release();
    }
  }
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
