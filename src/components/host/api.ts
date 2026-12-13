// Typed browser client for the host console, the door scanner, the public log, the dev
// mailbox and the admin page. Every path lives here so the contract with the route handlers is
// visible in one place.
//
// Shapes come from src/lib/shared/api.ts. Where that file does not pin a path or a response
// envelope yet, the type below is marked "Contract gap" and the reader accepts both a bare value
// and the obvious envelope, so the UI keeps working while the route handlers settle.
import type {
  TicketStatus,
  AdminOverviewDto,
  AttendanceLogDto,
  ConnectNodeRequest,
  DashboardDto,
  DoorGuestDto,
  DoorLinkDto,
  EventInput,
  HostDto,
  HostEventDto,
  NodeTestResult,
  OnlineCodeDto,
  PublicEventDto,
  RepeatEventRequest,
  RepeatEventResponse,
  ScanResultDto,
  VenueCodeDto,
} from "@/lib/shared/api";

// ---------- errors ----------

export class ApiClientError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ApiClientError";
  }

  /** True when the request never reached the server (offline, DNS, connection reset). */
  get isNetwork(): boolean {
    return this.status === 0;
  }
}

const NETWORK_MESSAGE = "Could not reach Vowd. Check your connection and try again.";

function messageFor(status: number): string {
  if (status === 401) return "Please sign in again.";
  if (status === 403) return "You do not have access to this.";
  if (status === 404) return "Not found.";
  if (status === 429) return "Too many requests. Please wait a moment and try again.";
  if (status >= 500) return "Something went wrong on our side. Holds are safe; please try again.";
  return `Request failed (${status}).`;
}

async function parseError(res: Response): Promise<ApiClientError> {
  let code = `http_${res.status}`;
  let message = messageFor(res.status);
  let detail: Record<string, unknown> = {};
  try {
    const body = (await res.json()) as { error?: { code?: unknown; message?: unknown } & Record<string, unknown> };
    if (body && typeof body === "object" && body.error && typeof body.error === "object") {
      if (typeof body.error.code === "string") code = body.error.code;
      if (typeof body.error.message === "string" && body.error.message) message = body.error.message;
      detail = body.error;
    }
  } catch {
    // Not JSON (an HTML error page, or an empty body); keep the generic message.
  }
  return new ApiClientError(res.status, code, message, detail);
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  /** Host mutations carry the session's CSRF token. */
  csrf?: string;
  signal?: AbortSignal;
}

export interface ApiResult<T> {
  data: T;
  /** Server time from the Date header (ms), used to correct countdowns for clock skew. */
  serverDate: number | null;
}

export async function requestWithMeta<T>(path: string, opts: RequestOptions = {}): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  if (opts.csrf) headers["x-csrf-token"] = opts.csrf;
  let res: Response;
  try {
    res = await fetch(path, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      credentials: "same-origin",
      cache: "no-store",
      signal: opts.signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiClientError(0, "network", NETWORK_MESSAGE);
  }
  if (!res.ok) throw await parseError(res);
  const dateHeader = res.headers.get("date");
  const serverDate = dateHeader ? Date.parse(dateHeader) : NaN;
  if (res.status === 204) return { data: undefined as T, serverDate: Number.isFinite(serverDate) ? serverDate : null };
  const text = await res.text();
  let data: T;
  try {
    data = (text ? JSON.parse(text) : undefined) as T;
  } catch {
    throw new ApiClientError(res.status, "bad_response", "The server sent a response we could not read.");
  }
  return { data, serverDate: Number.isFinite(serverDate) ? serverDate : null };
}

export async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  return (await requestWithMeta<T>(path, opts)).data;
}

/** Accepts `[...]` or `{ [key]: [...] }`, so a list endpoint can settle on either envelope. */
export function unwrapList<T>(value: unknown, key: string): T[] {
  if (Array.isArray(value)) return value as T[];
  if (value && typeof value === "object") {
    const inner = (value as Record<string, unknown>)[key];
    if (Array.isArray(inner)) return inner as T[];
  }
  return [];
}

/** Accepts `{...}` or `{ [key]: {...} }` for single-object endpoints. */
export function unwrapObject<T>(value: unknown, key: string): T {
  if (value && typeof value === "object" && key in (value as Record<string, unknown>)) {
    const inner = (value as Record<string, unknown>)[key];
    if (inner && typeof inner === "object") return inner as T;
  }
  return value as T;
}

const enc = encodeURIComponent;

// ---------- shapes not pinned by src/lib/shared/api.ts (contract gaps) ----------

/** Contract gap: POST /api/host/login response. `devMailbox` is set when email is mocked locally. */
export interface LoginResponse {
  ok?: boolean;
  devMailbox?: string | boolean | null;
  /** Email is mocked and the link is not shown anywhere: nothing will arrive. */
  emailOff?: boolean;
}

/** GET /api/host/bond-suggestion?costPerHeadCkb= (normalised: the service returns `bondCkb` and `note`). */
export interface BondSuggestionDto {
  suggestedCkb: number;
  /** Advice for the host, e.g. "Capped at your cost per head". */
  note?: string;
  costBasis?: string;
  usdLabel?: string;
}

function normalizeBondSuggestion(raw: unknown): BondSuggestionDto {
  const r = unwrapObject<Record<string, unknown>>(raw, "suggestion") ?? {};
  const n = typeof r.suggestedCkb === "number" ? r.suggestedCkb : typeof r.bondCkb === "number" ? r.bondCkb : NaN;
  if (!Number.isFinite(n)) throw new ApiClientError(200, "bad_response", "The suggestion could not be read.");
  return {
    suggestedCkb: n,
    note: typeof r.note === "string" ? r.note : undefined,
    costBasis: typeof r.costBasis === "string" ? r.costBasis : undefined,
    usdLabel: typeof r.usdLabel === "string" ? r.usdLabel : undefined,
  };
}

/** POST /api/host/luma-prefill response (any field may be missing; `note` is always set). */
export interface LumaPrefillDto {
  title?: string;
  description?: string;
  startsAt?: number;
  endsAt?: number;
  timezone?: string;
  place?: string;
  kind?: "in_person" | "online";
  callLink?: string;
  note?: string;
}

/** Contract gap: GET /api/host/events list item. Counts are optional extras. */
export type HostEventListItem = HostEventDto & { counts?: Partial<DashboardDto["counts"]> };

/** Contract gap (shape from the door service, not yet in shared/api.ts): GET /api/door/:token. */
export interface DoorInfoDto {
  event: {
    id: string;
    slug: string;
    title: string;
    startsAt: number;
    endsAt: number;
    timezone: string;
    kind: "in_person" | "online";
    place: string;
    status: string;
  };
  counts: { held: number; checkedIn: number; admittedLate?: number };
  /** Arrivals after this are admitted but keep their hold; null when the host set no time. */
  doorsCloseAt?: number | null;
  doorLabel: string;
}

/** Contract gap: the scan result may also carry the payment hash of the hold that was released. */
export type ScanResult = ScanResultDto & { paymentHash?: string | null };

/** Contract gap: GET /api/dev/mailbox item. */
export interface DevEmailDto {
  id: string;
  to: string;
  subject: string;
  text: string;
  kind?: string;
  state?: string;
  createdAt: number;
  /** Ticket secrets and sign-in tokens were removed (a display-only mailbox on a public server). */
  redacted?: boolean;
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

/** Accepts camelCase or the outbox table's snake_case column names. */
function normalizeEmail(r: Record<string, unknown>): DevEmailDto {
  const created = r.createdAt ?? r.created_at;
  return {
    id: str(r.id),
    to: str(r.to ?? r.toEmail ?? r.to_email),
    subject: str(r.subject),
    text: str(r.text ?? r.textBody ?? r.text_body),
    kind: str(r.kind) || undefined,
    state: str(r.state) || undefined,
    createdAt: typeof created === "number" ? created : 0,
    redacted: r.redacted === true,
  };
}

/** Contract gap: GET /api/events/judge-demo may carry the judge event's self check-in door link. */
export type JudgeEventDto = PublicEventDto & { selfCheckinUrl?: string | null };

/** Contract gap: optional extras on a door link (the raw link is only returned at creation). */
export type DoorLink = DoorLinkDto & { lastSeenAt?: number | null };

// ---------- host session ----------

export const hostApi = {
  me: async (signal?: AbortSignal) => {
    // Ask first, so a signed-out visit never produces a 401 (which Chrome logs as an error).
    const s = await request<{ signedIn: boolean }>("/api/host/session", { signal });
    if (!s.signedIn) throw new ApiClientError(401, "signed_out", "Please sign in.");
    return request<HostDto>("/api/host/me", { signal });
  },
  login: (email: string) => request<LoginResponse>("/api/host/login", { method: "POST", body: { email } }),
  logout: (csrf: string) => request<unknown>("/api/host/logout", { method: "POST", body: {}, csrf }),
  /** The name shown on event pages. */
  updateName: (name: string, csrf: string) => request<HostDto>("/api/host/me", { method: "PATCH", body: { name }, csrf }),

  // H2 node
  connectNode: async (body: ConnectNodeRequest, csrf: string) =>
    unwrapObject<NodeTestResult & { hubChannelReady?: boolean }>(await request<unknown>("/api/host/node", { method: "POST", body, csrf }), "result"),
  useDemoNode: (csrf: string) => request<unknown>("/api/host/demo-node", { method: "POST", body: {}, csrf }),
  /** Labelled demo host accounts for judges (no email); `enabled` is false unless the server allows them. */
  demoLoginStatus: (signal?: AbortSignal) => request<{ enabled: boolean }>("/api/host/demo-login", { signal }),
  demoLogin: () => request<{ ok: boolean; demo: true; csrfToken: string }>("/api/host/demo-login", { method: "POST" }),
  useFallback: (csrf: string) => request<unknown>("/api/host/fallback", { method: "POST", body: {}, csrf }),

  // H3 events
  listEvents: async (signal?: AbortSignal) => unwrapList<HostEventListItem>(await request<unknown>("/api/host/events", { signal }), "events"),
  getEvent: async (id: string, signal?: AbortSignal) => unwrapObject<HostEventDto>(await request<unknown>(`/api/host/events/${enc(id)}`, { signal }), "event"),
  createEvent: async (input: EventInput, csrf: string) => unwrapObject<HostEventDto>(await request<unknown>("/api/host/events", { method: "POST", body: input, csrf }), "event"),
  updateEvent: async (id: string, input: Partial<EventInput>, csrf: string) =>
    unwrapObject<HostEventDto>(await request<unknown>(`/api/host/events/${enc(id)}`, { method: "PATCH", body: input, csrf }), "event"),
  publishEvent: (id: string, csrf: string) => request<unknown>(`/api/host/events/${enc(id)}/publish`, { method: "POST", body: {}, csrf }),
  cancelEvent: (id: string, csrf: string) => request<unknown>(`/api/host/events/${enc(id)}/cancel`, { method: "POST", body: {}, csrf }),
  moveEvent: (id: string, body: { startsAt: number; endsAt: number }, csrf: string) => request<unknown>(`/api/host/events/${enc(id)}/move`, { method: "POST", body, csrf }),
  confirmHeld: (id: string, csrf: string) => request<unknown>(`/api/host/events/${enc(id)}/confirm-held`, { method: "POST", body: {}, csrf }),
  waiveHold: (rsvpId: string, csrf: string) => request<unknown>(`/api/host/rsvps/${enc(rsvpId)}/waive`, { method: "POST", body: {}, csrf }),
  approveRequest: (rsvpId: string, csrf: string) => request<unknown>(`/api/host/rsvps/${enc(rsvpId)}/approve`, { method: "POST", body: {}, csrf }),
  declineRequest: (rsvpId: string, csrf: string) => request<unknown>(`/api/host/rsvps/${enc(rsvpId)}/decline`, { method: "POST", body: {}, csrf }),
  repeatEvent: (id: string, body: RepeatEventRequest, csrf: string) => request<RepeatEventResponse>(`/api/host/events/${enc(id)}/repeat`, { method: "POST", body, csrf }),
  publishSeries: (id: string, csrf: string) =>
    request<{ published: number; notPublished: RepeatEventResponse["notPublished"] }>(`/api/host/events/${enc(id)}/series-publish`, { method: "POST", body: {}, csrf }),
  bondSuggestion: async (costPerHeadCkb: number, signal?: AbortSignal) =>
    normalizeBondSuggestion(await request<unknown>(`/api/host/bond-suggestion?costPerHeadCkb=${enc(String(costPerHeadCkb))}`, { signal })),
  lumaPrefill: async (url: string, csrf: string) => unwrapObject<LumaPrefillDto>(await request<unknown>("/api/host/luma-prefill", { method: "POST", body: { url }, csrf }), "prefill"),

  // H5 dashboard
  dashboard: (id: string, signal?: AbortSignal) => request<DashboardDto>(`/api/host/events/${enc(id)}/dashboard`, { signal }),
  summary: (signal?: AbortSignal) => request<{ dashboards: DashboardDto[]; skipped: number }>("/api/host/summary", { signal }),
  streamUrl: (id: string) => `/api/host/events/${enc(id)}/stream`,
  csvUrl: (id: string) => `/api/host/events/${enc(id)}/export.csv`,
  lumaMatch: (id: string, csv: string, csrf: string) =>
    request<LumaMatchDto>(`/api/host/events/${enc(id)}/luma-match`, { method: "POST", body: { csv }, csrf }),
  onlineCode: (id: string, signal?: AbortSignal) => requestWithMeta<OnlineCodeDto>(`/api/host/events/${enc(id)}/online-code`, { signal }),

  // H4 door links
  listDoorLinks: async (id: string, signal?: AbortSignal) => unwrapList<DoorLink>(await request<unknown>(`/api/host/events/${enc(id)}/door-links`, { signal }), "links"),
  createDoorLink: async (id: string, label: string, csrf: string) =>
    unwrapObject<DoorLink>(await request<unknown>(`/api/host/events/${enc(id)}/door-links`, { method: "POST", body: { label }, csrf }), "link"),
  revokeDoorLink: (id: string, linkId: string, csrf: string) => request<unknown>(`/api/host/events/${enc(id)}/door-links/${enc(linkId)}`, { method: "DELETE", csrf }),
};

// ---------- door (authenticated by the door link in the URL) ----------

export const doorApi = {
  info: (token: string, signal?: AbortSignal) => request<DoorInfoDto>(`/api/door/${enc(token)}`, { signal }),
  scan: (token: string, qr: string) => request<ScanResult>(`/api/door/${enc(token)}/scan`, { method: "POST", body: { qr } }),
  search: async (token: string, q: string, signal?: AbortSignal) => unwrapList<DoorGuestDto>(await request<unknown>(`/api/door/${enc(token)}/search?q=${enc(q)}`, { signal }), "guests"),
  checkinByName: (token: string, rsvpId: string) => request<ScanResult>(`/api/door/${enc(token)}/checkin-by-name`, { method: "POST", body: { rsvpId } }),
};

// ---------- public and ops ----------

export const publicApi = {
  judgeEvent: (signal?: AbortSignal) => request<JudgeEventDto>("/api/events/judge-demo", { signal }),
  log: (slug: string, signal?: AbortSignal) => request<AttendanceLogDto>(`/api/log/${enc(slug)}`, { signal }),
  logJsonUrl: (slug: string) => `/api/log/${enc(slug)}`,
  event: (slug: string, signal?: AbortSignal) => request<PublicEventDto>(`/api/events/${enc(slug)}`, { signal }),
  /** The venue self check-in code; public only for the standing judge event (404 otherwise). */
  venueCode: (slug: string, signal?: AbortSignal) => request<VenueCodeDto>(`/api/events/${enc(slug)}/venue-code`, { signal }),
  eventIcsUrl: (slug: string) => `/api/events/${enc(slug)}/ics`,
  guestEventUrl: (slug: string) => `/e/${enc(slug)}`,
  devMailbox: async (signal?: AbortSignal) => unwrapList<Record<string, unknown>>(await request<unknown>("/api/dev/mailbox", { signal }), "emails").map(normalizeEmail),
};

export const adminApi = {
  login: (secret: string) => request<unknown>("/api/admin/login", { method: "POST", body: { secret } }),
  overview: async (signal?: AbortSignal) => {
    const s = await request<{ signedIn: boolean }>("/api/admin/session", { signal });
    if (!s.signedIn) throw new ApiClientError(401, "signed_out", "Please sign in.");
    return request<AdminOverviewDto>("/api/admin/overview", { signal });
  },
};

/** POST /api/host/events/:id/luma-match: a Luma guest export matched against bonded RSVPs. */
export interface LumaMatchDto {
  lumaGuests: number;
  matched: number;
  lumaWithoutBond: number;
  bondedNotOnLuma: { name: string; email: string; status: TicketStatus; ticketId: string }[];
  rows: { name: string; email: string; vowd: TicketStatus | null; ticketId: string | null }[];
}
