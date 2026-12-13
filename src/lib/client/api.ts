// Typed fetch wrappers for every endpoint the guest's browser calls. Guest endpoints are
// authenticated by the RSVP secret in the x-vowd-rsvp-secret header. Every `serverTime` field
// updates a clock offset: decisions use server time, the guest's clock is only for display and
// latency.
import type {
  ApiError,
  ClaimWaiverRequest,
  CodeCheckinRequest,
  CodeNonceRequest,
  CodeNonceResponse,
  CreateRsvpRequest,
  CreateRsvpResponse,
  GuestNodeDto,
  LockResponse,
  LockSentRequest,
  PublicEventDto,
  RegisterGuestNodeRequest,
  ReportChannelRequest,
  ReportLatencyRequest,
  TicketDto,
} from "@/lib/shared/api";

// ---------------------------------------------------------------------------------------------
// Shapes the shared contract (src/lib/shared/api.ts) does not define yet. Kept in one place so
// they are easy to reconcile with the route handlers.
// ---------------------------------------------------------------------------------------------

export type FunnelKind = "page_open" | "rsvp_start" | "setup_done" | "lock_done";

export interface FunnelRequest {
  kind: FunnelKind;
  session: string;
  durationMs?: number;
}

export interface ReleaseRequest {
  /** Required after the cutoff: the guest accepts that the hold will be kept unless waived. */
  confirmLate?: boolean;
}

/** Simulator proxy (FIBER_MODE=sim only). */
export interface SimPayResponse {
  status: string;
  paymentHash: string;
}

export const RSVP_SECRET_HEADER = "x-vowd-rsvp-secret";

export const paths = {
  event: (slug: string) => `/api/events/${encodeURIComponent(slug)}`,
  rsvps: (slug: string) => `/api/events/${encodeURIComponent(slug)}/rsvps`,
  funnel: (slug: string) => `/api/events/${encodeURIComponent(slug)}/funnel`,
  ics: (slug: string) => `/api/events/${encodeURIComponent(slug)}/ics`,
  guestNodes: () => `/api/guest-nodes`,
  guestNode: (id: string) => `/api/guest-nodes/${encodeURIComponent(id)}`,
  guestNodeChannel: (id: string) => `/api/guest-nodes/${encodeURIComponent(id)}/channel`,
  walletSalts: () => "/api/wallet-salts",
  walletSalt: (credentialId: string) => `/api/wallet-salts/${encodeURIComponent(credentialId)}`,
  ticket: (rsvpId: string) => `/api/rsvps/${encodeURIComponent(rsvpId)}`,
  lock: (rsvpId: string) => `/api/rsvps/${encodeURIComponent(rsvpId)}/lock`,
  lockSent: (rsvpId: string) => `/api/rsvps/${encodeURIComponent(rsvpId)}/lock-sent`,
  release: (rsvpId: string) => `/api/rsvps/${encodeURIComponent(rsvpId)}/release`,
  waiveBond: (rsvpId: string) => `/api/rsvps/${encodeURIComponent(rsvpId)}/waive-bond`,
  codeNonce: (rsvpId: string) => `/api/rsvps/${encodeURIComponent(rsvpId)}/code-nonce`,
  code: (rsvpId: string) => `/api/rsvps/${encodeURIComponent(rsvpId)}/code`,
  latency: (rsvpId: string) => `/api/rsvps/${encodeURIComponent(rsvpId)}/latency`,
  stream: (rsvpId: string, streamToken: string) => `/api/rsvps/${encodeURIComponent(rsvpId)}/stream?t=${encodeURIComponent(streamToken)}`,
  streamToken: (rsvpId: string) => `/api/rsvps/${encodeURIComponent(rsvpId)}/stream-token`,
  claim: (rsvpId: string) => `/api/offers/${encodeURIComponent(rsvpId)}/claim`,
  simPayer: () => `/api/dev/sim/payer`,
  simPay: () => `/api/dev/sim/pay`,
  simPayment: (payer: string, hash: string) => `/api/dev/sim/payment?payer=${encodeURIComponent(payer)}&hash=${encodeURIComponent(hash)}`,
  simOnline: () => `/api/dev/sim/online`,
  simBalance: (payer: string, asset?: string) => `/api/dev/sim/balance?payer=${encodeURIComponent(payer)}${asset && asset !== "ckb" ? `&asset=${encodeURIComponent(asset)}` : ""}`,
} as const;

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

export class ApiClientError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ApiClientError";
  }

  /** True when the request never reached the server (offline, DNS, CORS). */
  get isNetwork(): boolean {
    return this.status === 0;
  }
}

function isApiError(v: unknown): v is ApiError {
  if (typeof v !== "object" || v === null) return false;
  const e = (v as { error?: unknown }).error;
  return typeof e === "object" && e !== null && typeof (e as { code?: unknown }).code === "string";
}

export function toApiClientError(status: number, body: unknown): ApiClientError {
  if (isApiError(body)) {
    const { code, message, ...extra } = body.error;
    return new ApiClientError(status, code, typeof message === "string" ? message : code, extra);
  }
  if (status === 404) return new ApiClientError(404, "not_found", "Not found");
  if (status === 503) return new ApiClientError(503, "unavailable", "Vowd is busy right now. Please try again in a few minutes.");
  return new ApiClientError(status, "http_" + status, `Request failed (${status})`);
}

// ---------------------------------------------------------------------------------------------
// Server clock
// ---------------------------------------------------------------------------------------------

let serverOffsetMs = 0;
let offsetKnown = false;
const offsetListeners = new Set<() => void>();

/** Offset estimate from a response; uses the midpoint of the request to cancel symmetric latency. */
export function noteServerTime(serverTime: number, sentAt: number, receivedAt: number): void {
  if (!Number.isFinite(serverTime) || serverTime <= 0) return;
  serverOffsetMs = Math.round(serverTime - (sentAt + receivedAt) / 2);
  offsetKnown = true;
  for (const l of offsetListeners) l();
}

export function serverNow(): number {
  return Date.now() + serverOffsetMs;
}

export function serverOffset(): { offsetMs: number; known: boolean } {
  return { offsetMs: serverOffsetMs, known: offsetKnown };
}

export function onServerOffset(fn: () => void): () => void {
  offsetListeners.add(fn);
  return () => offsetListeners.delete(fn);
}

// ---------------------------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------------------------

export interface RequestOptions {
  method?: "GET" | "POST";
  body?: unknown;
  secret?: string | null;
  signal?: AbortSignal;
  keepalive?: boolean;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

let fetchImpl: FetchLike = (input, init) => fetch(input, init);

/** Tests swap the transport. */
export function setFetch(f: FetchLike): void {
  fetchImpl = f;
}

export async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.secret) headers[RSVP_SECRET_HEADER] = opts.secret;
  const sentAt = Date.now();
  let res: Response;
  try {
    res = await fetchImpl(path, {
      method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: opts.signal,
      keepalive: opts.keepalive,
      cache: "no-store",
      credentials: "same-origin",
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiClientError(0, "network", "Can't reach Vowd. Check your connection and try again.");
  }
  const receivedAt = Date.now();
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!res.ok) throw toApiClientError(res.status, data);
  const st = (data as { serverTime?: unknown } | null)?.serverTime;
  if (typeof st === "number") noteServerTime(st, sentAt, receivedAt);
  return data as T;
}

// ---------------------------------------------------------------------------------------------
// Guest endpoints
// ---------------------------------------------------------------------------------------------

export const api = {
  getEvent: (slug: string, signal?: AbortSignal) => request<PublicEventDto>(paths.event(slug), { signal }),

  createRsvp: (slug: string, body: CreateRsvpRequest) => request<CreateRsvpResponse>(paths.rsvps(slug), { body }),

  funnel: (slug: string, body: FunnelRequest) => request<unknown>(paths.funnel(slug), { body, keepalive: true }),

  registerGuestNode: (body: RegisterGuestNodeRequest, secret: string) => request<GuestNodeDto>(paths.guestNodes(), { body, secret }),

  getGuestNode: (id: string, secret?: string | null, signal?: AbortSignal) => request<GuestNodeDto>(paths.guestNode(id), { secret, signal }),

  saveWalletSalt: (body: { credentialId: string; salt: string }) => request<{ ok: true }>(paths.walletSalts(), { body }),

  getWalletSalt: (credentialId: string) => request<{ salt: string }>(paths.walletSalt(credentialId)),

  reportChannel: (id: string, body: ReportChannelRequest, secret?: string | null) =>
    request<GuestNodeDto | null>(paths.guestNodeChannel(id), { body, secret }),

  getTicket: (rsvpId: string, secret: string, signal?: AbortSignal) => request<TicketDto>(paths.ticket(rsvpId), { secret, signal }),

  /** A read-only token for the live stream URL, so the RSVP secret never appears in a URL. */
  streamToken: (rsvpId: string, secret: string) => request<{ token: string; expiresAt: number }>(paths.streamToken(rsvpId), { body: {}, secret }),

  /** abandonPaymentHash: this browser's node reports that earlier attempt as Failed. */
  lock: (rsvpId: string, secret: string, abandonPaymentHash?: string) =>
    request<LockResponse>(paths.lock(rsvpId), { body: abandonPaymentHash ? { abandonPaymentHash } : {}, secret }),

  lockSent: (rsvpId: string, body: LockSentRequest, secret: string) => request<TicketDto | null>(paths.lockSent(rsvpId), { body, secret }),

  release: (rsvpId: string, body: ReleaseRequest, secret: string) => request<TicketDto | null>(paths.release(rsvpId), { body, secret }),

  /** Trusted guests: skip the bond, proving this browser holds an earlier ticket of the same wallet. */
  waiveBond: (rsvpId: string, body: ClaimWaiverRequest, secret: string) => request<TicketDto>(paths.waiveBond(rsvpId), { body, secret }),

  codeNonce: (rsvpId: string, body: CodeNonceRequest, secret: string) => request<CodeNonceResponse>(paths.codeNonce(rsvpId), { body, secret }),

  submitCode: (rsvpId: string, body: CodeCheckinRequest, secret: string) => request<TicketDto | null>(paths.code(rsvpId), { body, secret }),

  reportLatency: (rsvpId: string, body: ReportLatencyRequest, secret: string) => request<unknown>(paths.latency(rsvpId), { body, secret }),

  claimOffer: (rsvpId: string, secret: string) => request<TicketDto | null>(paths.claim(rsvpId), { body: {}, secret }),

  sim: {
    createPayer: () => request<{ pubkey: string }>(paths.simPayer(), { body: {} }),
    pay: (payer: string, invoice: string, tlcExpiryLimitMs: number) =>
      request<SimPayResponse>(paths.simPay(), { body: { payer, invoice, tlcExpiryLimitMs } }),
    payment: (payer: string, hash: string) => request<{ status: string } | null>(paths.simPayment(payer, hash)),
    online: (payer: string, online: boolean, keepalive = false) => request<unknown>(paths.simOnline(), { body: { payer, online }, keepalive }),
    balance: (payer: string, asset?: string) => request<{ shannons: string }>(paths.simBalance(payer, asset)),
  },
};

/** Human message for any error thrown by the wrappers or the wallet. */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiClientError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}
