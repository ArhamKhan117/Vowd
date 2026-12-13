// Client for Luma's public API (https://docs.luma.com/reference), limited to what the guest sync
// needs. The base URL comes from config only (fixed to https://public-api.luma.com outside
// tests), redirects are refused so the key header never follows one, every call has a timeout and
// a response size cap, and the key is never logged or put into an error message.
// Sources: https://docs.luma.com/reference/getting-started-with-your-api, .../rate-limits, the
// OpenAPI spec at https://public-api.luma.com/openapi.json and https://help.luma.com/p/webhooks.
import type { Config } from "../config";

export const LUMA_TIMEOUT_MS = 10_000;
export const LUMA_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** Page size we ask for; Luma enforces its own (undocumented) maximum and we follow next_cursor. */
export const LUMA_PAGE_LIMIT = 100;
/** Guest pages per sync: 100 pages is about 10,000 registrations, far past any Vowd event. */
export const LUMA_MAX_GUEST_PAGES = 100;
/** Luma blocks a key for one minute after a 429 when no Retry-After is sent. */
export const LUMA_DEFAULT_BLOCK_MS = 60_000;

export type LumaErrorKind = "auth" | "rate_limited" | "not_found" | "bad_request" | "unavailable" | "bad_response";

export class LumaApiError extends Error {
  constructor(
    readonly kind: LumaErrorKind,
    readonly status: number,
    message: string,
    /** For rate_limited: how long Luma asked us to wait. */
    readonly retryAfterMs = 0,
  ) {
    super(message);
    this.name = "LumaApiError";
  }
}

/** What the last response said about the rate-limit window (X-RateLimit-* headers). */
export interface LumaRateInfo {
  remaining: number | null;
  resetAt: number | null;
}

export interface LumaKeySelf {
  id: string;
  maskedKey: string;
  scope: "calendar" | "organization";
  calendar: { id: string; name: string } | null;
}

export interface LumaEventSummary {
  id: string;
  name: string;
  startsAt: number | null;
  endsAt: number | null;
  timezone: string;
  url: string;
  /** "manage" when the key's calendar manages the event (guest lists are readable). */
  access: string;
  platform: string;
}

export interface LumaGuest {
  email: string;
  name: string;
  approvalStatus: string;
  checkedInAt: number | null;
}

export interface LumaWebhook {
  id: string;
  secret: string;
  status: string;
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };

const isObj = (v: Json | undefined): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: Json | undefined): string => (typeof v === "string" ? v : "");
const time = (v: Json | undefined): number | null => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
};

export interface LumaClientOptions {
  apiKey: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

export class LumaClient {
  /** Rate-limit headers from the most recent response, for pacing. */
  rate: LumaRateInfo = { remaining: null, resetAt: null };
  /** Requests sent by this client (tests and job reports). */
  requests = 0;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(private readonly opts: LumaClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
  }

  // ---------- endpoints ----------

  /** GET /v1/api-keys/get-self: the cheapest call that proves a key works. */
  async getSelf(): Promise<LumaKeySelf> {
    const body = await this.call("GET", "/v1/api-keys/get-self");
    const scope = isObj(body.scope) ? body.scope : {};
    const cal = isObj(body.calendar) ? body.calendar : null;
    const id = str(body.id);
    if (!id) throw badResponse();
    return {
      id,
      maskedKey: str(body.masked_key).slice(0, 80),
      scope: str(scope.type) === "organization" ? "organization" : "calendar",
      calendar: cal && str(cal.id) ? { id: str(cal.id), name: str(cal.name).slice(0, 200) } : null,
    };
  }

  /** GET /v1/calendars/events/list, events the calendar manages starting after `after`. */
  async listEvents(after: number, maxPages = 4): Promise<LumaEventSummary[]> {
    const out: LumaEventSummary[] = [];
    await this.paginate(
      "/v1/calendars/events/list",
      { after: new Date(after).toISOString(), sort_column: "start_at", sort_direction: "asc" },
      maxPages,
      (entry) => {
        const ev = eventOf(entry);
        if (ev) out.push(ev);
      },
    );
    return out;
  }

  /** GET /v1/events/get. */
  async getEvent(eventId: string): Promise<LumaEventSummary> {
    const body = await this.call("GET", "/v1/events/get", { event_id: eventId });
    const ev = eventOf(body);
    if (!ev) throw badResponse();
    return ev;
  }

  /** GET /v1/entities/lookup: resolves a Luma URL or slug to an event id. */
  async lookupEventId(slugOrUrl: string): Promise<string | null> {
    const body = await this.call("GET", "/v1/entities/lookup", { slug: slugOrUrl });
    const entity = isObj(body.entity) ? body.entity : null;
    if (!entity || str(entity.type) !== "event" || !isObj(entity.event)) return null;
    return str(entity.event.id) || null;
  }

  /**
   * GET /v1/events/guests/list, every page. Returns registrants only (Going, Pending, Waitlist);
   * invited and declined guests never registered. Throws if any page fails, so a caller never
   * mistakes a partial list for the whole one.
   */
  async listGuests(eventId: string): Promise<LumaGuest[]> {
    const byEmail = new Map<string, LumaGuest>();
    const complete = await this.paginate("/v1/events/guests/list", { event_id: eventId }, LUMA_MAX_GUEST_PAGES, (entry) => {
      const g = guestOf(entry);
      if (g && !byEmail.has(g.email)) byEmail.set(g.email, g);
    });
    if (!complete) throw new LumaApiError("bad_response", 200, `This Luma event has more than ${LUMA_MAX_GUEST_PAGES * LUMA_PAGE_LIMIT} guests; Vowd syncs up to that many.`);
    return [...byEmail.values()];
  }

  /** POST /v2/webhooks/create. */
  async createWebhook(url: string, eventTypes: string[]): Promise<LumaWebhook> {
    const body = await this.call("POST", "/v2/webhooks/create", undefined, { url, event_types: eventTypes });
    const id = str(body.id);
    const secret = str(body.secret);
    if (!id || !secret) throw badResponse();
    return { id, secret, status: str(body.status) };
  }

  /** POST /v1/webhooks/delete. */
  async deleteWebhook(id: string): Promise<void> {
    await this.call("POST", "/v1/webhooks/delete", undefined, { id });
  }

  // ---------- plumbing ----------

  /** Follows next_cursor until has_more is false. Returns false when maxPages ran out first. */
  private async paginate(path: string, query: Record<string, string>, maxPages: number, onEntry: (e: Obj) => void): Promise<boolean> {
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; page < maxPages; page++) {
      const body = await this.call("GET", path, { ...query, pagination_limit: String(LUMA_PAGE_LIMIT), ...(cursor ? { pagination_cursor: cursor } : {}) });
      if (!Array.isArray(body.entries)) throw badResponse();
      for (const e of body.entries) if (isObj(e)) onEntry(e);
      const next = str(body.next_cursor);
      if (body.has_more !== true || !next) return true;
      if (seen.has(next)) throw new LumaApiError("bad_response", 200, "Luma repeated a page cursor.");
      seen.add(next);
      cursor = next;
    }
    return false;
  }

  private async call(method: "GET" | "POST", path: string, query?: Record<string, string>, payload?: unknown): Promise<Obj> {
    const url = new URL(path, this.opts.baseUrl);
    for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, v);
    const headers: Record<string, string> = { accept: "application/json", "x-luma-api-key": this.opts.apiKey, "user-agent": "Vowd/1.0" };
    if (payload !== undefined) headers["content-type"] = "application/json";
    this.requests++;
    let res: Response;
    try {
      res = await this.fetchImpl(url.href, {
        method,
        headers,
        body: payload === undefined ? undefined : JSON.stringify(payload),
        redirect: "error",
        signal: AbortSignal.timeout(LUMA_TIMEOUT_MS),
        cache: "no-store",
      });
    } catch {
      throw new LumaApiError("unavailable", 0, "Luma did not answer in time.");
    }
    this.readRate(res);
    const text = await readCapped(res);
    if (res.status === 429) {
      const retry = Number(res.headers.get("retry-after"));
      const ms = Number.isFinite(retry) && retry > 0 ? Math.min(retry * 1000, 15 * 60_000) : LUMA_DEFAULT_BLOCK_MS;
      throw new LumaApiError("rate_limited", 429, "Luma asked us to slow down.", ms);
    }
    if (res.status === 401 || res.status === 403) throw new LumaApiError("auth", res.status, "Luma refused the API key.");
    if (res.status === 404) throw new LumaApiError("not_found", 404, "Luma could not find that.");
    if (res.status >= 500) throw new LumaApiError("unavailable", res.status, `Luma answered with HTTP ${res.status}.`);
    if (!res.ok) throw new LumaApiError("bad_request", res.status, `Luma answered with HTTP ${res.status}${lumaMessage(text)}.`);
    if (text === null) throw new LumaApiError("bad_response", res.status, "Luma's answer was too large.");
    try {
      const body = (text ? JSON.parse(text) : {}) as Json;
      if (!isObj(body)) throw new Error("not an object");
      return body;
    } catch {
      throw badResponse();
    }
  }

  private readRate(res: Response): void {
    const remaining = Number(res.headers.get("x-ratelimit-remaining"));
    const reset = res.headers.get("x-ratelimit-reset");
    this.rate = { remaining: res.headers.has("x-ratelimit-remaining") && Number.isFinite(remaining) ? remaining : null, resetAt: parseReset(reset, this.now()) };
  }
}

export function lumaClient(config: Pick<Config, "LUMA_API_URL">, apiKey: string, opts: { fetchImpl?: typeof fetch; now?: () => number } = {}): LumaClient {
  return new LumaClient({ apiKey, baseUrl: config.LUMA_API_URL, ...opts });
}

function badResponse(): LumaApiError {
  return new LumaApiError("bad_response", 200, "Luma sent an answer we could not read.");
}

/** X-RateLimit-Reset may be epoch seconds, epoch milliseconds or an ISO date; the docs say "timestamp". */
function parseReset(v: string | null, now: number): number | null {
  if (!v) return null;
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) {
    const ms = n < 1e11 ? n * 1000 : n;
    return ms > now - 24 * 3600_000 && ms < now + 24 * 3600_000 ? ms : null;
  }
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** A short, printable reason from Luma's error body (no keys are ever in it). */
function lumaMessage(text: string | null): string {
  if (!text) return "";
  try {
    const body = JSON.parse(text) as Json;
    const msg = isObj(body) ? str(body.message) || (isObj(body.error) ? str(body.error.message) : str(body.error)) : "";
    const clean = msg.replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, 160);
    return clean ? `: ${clean}` : "";
  } catch {
    return "";
  }
}

async function readCapped(res: Response): Promise<string | null> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > LUMA_MAX_RESPONSE_BYTES) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > LUMA_MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks, total));
}

/** Flat entries since 2026; older nested `event` copies are read as a fallback. */
function eventOf(entry: Obj): LumaEventSummary | null {
  const e = str(entry.id) ? entry : isObj(entry.event) ? entry.event : null;
  if (!e || !str(e.id)) return null;
  return {
    id: str(e.id).slice(0, 100),
    name: str(e.name).slice(0, 200) || "Untitled Luma event",
    startsAt: time(e.start_at),
    endsAt: time(e.end_at),
    timezone: str(e.timezone).slice(0, 64),
    url: str(e.url).slice(0, 300),
    access: str(e.access) || "manage",
    platform: str(e.platform) || "luma",
  };
}

export const LUMA_REGISTRANT_STATUSES = new Set(["approved", "pending_approval", "waitlist"]);

export function normalizeEmail(v: string): string {
  return v.trim().toLowerCase();
}

function guestOf(entry: Obj): LumaGuest | null {
  const g = str(entry.user_email) || str(entry.email) ? entry : isObj(entry.guest) ? entry.guest : entry;
  const email = normalizeEmail(str(g.user_email) || str(g.email));
  const status = str(g.approval_status);
  if (!email || !email.includes("@") || email.length > 320 || !LUMA_REGISTRANT_STATUSES.has(status)) return null;
  const name = (str(g.user_name) || [str(g.user_first_name), str(g.user_last_name)].filter(Boolean).join(" ")).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 120);
  let checkedInAt: number | null = null;
  if (Array.isArray(g.event_tickets)) {
    for (const t of g.event_tickets) {
      const at = isObj(t) ? time(t.checked_in_at) : null;
      if (at !== null && (checkedInAt === null || at < checkedInAt)) checkedInAt = at;
    }
  }
  return { email, name, approvalStatus: status, checkedInAt };
}

/** The last path segment of a Luma URL or a bare slug, for matching an event's saved link. */
export function lumaSlug(v: string): string {
  const s = v.trim();
  if (!s) return "";
  try {
    const u = new URL(s.includes("://") ? s : `https://luma.com/${s.replace(/^\/+/, "")}`);
    return u.pathname.split("/").filter(Boolean).at(-1)?.toLowerCase() ?? "";
  } catch {
    return "";
  }
}
