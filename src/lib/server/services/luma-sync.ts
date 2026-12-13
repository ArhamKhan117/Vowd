// Live Luma guest sync for hosts who run Vowd as the bonded lane next to a Luma page.
//
// A host connects one Luma calendar with its API key (Luma Plus is needed for the API), links a
// Vowd event to a Luma event on that calendar, and Vowd keeps a snapshot of the Luma registrants
// (email, name, status, Luma check-in time; nothing else). The match against Vowd tickets is
// computed when the dashboard asks, so it is always current on the Vowd side.
//
// Rules:
// - The key is sealed at rest (associated data luma-key:<host>), never returned or logged.
// - A sync reads every page first and swaps the snapshot in one transaction, so a crash or a
//   failed page leaves the previous snapshot whole. A lease keeps the web app and the worker
//   (separate processes) from syncing one event twice at once; a crashed sync's lease expires.
// - A 429 blocks every call on that key until Luma's Retry-After; low X-RateLimit-Remaining
//   pauses early. A refused key (401/403) stops all syncs for the host until they reconnect.
// - Luma's API has no check-in call (the OpenAPI spec at https://public-api.luma.com/openapi.json
//   only reads event_tickets[].checked_in_at), so Vowd check-ins are not mirrored to Luma;
//   Luma's own check-ins are shown read-only.
import type {
  LumaConnectionDto,
  LumaEventsDto,
  LumaGuestStatus,
  LumaLiveMatchDto,
  LumaLiveRow,
  LumaPanelDto,
  TicketStatus,
} from "@/lib/shared/api";
import { MINUTE_MS, HOUR_MS } from "@/lib/shared/units";
import { audit } from "../audit";
import type { Ctx } from "../context";
import { randomId } from "../crypto";
import { tx } from "../db";
import type { EventRow, HoldRow, HostRow, RsvpRow } from "../db/rows";
import { HttpError } from "../http";
import { LumaApiError, lumaClient, lumaSlug, type LumaClient, type LumaEventSummary } from "./luma-api";
import { ticketStatus } from "./tickets";

/** How often the worker refreshes an upcoming or live event. */
export const LUMA_SYNC_EVERY_MS = 5 * MINUTE_MS;
/** A sync in flight holds its event this long; a crashed one is retried after. */
// Long enough for the slowest complete sync (100 guest pages at the 10-second request timeout),
// so a slow Luma never makes a sync outlive its own lease and get discarded as stale.
export const LUMA_LEASE_MS = 20 * MINUTE_MS;
/** Events keep syncing this long after they end, for late Luma check-ins. */
export const LUMA_AUTO_SYNC_AFTER_END_MS = 6 * HOUR_MS;
/** Pause before Luma's per-minute budget (200 per calendar) runs out; other tools share it. */
export const LUMA_RATE_RESERVE = 20;
export const LUMA_FAILURE_BASE_MS = MINUTE_MS;
export const LUMA_FAILURE_MAX_MS = 30 * MINUTE_MS;
export const LUMA_WEBHOOK_EVENT_TYPES = ["guest.registered", "guest.updated", "event.updated", "event.canceled"];
/** Rows per list in the dashboard payload; the counts always cover everyone. */
export const LUMA_PANEL_ROWS = 200;
// Guests who locked a bond and kept their seat (including those admitted after the doors closed).
// A waived seat is confirmed by the guest's attendance record instead of a bond; it counts as committed.
const BONDED: ReadonlySet<TicketStatus> = new Set(["securing", "held", "waived", "checked_in", "admitted_late", "kept"]);

export const LUMA_PLAN_NOTE = "The Luma API is part of Luma Plus, on the calendar the key belongs to.";

export interface LumaConnectionRow {
  host_id: string;
  api_key_enc: string;
  key_id: string;
  masked_key: string;
  calendar_id: string;
  calendar_name: string;
  status: "active" | "refused";
  last_error: string | null;
  blocked_until: number;
  hook_id: string | null;
  webhook_id: string | null;
  webhook_secret_enc: string | null;
  webhook_note: string | null;
  last_webhook_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface LumaLinkRow {
  event_id: string;
  host_id: string;
  luma_event_id: string;
  luma_event_name: string;
  luma_event_url: string;
  luma_starts_at: number | null;
  sync_state: "pending" | "ok" | "error";
  last_synced_at: number | null;
  last_attempt_at: number | null;
  last_error: string | null;
  failures: number;
  next_sync_at: number;
  lease_until: number;
  guest_count: number;
  created_at: number;
  updated_at: number;
}

interface LumaGuestRow {
  email: string;
  name: string;
  approval_status: LumaGuestStatus;
  checked_in_at: number | null;
}

export interface LumaOpts {
  /** Replaces fetch for calls to Luma (tests point it at the fake Luma server). */
  fetchImpl?: typeof fetch;
}

type SyncCtx = Pick<Ctx, "db" | "clock" | "box" | "config">;

const keyAad = (hostId: string) => `luma-key:${hostId}`;
export const hookAad = (hookId: string) => `luma-hook:${hookId}`;

// ---------- connection ----------

export function getLumaConnection(ctx: Pick<Ctx, "db">, hostId: string): LumaConnectionRow | null {
  return (ctx.db.prepare("SELECT * FROM luma_connections WHERE host_id = ?").get(hostId) as LumaConnectionRow | undefined) ?? null;
}

export function connectionDto(row: LumaConnectionRow): LumaConnectionDto {
  return {
    calendarName: row.calendar_name,
    maskedKey: row.masked_key,
    status: row.status,
    lastError: row.last_error,
    webhook: row.webhook_id ? "active" : "off",
    webhookNote: row.webhook_note,
    connectedAt: row.created_at,
  };
}

function clientFor(ctx: SyncCtx, conn: LumaConnectionRow, opts: LumaOpts): LumaClient {
  const key = ctx.box.open(conn.api_key_enc, keyAad(conn.host_id));
  return lumaClient(ctx.config, key, { fetchImpl: opts.fetchImpl, now: () => ctx.clock.now() });
}

/** Webhooks need an address Luma can reach: a public https VOWD_PUBLIC_URL. */
export function webhookBaseUrl(publicUrl: string): string | null {
  try {
    const u = new URL(publicUrl);
    const h = u.hostname.toLowerCase();
    if (u.protocol !== "https:") return null;
    if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".test") || /^[\d.]+$/.test(h) || h.includes(":")) return null;
    return u.origin;
  } catch {
    return null;
  }
}

export function webhookUrl(base: string, hookId: string): string {
  return `${base}/api/luma/webhook/${hookId}`;
}

const KEY_RE = /^[\x21-\x7e]{8,512}$/;

/**
 * Validates the key with GET /v1/api-keys/get-self, seals it, and registers a webhook when Luma
 * can reach Vowd. Replaces an earlier connection (its webhook is removed first, best effort).
 */
export async function connectLuma(ctx: SyncCtx, host: HostRow, rawKey: string, opts: LumaOpts = {}): Promise<LumaConnectionDto> {
  const apiKey = rawKey.trim();
  if (!KEY_RE.test(apiKey)) throw new HttpError(400, "bad_luma_key", "That does not look like a Luma API key. Copy it again from Luma.");
  const client = lumaClient(ctx.config, apiKey, { fetchImpl: opts.fetchImpl, now: () => ctx.clock.now() });
  let self: Awaited<ReturnType<LumaClient["getSelf"]>>;
  try {
    self = await client.getSelf();
  } catch (err) {
    throw connectError(err);
  }
  if (self.scope === "organization" || !self.calendar) {
    throw new HttpError(400, "luma_org_key", "That is an organization key. Create a key on the calendar that hosts this event (Calendar, Settings, Developer) and use that.");
  }

  const previous = getLumaConnection(ctx, host.id);
  if (previous) await removeWebhook(ctx, previous, opts);

  const now = ctx.clock.now();
  const hookId = randomId(18);
  let webhookId: string | null = null;
  let webhookSecretEnc: string | null = null;
  let webhookNote: string | null = null;
  const base = webhookBaseUrl(ctx.config.VOWD_PUBLIC_URL);
  if (!base) {
    webhookNote = "Vowd is not on a public https address here, so it checks Luma every 5 minutes instead of receiving webhooks.";
  } else {
    try {
      const hook = await client.createWebhook(webhookUrl(base, hookId), LUMA_WEBHOOK_EVENT_TYPES);
      webhookId = hook.id;
      webhookSecretEnc = ctx.box.seal(hook.secret, hookAad(hookId));
    } catch (err) {
      webhookNote = `Luma did not accept a webhook (${err instanceof LumaApiError ? err.message : "unknown error"}), so Vowd checks every 5 minutes.`;
    }
  }

  tx(ctx.db, () => {
    ctx.db.prepare("DELETE FROM luma_connections WHERE host_id = ?").run(host.id);
    ctx.db
      .prepare(
        `INSERT INTO luma_connections (host_id, api_key_enc, key_id, masked_key, calendar_id, calendar_name, status, last_error,
           blocked_until, hook_id, webhook_id, webhook_secret_enc, webhook_note, last_webhook_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, 0, ?, ?, ?, ?, NULL, ?, ?)`,
      )
      .run(host.id, ctx.box.seal(apiKey, keyAad(host.id)), self.id, self.maskedKey || maskKey(apiKey), self.calendar!.id, self.calendar!.name || "Luma calendar", hookId, webhookId, webhookSecretEnc, webhookNote, now, now);
    // A new key (perhaps for another calendar) gets every linked event checked again at once.
    ctx.db.prepare("UPDATE luma_event_links SET next_sync_at = 0, failures = 0, updated_at = ? WHERE host_id = ?").run(now, host.id);
  });
  audit(ctx, `host:${host.id}`, "luma_connection", host.id, "connected", { calendar: self.calendar.id, keyId: self.id, webhook: !!webhookId });
  return connectionDto(getLumaConnection(ctx, host.id)!);
}

function maskKey(key: string): string {
  return key.length > 12 ? `${key.slice(0, 8)}...${key.slice(-4)}` : "...";
}

function connectError(err: unknown): HttpError {
  if (err instanceof LumaApiError) {
    if (err.kind === "auth") return new HttpError(400, "luma_key_refused", `Luma refused that key. Check it was copied in full and is not rotated. ${LUMA_PLAN_NOTE}`);
    if (err.kind === "rate_limited") return new HttpError(429, "luma_rate_limited", "Luma is rate limiting this calendar. Try again in a minute.");
    if (err.kind === "unavailable") return new HttpError(502, "luma_unavailable", "Luma did not answer. Try again in a moment.");
    return new HttpError(502, "luma_error", `Luma answered unexpectedly: ${err.message}`);
  }
  return new HttpError(502, "luma_error", "Could not reach Luma.");
}

async function removeWebhook(ctx: SyncCtx, conn: LumaConnectionRow, opts: LumaOpts): Promise<void> {
  if (!conn.webhook_id) return;
  try {
    await clientFor(ctx, conn, opts).deleteWebhook(conn.webhook_id);
  } catch {
    // Best effort: an orphaned webhook gets 410 from us, which makes Luma pause it.
  }
}

/** Removes the key, the webhook and every Luma guest snapshot of this host's events. */
export async function disconnectLuma(ctx: SyncCtx, host: HostRow, opts: LumaOpts = {}): Promise<void> {
  const conn = getLumaConnection(ctx, host.id);
  if (!conn) return;
  await removeWebhook(ctx, conn, opts);
  tx(ctx.db, () => {
    ctx.db.prepare("DELETE FROM luma_guests WHERE event_id IN (SELECT event_id FROM luma_event_links WHERE host_id = ?)").run(host.id);
    ctx.db.prepare("DELETE FROM luma_event_links WHERE host_id = ?").run(host.id);
    ctx.db.prepare("DELETE FROM luma_connections WHERE host_id = ?").run(host.id);
  });
  audit(ctx, `host:${host.id}`, "luma_connection", host.id, "disconnected", { calendar: conn.calendar_id });
}

function requireActive(ctx: Pick<Ctx, "db" | "clock">, host: HostRow): LumaConnectionRow {
  const conn = getLumaConnection(ctx, host.id);
  if (!conn) throw new HttpError(409, "luma_not_connected", "Connect Luma first.");
  if (conn.status !== "active") throw new HttpError(409, "luma_key_refused", "Luma refused the saved key. Connect a new key.");
  if (conn.blocked_until > ctx.clock.now()) throw new HttpError(429, "luma_rate_limited", "Luma is rate limiting this calendar. Try again in a minute.");
  return conn;
}

/** Records what a Luma error means for the connection, then returns the host-facing error. */
function apiErrorToHttp(ctx: Pick<Ctx, "db" | "clock">, conn: LumaConnectionRow, err: unknown): HttpError {
  if (err instanceof LumaApiError) {
    if (err.kind === "auth") markRefused(ctx, conn.host_id);
    if (err.kind === "rate_limited") blockConnection(ctx, conn.host_id, ctx.clock.now() + err.retryAfterMs);
    if (err.kind === "not_found") return new HttpError(404, "luma_event_not_found", "Luma has no such event on this calendar.");
  }
  return connectError(err);
}

function markRefused(ctx: Pick<Ctx, "db" | "clock">, hostId: string): void {
  ctx.db
    .prepare("UPDATE luma_connections SET status = 'refused', last_error = ?, updated_at = ? WHERE host_id = ?")
    .run("Luma refused the saved key. It may have been rotated or deleted, or the calendar's Luma Plus may have ended.", ctx.clock.now(), hostId);
}

function blockConnection(ctx: Pick<Ctx, "db" | "clock">, hostId: string, until: number): void {
  ctx.db.prepare("UPDATE luma_connections SET blocked_until = MAX(blocked_until, ?), updated_at = ? WHERE host_id = ?").run(until, ctx.clock.now(), hostId);
}

// ---------- events and links ----------

/** Events the connected calendar manages, from a day ago on, for the picker. */
export async function listLumaEvents(ctx: SyncCtx, host: HostRow, ev: EventRow | null, opts: LumaOpts = {}): Promise<LumaEventsDto> {
  const conn = requireActive(ctx, host);
  const client = clientFor(ctx, conn, opts);
  try {
    const events = (await client.listEvents(ctx.clock.now() - 24 * HOUR_MS))
      .filter((e) => e.platform === "luma" && e.access === "manage")
      .map((e) => ({ id: e.id, name: e.name, startsAt: e.startsAt, endsAt: e.endsAt, timezone: e.timezone, url: e.url }));
    let suggestedId: string | null = null;
    const slug = ev?.luma_url ? lumaSlug(ev.luma_url) : "";
    if (slug) {
      suggestedId = events.find((e) => lumaSlug(e.url) === slug || e.id.toLowerCase() === slug)?.id ?? null;
      if (!suggestedId) {
        try {
          const id = await client.lookupEventId(ev!.luma_url);
          if (id && events.some((e) => e.id === id)) suggestedId = id;
        } catch (err) {
          if (err instanceof LumaApiError && (err.kind === "auth" || err.kind === "rate_limited")) throw err;
          // A link Luma cannot resolve just means no suggestion.
        }
      }
    }
    return { events, suggestedId };
  } catch (err) {
    throw apiErrorToHttp(ctx, conn, err);
  }
}

export function getLink(ctx: Pick<Ctx, "db">, eventId: string): LumaLinkRow | null {
  return (ctx.db.prepare("SELECT * FROM luma_event_links WHERE event_id = ?").get(eventId) as LumaLinkRow | undefined) ?? null;
}

/** Links a Vowd event to a Luma event the calendar manages, then syncs it once. */
export async function linkLumaEvent(ctx: SyncCtx, host: HostRow, ev: EventRow, lumaEventId: string, opts: LumaOpts = {}): Promise<LumaPanelDto> {
  const conn = requireActive(ctx, host);
  let lumaEvent: LumaEventSummary;
  try {
    lumaEvent = await clientFor(ctx, conn, opts).getEvent(lumaEventId);
  } catch (err) {
    throw apiErrorToHttp(ctx, conn, err);
  }
  if (lumaEvent.access !== "manage") {
    throw new HttpError(400, "luma_not_managed", "That event is managed by another calendar, so this key cannot read its guests.");
  }
  const now = ctx.clock.now();
  tx(ctx.db, () => {
    const existing = getLink(ctx, ev.id);
    if (existing && existing.luma_event_id !== lumaEvent.id) ctx.db.prepare("DELETE FROM luma_guests WHERE event_id = ?").run(ev.id);
    ctx.db
      .prepare(
        `INSERT INTO luma_event_links (event_id, host_id, luma_event_id, luma_event_name, luma_event_url, luma_starts_at, sync_state,
           last_synced_at, last_attempt_at, last_error, failures, next_sync_at, lease_until, guest_count, created_at, updated_at)
         VALUES (@event_id, @host_id, @luma_event_id, @name, @url, @starts, 'pending', NULL, NULL, NULL, 0, 0, 0, 0, @now, @now)
         ON CONFLICT(event_id) DO UPDATE SET luma_event_id = @luma_event_id, luma_event_name = @name, luma_event_url = @url,
           luma_starts_at = @starts, sync_state = CASE WHEN luma_event_id = @luma_event_id THEN sync_state ELSE 'pending' END,
           last_synced_at = CASE WHEN luma_event_id = @luma_event_id THEN last_synced_at ELSE NULL END,
           guest_count = CASE WHEN luma_event_id = @luma_event_id THEN guest_count ELSE 0 END,
           last_error = NULL, failures = 0, next_sync_at = 0, lease_until = 0, updated_at = @now`,
      )
      .run({ event_id: ev.id, host_id: host.id, luma_event_id: lumaEvent.id, name: lumaEvent.name, url: lumaEvent.url, starts: lumaEvent.startsAt, now });
  });
  audit(ctx, `host:${host.id}`, "event", ev.id, "luma_linked", { lumaEventId: lumaEvent.id });
  await syncLumaLink(ctx, ev.id, opts);
  return lumaPanel(ctx, host, ev);
}

export function unlinkLumaEvent(ctx: Pick<Ctx, "db" | "clock">, host: HostRow, ev: EventRow): void {
  tx(ctx.db, () => {
    ctx.db.prepare("DELETE FROM luma_guests WHERE event_id = ?").run(ev.id);
    ctx.db.prepare("DELETE FROM luma_event_links WHERE event_id = ? AND host_id = ?").run(ev.id, host.id);
  });
  audit(ctx, `host:${host.id}`, "event", ev.id, "luma_unlinked");
}

// ---------- sync ----------

export type SyncOutcome =
  | { result: "synced"; guests: number; requests: number }
  | { result: "busy" | "no_link" | "no_connection" | "refused" | "blocked" }
  | { result: "failed"; error: string; requests: number }
  | { result: "rate_limited"; until: number; requests: number }
  | { result: "stale"; requests: number };

/**
 * Syncs one linked event: claims the lease, reads the Luma event and every guest page, then swaps
 * the snapshot in one transaction, but only if the link is still the one it claimed (an unlink,
 * a re-link or a disconnect during the sync discards the result).
 */
export async function syncLumaLink(ctx: SyncCtx, eventId: string, opts: LumaOpts = {}): Promise<SyncOutcome> {
  const link = getLink(ctx, eventId);
  if (!link) return { result: "no_link" };
  const conn = getLumaConnection(ctx, link.host_id);
  if (!conn) return { result: "no_connection" };
  if (conn.status !== "active") return { result: "refused" };
  const now = ctx.clock.now();
  if (conn.blocked_until > now) return { result: "blocked" };

  const lease = now + LUMA_LEASE_MS;
  // next_sync_at moves to the lease end: a crashed sync is due again once its lease expires, and a
  // webhook that arrives while this sync runs (requestLumaSync sets 0) survives the apply below.
  const claimed = ctx.db
    .prepare("UPDATE luma_event_links SET lease_until = ?, next_sync_at = ?, last_attempt_at = ? WHERE event_id = ? AND luma_event_id = ? AND lease_until <= ?")
    .run(lease, lease, now, eventId, link.luma_event_id, now);
  if (claimed.changes === 0) return { result: "busy" };

  const client = clientFor(ctx, conn, opts);
  const stillMine = () => {
    const cur = getLink(ctx, eventId);
    const c = getLumaConnection(ctx, link.host_id);
    return !!cur && cur.luma_event_id === link.luma_event_id && cur.lease_until === lease && !!c && c.api_key_enc === conn.api_key_enc;
  };

  try {
    const lumaEvent = await client.getEvent(link.luma_event_id);
    if (lumaEvent.access !== "manage") throw new LumaApiError("not_found", 404, "not managed");
    const guests = await client.listGuests(link.luma_event_id);
    const done = ctx.clock.now();
    const applied = tx(ctx.db, () => {
      if (!stillMine()) return false;
      ctx.db.prepare("DELETE FROM luma_guests WHERE event_id = ?").run(eventId);
      const ins = ctx.db.prepare("INSERT INTO luma_guests (event_id, email, name, approval_status, checked_in_at) VALUES (?, ?, ?, ?, ?)");
      for (const g of guests) ins.run(eventId, g.email, g.name, g.approvalStatus, g.checkedInAt);
      ctx.db
        .prepare(
          `UPDATE luma_event_links SET sync_state = 'ok', last_synced_at = ?, last_error = NULL, failures = 0, guest_count = ?,
             luma_event_name = ?, luma_event_url = ?, luma_starts_at = ?,
             next_sync_at = CASE WHEN next_sync_at = 0 THEN 0 ELSE ? END, lease_until = 0, updated_at = ?
           WHERE event_id = ?`,
        )
        .run(done, guests.length, lumaEvent.name, lumaEvent.url, lumaEvent.startsAt, done + LUMA_SYNC_EVERY_MS, done, eventId);
      return true;
    });
    pace(ctx, conn.host_id, client);
    if (!applied) return { result: "stale", requests: client.requests };
    return { result: "synced", guests: guests.length, requests: client.requests };
  } catch (err) {
    return recordFailure(ctx, link, lease, err, client);
  }
}

/** Stops early when Luma says little of this minute's budget is left. */
function pace(ctx: Pick<Ctx, "db" | "clock">, hostId: string, client: LumaClient): void {
  const { remaining, resetAt } = client.rate;
  if (remaining !== null && remaining < LUMA_RATE_RESERVE) {
    const now = ctx.clock.now();
    blockConnection(ctx, hostId, resetAt && resetAt > now ? Math.min(resetAt, now + 5 * MINUTE_MS) : now + MINUTE_MS);
  }
}

function recordFailure(ctx: SyncCtx, link: LumaLinkRow, lease: number, err: unknown, client: LumaClient): SyncOutcome {
  const now = ctx.clock.now();
  const own = "event_id = ? AND lease_until = ?";
  if (err instanceof LumaApiError && err.kind === "rate_limited") {
    const until = now + err.retryAfterMs;
    blockConnection(ctx, link.host_id, until);
    ctx.db
      .prepare(`UPDATE luma_event_links SET lease_until = 0, next_sync_at = ?, last_error = ?, updated_at = ? WHERE ${own}`)
      .run(until, "Luma asked Vowd to slow down; the next check waits for Luma.", now, link.event_id, lease);
    return { result: "rate_limited", until, requests: client.requests };
  }
  if (err instanceof LumaApiError && err.kind === "auth") {
    markRefused(ctx, link.host_id);
    ctx.db
      .prepare(`UPDATE luma_event_links SET lease_until = 0, sync_state = 'error', last_error = ?, updated_at = ? WHERE ${own}`)
      .run("Luma refused the saved key. Connect a new key to resume.", now, link.event_id, lease);
    return { result: "failed", error: "key refused", requests: client.requests };
  }
  const failures = link.failures + 1;
  const message =
    err instanceof LumaApiError
      ? err.kind === "not_found"
        ? "This Luma event is gone or no longer managed by your calendar. Link another event."
        : err.message
      : "Unexpected error while reading Luma.";
  const backoff = Math.min(LUMA_FAILURE_MAX_MS, LUMA_FAILURE_BASE_MS * 2 ** Math.max(0, failures - 1));
  ctx.db
    .prepare(`UPDATE luma_event_links SET lease_until = 0, sync_state = 'error', last_error = ?, failures = ?, next_sync_at = ?, updated_at = ? WHERE ${own}`)
    .run(message, failures, now + backoff, now, link.event_id, lease);
  return { result: "failed", error: message, requests: client.requests };
}

/** Links the worker should refresh now: published, upcoming or live, key working, not paused. */
export function dueLumaLinks(ctx: Pick<Ctx, "db" | "clock">, limit: number): LumaLinkRow[] {
  const now = ctx.clock.now();
  return ctx.db
    .prepare(
      `SELECT l.* FROM luma_event_links l
         JOIN events e ON e.id = l.event_id
         JOIN luma_connections c ON c.host_id = l.host_id
        WHERE l.next_sync_at <= @now AND l.lease_until <= @now
          AND c.status = 'active' AND c.blocked_until <= @now
          AND e.status = 'published' AND e.ends_at + @after > @now
        ORDER BY l.next_sync_at ASC LIMIT @limit`,
    )
    .all({ now, after: LUMA_AUTO_SYNC_AFTER_END_MS, limit }) as LumaLinkRow[];
}

/** A webhook said something changed on this Luma event: sync it on the worker's next pass. */
export function requestLumaSync(ctx: Pick<Ctx, "db" | "clock">, hostId: string, lumaEventId: string): number {
  return ctx.db
    .prepare("UPDATE luma_event_links SET next_sync_at = 0, updated_at = ? WHERE host_id = ? AND luma_event_id = ?")
    .run(ctx.clock.now(), hostId, lumaEventId).changes;
}

// ---------- the dashboard panel ----------

export function lumaPanel(ctx: Pick<Ctx, "db" | "clock">, host: HostRow, ev: EventRow): LumaPanelDto {
  const conn = getLumaConnection(ctx, host.id);
  const link = conn ? getLink(ctx, ev.id) : null;
  const now = ctx.clock.now();
  const autoSync = ev.status === "published" && ev.ends_at + LUMA_AUTO_SYNC_AFTER_END_MS > now;
  return {
    connection: conn ? connectionDto(conn) : null,
    link: link
      ? {
          lumaEventId: link.luma_event_id,
          name: link.luma_event_name,
          url: lumaEventUrl(link.luma_event_url),
          startsAt: link.luma_starts_at,
          syncState: link.sync_state,
          lastSyncedAt: link.last_synced_at,
          lastError: link.last_error,
          nextSyncAt: autoSync && conn?.status === "active" ? Math.max(link.next_sync_at, now) : null,
          autoSync,
        }
      : null,
    match: link?.last_synced_at ? lumaLiveMatch(ctx, ev) : null,
  };
}

/** Luma may return a slug or a full URL; the panel links to luma.com either way. */
function lumaEventUrl(v: string): string {
  if (!v) return "";
  if (/^https:\/\/(lu\.ma|luma\.com)\//.test(v)) return v;
  const slug = lumaSlug(v);
  return slug ? `https://luma.com/${encodeURIComponent(slug)}` : "";
}

export function lumaLiveMatch(ctx: Pick<Ctx, "db">, ev: EventRow): LumaLiveMatchDto {
  const luma = ctx.db
    .prepare("SELECT email, name, approval_status, checked_in_at FROM luma_guests WHERE event_id = ? ORDER BY name COLLATE NOCASE, email")
    .all(ev.id) as LumaGuestRow[];
  const rsvps = ctx.db
    .prepare("SELECT r.*, g.email AS g_email, g.name AS g_name FROM rsvps r JOIN guests g ON g.id = r.guest_id WHERE r.event_id = ? ORDER BY g.name COLLATE NOCASE")
    .all(ev.id) as (RsvpRow & { g_email: string; g_name: string })[];
  const holds = ctx.db
    .prepare("SELECT h.* FROM holds h JOIN rsvps r ON r.id = h.rsvp_id WHERE r.event_id = ? ORDER BY h.attempt ASC")
    .all(ev.id) as HoldRow[];
  const latestHold = new Map<string, HoldRow>();
  for (const h of holds) latestHold.set(h.rsvp_id, h);
  const vowdByEmail = new Map<string, { status: TicketStatus; ticketId: string }>();
  for (const r of rsvps) {
    const email = r.g_email.trim().toLowerCase();
    // One email can hold several tickets over time (a release then a new RSVP): prefer a bonded one.
    const status = ticketStatus(r, latestHold.get(r.id) ?? null, ev);
    const prev = vowdByEmail.get(email);
    if (!prev || (!BONDED.has(prev.status) && BONDED.has(status))) vowdByEmail.set(email, { status, ticketId: r.ticket_id });
  }

  const bondedRows: LumaLiveRow[] = [];
  const lumaOnlyRows: LumaLiveRow[] = [];
  const lumaEmails = new Set<string>();
  let lumaCheckedIn = 0;
  for (const g of luma) {
    lumaEmails.add(g.email);
    if (g.checked_in_at !== null) lumaCheckedIn++;
    const v = vowdByEmail.get(g.email);
    const row: LumaLiveRow = {
      name: g.name,
      email: g.email,
      lumaStatus: g.approval_status,
      lumaCheckedIn: g.checked_in_at !== null,
      vowd: v?.status ?? null,
      ticketId: v?.ticketId ?? null,
    };
    (v && BONDED.has(v.status) ? bondedRows : lumaOnlyRows).push(row);
  }
  const vowdOnlyRows: LumaLiveMatchDto["vowdOnlyRows"] = [];
  const listed = new Set<string>();
  for (const r of rsvps) {
    const email = r.g_email.trim().toLowerCase();
    if (lumaEmails.has(email) || listed.has(email)) continue;
    listed.add(email);
    const v = vowdByEmail.get(email)!;
    vowdOnlyRows.push({ name: r.g_name, email: r.g_email, status: v.status, ticketId: v.ticketId });
  }
  return {
    lumaGuests: luma.length,
    bonded: bondedRows.length,
    lumaOnly: lumaOnlyRows.length,
    vowdOnly: vowdOnlyRows.length,
    lumaCheckedIn,
    bondedRows: bondedRows.slice(0, LUMA_PANEL_ROWS),
    lumaOnlyRows: lumaOnlyRows.slice(0, LUMA_PANEL_ROWS),
    vowdOnlyRows: vowdOnlyRows.slice(0, LUMA_PANEL_ROWS),
  };
}

// ---------- privacy ----------

/**
 * Deletes Luma guest snapshots (and their links) of events that ended before `cutoff`, the
 * 90-day personal data rule, and webhook delivery ids older than a day. Returns the rows removed.
 */
export function purgeLumaData(ctx: Pick<Ctx, "db" | "clock">, cutoff: number): number {
  const ended = "SELECT id FROM events WHERE ends_at < ?";
  const guests = ctx.db.prepare(`DELETE FROM luma_guests WHERE event_id IN (${ended})`).run(cutoff);
  // The link holds no personal data, but without its snapshot it would show an empty match.
  const links = ctx.db.prepare(`DELETE FROM luma_event_links WHERE event_id IN (${ended})`).run(cutoff);
  const deliveries = ctx.db.prepare("DELETE FROM luma_webhook_deliveries WHERE received_at < ?").run(ctx.clock.now() - 24 * HOUR_MS);
  return guests.changes + links.changes + deliveries.changes;
}
