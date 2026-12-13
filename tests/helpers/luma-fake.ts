// A fake of Luma's public API, built from the documented shapes (https://docs.luma.com/reference,
// https://public-api.luma.com/openapi.json, https://help.luma.com/p/webhooks): x-luma-api-key
// auth, calendar-scoped keys, cursor pagination (entries / has_more / next_cursor) with a server-side page cap, per-calendar
// rate limits (429 with Retry-After and a one-minute block, X-RateLimit-* headers), flat event
// and guest entries, webhook create/delete returning a whsec_ secret, and signed webhook
// deliveries (Webhook-Signature t=<s>,v1=<hex HMAC-SHA256 of "<t>.<body>">).
// Undocumented details are guesses and marked as such: the 401/403 bodies and the status for a
// calendar without Luma Plus.
//
// Use `fake.fetch` in vitest (no ports), or `fake.listen(port)` for a real dev server.
import { createHmac, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";

export interface FakeCalendar {
  id: string;
  name: string;
  plus: boolean;
}

export interface FakeKey {
  key: string;
  id: string;
  calendarId: string | null;
  orgId?: string;
  revoked: boolean;
}

export interface FakeEvent {
  id: string;
  calendarId: string;
  name: string;
  startAt: string;
  endAt: string;
  timezone: string;
  slug: string;
  /** Other paths Luma resolves to this event (a custom URL the host shared). */
  aliases: string[];
}

export interface FakeGuest {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  status: "approved" | "pending_approval" | "waitlist" | "invited" | "declined" | "session";
  checkedInAt: string | null;
  registeredAt: string;
}

export interface FakeWebhook {
  id: string;
  calendarId: string;
  url: string;
  eventTypes: string[];
  secret: string;
  status: "active" | "paused";
}

interface Injected {
  path: string;
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  times: number;
}

export interface FakeLumaOptions {
  /** Luma enforces a maximum page size it does not document; the fake caps at this. */
  maxPageSize?: number;
  rateLimitPerMinute?: number;
  now?: () => number;
}

const iso = (ms: number) => new Date(ms).toISOString();

export class FakeLuma {
  readonly calendars = new Map<string, FakeCalendar>();
  readonly keys = new Map<string, FakeKey>();
  readonly events = new Map<string, FakeEvent>();
  readonly guests = new Map<string, FakeGuest[]>();
  readonly webhooks = new Map<string, FakeWebhook>();
  /** Every request the fake answered: method, path and the key id that sent it. */
  readonly log: { method: string; path: string; query: Record<string, string>; keyId: string | null; status: number }[] = [];
  private readonly injected: Injected[] = [];
  private readonly windows = new Map<string, { start: number; count: number; blockedUntil: number }>();
  private hooks: { afterRequest?: (n: number) => void } = {};
  readonly maxPageSize: number;
  readonly rateLimit: number;
  now: () => number;

  constructor(opts: FakeLumaOptions = {}) {
    this.maxPageSize = opts.maxPageSize ?? 50;
    this.rateLimit = opts.rateLimitPerMinute ?? 200;
    this.now = opts.now ?? Date.now;
  }

  // ---------- setup ----------

  addCalendar(name: string, plus = true): FakeCalendar {
    const cal = { id: `cal-${randomBytes(6).toString("hex")}`, name, plus };
    this.calendars.set(cal.id, cal);
    return cal;
  }

  addKey(calendarId: string | null, opts: { orgId?: string } = {}): string {
    const key = `luma_sk_${randomBytes(18).toString("base64url")}`;
    this.keys.set(key, { key, id: `apik-${randomBytes(6).toString("hex")}`, calendarId, orgId: opts.orgId, revoked: false });
    return key;
  }

  revokeKey(key: string): void {
    const k = this.keys.get(key);
    if (k) k.revoked = true;
  }

  addEvent(calendarId: string, name: string, startMs: number, endMs: number, timezone = "Europe/London"): FakeEvent {
    const id = `evt-${randomBytes(6).toString("hex")}`;
    const ev = { id, calendarId, name, startAt: iso(startMs), endAt: iso(endMs), timezone, slug: randomBytes(4).toString("hex"), aliases: [] as string[] };
    this.events.set(id, ev);
    this.guests.set(id, []);
    return ev;
  }

  addGuest(eventId: string, g: { email: string; name?: string; status?: FakeGuest["status"]; checkedInAt?: number | null }): FakeGuest {
    const [first = "", ...rest] = (g.name ?? "").split(" ");
    const guest: FakeGuest = {
      id: `gst-${randomBytes(6).toString("hex")}`,
      email: g.email,
      firstName: first,
      lastName: rest.join(" "),
      status: g.status ?? "approved",
      checkedInAt: g.checkedInAt ? iso(g.checkedInAt) : null,
      registeredAt: iso(this.now()),
    };
    this.guests.get(eventId)!.push(guest);
    return guest;
  }

  /** The next `times` requests whose path starts with `path` get this response instead. */
  inject(path: string, status: number, opts: { headers?: Record<string, string>; body?: unknown; times?: number } = {}): void {
    this.injected.push({ path, status, headers: opts.headers, body: opts.body, times: opts.times ?? 1 });
  }

  /** Runs after each answered request with the running count (for "revoke mid-sync" tests). */
  afterRequest(fn: (n: number) => void): void {
    this.hooks.afterRequest = fn;
  }

  requests(path?: string): number {
    return this.log.filter((l) => !path || l.path === path).length;
  }

  // ---------- HTTP ----------

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    return this.handle(req);
  }) as typeof fetch;

  async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const query = Object.fromEntries(url.searchParams.entries());
    const keyHeader = req.headers.get("x-luma-api-key") ?? "";
    const key = this.keys.get(keyHeader);
    const record = (res: Response) => {
      this.log.push({ method: req.method, path: url.pathname, query, keyId: key?.id ?? null, status: res.status });
      this.hooks.afterRequest?.(this.log.length);
      return res;
    };

    const inj = this.injected.find((i) => url.pathname.startsWith(i.path));
    if (inj) {
      inj.times--;
      if (inj.times <= 0) this.injected.splice(this.injected.indexOf(inj), 1);
      return record(json(inj.body ?? { message: `injected ${inj.status}` }, inj.status, inj.headers));
    }

    // Guess: Luma's 401 body is not documented.
    if (!key || key.revoked) return record(json({ message: "Invalid API key." }, 401));
    const cal = key.calendarId ? this.calendars.get(key.calendarId) ?? null : null;
    // Guess: the status for a calendar without Luma Plus is not documented.
    if (cal && !cal.plus) return record(json({ message: "This feature requires Luma Plus." }, 403));

    const bucket = key.calendarId ?? key.orgId ?? key.id;
    const limited = this.rate(bucket);
    if (limited) return record(limited);
    const rateHeaders = this.rateHeaders(bucket);

    let body: unknown;
    try {
      body = await this.route(req, url, key, cal);
    } catch (err) {
      if (err instanceof FakeHttpError) return record(json({ message: err.message }, err.status, rateHeaders));
      throw err;
    }
    return record(json(body, 200, rateHeaders));
  }

  private rate(bucket: string): Response | null {
    const now = this.now();
    let w = this.windows.get(bucket);
    if (!w || now - w.start >= 60_000) {
      w = { start: now, count: 0, blockedUntil: w?.blockedUntil ?? 0 };
      this.windows.set(bucket, w);
    }
    if (w.blockedUntil > now) {
      const s = Math.ceil((w.blockedUntil - now) / 1000);
      return json({ message: "Too many requests." }, 429, { "retry-after": String(s), "x-ratelimit-limit": String(this.rateLimit), "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.ceil(w.blockedUntil / 1000)) });
    }
    w.count++;
    if (w.count > this.rateLimit) {
      // "you'll receive a 429 Too Many Requests response and be blocked for 1 minute"
      w.blockedUntil = now + 60_000;
      return json({ message: "Too many requests." }, 429, { "retry-after": "60", "x-ratelimit-limit": String(this.rateLimit), "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.ceil(w.blockedUntil / 1000)) });
    }
    return null;
  }

  private rateHeaders(bucket: string): Record<string, string> {
    const w = this.windows.get(bucket)!;
    return {
      "x-ratelimit-limit": String(this.rateLimit),
      "x-ratelimit-remaining": String(Math.max(0, this.rateLimit - w.count)),
      "x-ratelimit-reset": String(Math.ceil((w.start + 60_000) / 1000)),
    };
  }

  private async route(req: Request, url: URL, key: FakeKey, cal: FakeCalendar | null): Promise<unknown> {
    const q = url.searchParams;
    const p = `${req.method} ${url.pathname}`;
    switch (p) {
      case "GET /v1/api-keys/get-self":
        return {
          id: key.id,
          name: "Vowd",
          masked_key: `luma_sk_...${key.key.slice(-4)}`,
          scope: cal ? { type: "calendar", calendar: { id: cal.id, name: cal.name, is_personal: false } } : { type: "organization", organization: { id: key.orgId ?? "org-1", name: "Org" } },
          calendar: cal ? { id: cal.id, name: cal.name, is_personal: false } : null,
          acting_user: null,
          created_at: iso(this.now() - 86_400_000),
          last_used_at: null,
        };
      case "GET /v1/calendars/events/list": {
        const calId = cal?.id ?? q.get("x-luma-calendar-id");
        const after = q.get("after") ? Date.parse(q.get("after")!) : -Infinity;
        const list = [...this.events.values()]
          .filter((e) => e.calendarId === calId && Date.parse(e.startAt) >= after)
          .sort((a, b) => Date.parse(a.startAt) - Date.parse(b.startAt))
          .map((e) => ({ ...this.eventJson(e, "manage"), tags: [], submitted_by: null }));
        return this.page(list, q);
      }
      case "GET /v1/events/get": {
        const ev = this.events.get(q.get("event_id") ?? "");
        if (!ev) throw new FakeHttpError(404, "Event not found.");
        return this.eventJson(ev, ev.calendarId === cal?.id ? "manage" : "view");
      }
      case "GET /v1/entities/lookup": {
        const slug = (q.get("slug") ?? "").replace(/^https?:\/\/(lu\.ma|luma\.com)\//, "").replace(/[?#].*$/, "");
        const ev = [...this.events.values()].find((e) => e.slug === slug || e.aliases.includes(slug) || `event/${e.id}` === slug || e.id === slug);
        return { entity: ev ? { type: "event", event: { id: ev.id, name: ev.name, slug: ev.slug, cover_url: "", start_at: ev.startAt, end_at: ev.endAt } } : null };
      }
      case "GET /v1/events/guests/list": {
        const ev = this.events.get(q.get("event_id") ?? "");
        if (!ev || ev.calendarId !== cal?.id) throw new FakeHttpError(404, "Event not found.");
        const status = q.get("approval_status");
        const list = this.guests
          .get(ev.id)!
          .filter((g) => !status || g.status === status)
          .map((g) => this.guestJson(g));
        return this.page(list, q);
      }
      case "POST /v2/webhooks/create": {
        const body = (await req.json()) as { url?: string; event_types?: string[] };
        if (!body.url || !/^https:\/\//.test(body.url) || !Array.isArray(body.event_types)) throw new FakeHttpError(400, "Invalid webhook.");
        const hook: FakeWebhook = { id: `wh-${randomBytes(6).toString("hex")}`, calendarId: cal!.id, url: body.url, eventTypes: body.event_types, secret: `whsec_${randomBytes(24).toString("base64url")}`, status: "active" };
        this.webhooks.set(hook.id, hook);
        return { id: hook.id, url: hook.url, event_types: hook.eventTypes, status: hook.status, secret: hook.secret, created_at: iso(this.now()) };
      }
      case "POST /v1/webhooks/delete": {
        const body = (await req.json()) as { id?: string };
        const hook = this.webhooks.get(body.id ?? "");
        if (!hook || hook.calendarId !== cal?.id) throw new FakeHttpError(404, "Webhook not found.");
        this.webhooks.delete(hook.id);
        return {};
      }
      default:
        throw new FakeHttpError(404, "Not found.");
    }
  }

  private page<T>(list: T[], q: URLSearchParams): { entries: T[]; has_more: boolean; next_cursor?: string } {
    const offset = q.get("pagination_cursor") ? Number(Buffer.from(q.get("pagination_cursor")!, "base64url").toString()) : 0;
    if (!Number.isInteger(offset) || offset < 0) throw new FakeHttpError(400, "Invalid cursor.");
    const limit = Math.min(Number(q.get("pagination_limit") ?? this.maxPageSize) || this.maxPageSize, this.maxPageSize);
    const entries = list.slice(offset, offset + limit);
    const more = offset + limit < list.length;
    return { entries, has_more: more, ...(more ? { next_cursor: Buffer.from(String(offset + limit)).toString("base64url") } : {}) };
  }

  eventJson(e: FakeEvent, access: "manage" | "view"): Record<string, unknown> {
    const base = {
      platform: "luma",
      id: e.id,
      user_id: null,
      calendar_id: e.calendarId,
      start_at: e.startAt,
      duration_interval: "PT2H",
      end_at: e.endAt,
      created_at: iso(this.now() - 86_400_000),
      timezone: e.timezone,
      name: e.name,
      cover_url: "https://images.lumacdn.example/cover.png",
      url: e.slug,
      visibility: "public",
      location_type: "offline",
      location_visibility: "public",
      waitlist_status: "enabled",
      registration_open: true,
      require_approval: false,
      spots_remaining: null,
      display_price: null,
      geo_address_json: null,
      coordinate: null,
      access,
    };
    if (access === "view") return base;
    const guests = this.guests.get(e.id) ?? [];
    return {
      ...base,
      created_by_api_key_id: null,
      meeting_url: null,
      max_capacity: null,
      can_register_for_multiple_tickets: false,
      hosts: [],
      guest_counts: {
        approved: { count: guests.filter((g) => g.status === "approved").length },
        checked_in: { count: guests.filter((g) => g.checkedInAt).length },
      },
    };
  }

  guestJson(g: FakeGuest): Record<string, unknown> {
    return {
      id: g.id,
      user_id: `usr-${g.id.slice(4)}`,
      user_email: g.email,
      user_name: [g.firstName, g.lastName].filter(Boolean).join(" ") || null,
      user_first_name: g.firstName || null,
      user_last_name: g.lastName || null,
      approval_status: g.status,
      check_in_qr_code: `https://luma.com/check-in/evt?pk=g-${g.id.slice(4)}`,
      eth_address: null,
      invited_at: null,
      joined_at: g.registeredAt,
      phone_number: "+15555550100",
      registered_at: g.registeredAt,
      registration_answers: [{ label: "Dietary needs", answer: "none" }],
      solana_address: null,
      utm_source: null,
      attribution_params: null,
      event_tickets: [{ id: `evtticket-${g.id.slice(4)}`, amount: 0, amount_discount: 0, amount_tax: 0, currency: null, checked_in_at: g.checkedInAt, event_ticket_type_id: "evttt-1", is_captured: true, name: "Standard" }],
    };
  }

  // ---------- webhooks ----------

  /** A signed delivery to a webhook, shaped like Luma's (headers per help.luma.com/p/webhooks). */
  webhookRequest(hook: FakeWebhook, type: string, data: unknown, opts: { secret?: string; timestampS?: number; deliveryId?: string; tamper?: boolean } = {}): Request {
    const body = JSON.stringify({ type, actor: { type: "user" }, data });
    const t = opts.timestampS ?? Math.floor(this.now() / 1000);
    const sig = createHmac("sha256", opts.secret ?? hook.secret).update(`${t}.${body}`).digest("hex");
    return new Request(hook.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "webhook-signature": `t=${t},v1=${sig}`,
        "webhook-id": opts.deliveryId ?? `msg_${randomBytes(8).toString("hex")}`,
        "webhook-timestamp": String(t),
      },
      body: opts.tamper ? body.replace("}", ',"x":1}') : body,
    });
  }

  guestPayload(eventId: string, g: FakeGuest): Record<string, unknown> {
    return { ...this.guestJson(g), event: this.eventJson(this.events.get(eventId)!, "manage") };
  }

  // ---------- real listener (UI checks) ----------

  listen(port: number, host = "127.0.0.1"): Promise<Server> {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = chunks.length ? Buffer.concat(chunks) : undefined;
        const request = new Request(`http://${host}:${port}${req.url ?? "/"}`, {
          method: req.method,
          headers: Object.entries(req.headers).flatMap(([k, v]) => (v === undefined ? [] : [[k, Array.isArray(v) ? v.join(", ") : v] as [string, string]])),
          body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
        });
        void this.handle(request).then(async (r) => {
          res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
          res.end(Buffer.from(await r.arrayBuffer()));
        });
      });
    });
    return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
  }
}

class FakeHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}
