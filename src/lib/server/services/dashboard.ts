// The host dashboard: counts, one row per RSVP (names and emails are for the host only), alarms,
// reconciliation status and node health, plus an SSE stream that pushes a fresh snapshot whenever
// anything the dashboard shows changes.
import type { DashboardDto, DashboardHoldRow, OnlineCodeDto } from "@/lib/shared/api";
import type { CheckinMethod, RsvpState } from "@/lib/shared/domain";
import type { Ctx } from "../context";
import type { CheckinRow, EventRow, HoldRow, HostRow, LateAdmitRow, RsvpRow } from "../db/rows";
import { liveTlcCount } from "../fiber/node";
import { channelStateName } from "../fiber/types";
import { readHostSession } from "../auth/session";
import { HttpError, StreamSlots } from "../http";
import { currentOnlineCode } from "./codes";
import { hostEventDto } from "./events";
import { seriesEvents } from "./series";
// Status chips and hold rows come from the ticket service so the dashboard and the guest's
// ticket never disagree.
import { PART_ORDER } from "./holds";
import { approvalDto, holdDto, leadHold, ticketStatus } from "./tickets";
import { hostForEvent } from "./destinations";

export const TLC_CAP = 125 as const;

// ---------- system state written by the worker ----------

export function systemState(ctx: Pick<Ctx, "db">, key: string): { value: string; updatedAt: number } | null {
  const row = ctx.db.prepare("SELECT value, updated_at FROM system_state WHERE key = ?").get(key) as
    | { value: string; updated_at: number }
    | undefined;
  return row ? { value: row.value, updatedAt: row.updated_at } : null;
}

/** Accepts "1", "true", JSON true or JSON {"ok": true}. */
export function stateFlag(ctx: Pick<Ctx, "db">, key: string): boolean {
  const s = systemState(ctx, key);
  if (!s) return false;
  const v = s.value.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes") return true;
  try {
    const parsed = JSON.parse(s.value) as unknown;
    if (parsed === true) return true;
    if (parsed && typeof parsed === "object") {
      const o = parsed as Record<string, unknown>;
      return o.ok === true || o.paused === true || o.value === true;
    }
  } catch {
    // not JSON
  }
  return false;
}

export function lastReconciliation(ctx: Pick<Ctx, "db">): DashboardDto["reconciliation"] {
  const s = systemState(ctx, "last_reconciliation");
  if (!s) return null;
  try {
    const o = JSON.parse(s.value) as { at?: unknown; rebuilt?: unknown; message?: unknown };
    if (typeof o.at !== "number") return null;
    return {
      at: o.at,
      rebuilt: typeof o.rebuilt === "number" ? o.rebuilt : 0,
      message: typeof o.message === "string" ? o.message : `Rebuilt ${typeof o.rebuilt === "number" ? o.rebuilt : 0} holds from node state`,
    };
  } catch {
    return null;
  }
}

// ---------- node health (cached: the stream may rebuild often) ----------

interface NodeHealth {
  at: number;
  receiverOk: boolean;
  pendingTlcs: number | null;
}
const healthCache = new WeakMap<Ctx["fiber"], Map<string, NodeHealth>>();
const HEALTH_TTL_MS = 5_000;

async function nodeHealth(ctx: Ctx, host: HostRow, ev: EventRow, hubOk: boolean): Promise<Omit<NodeHealth, "at">> {
  // The node this event's holds go to: its destination, or the host's own node.
  host = hostForEvent(ctx, ev, host);
  const viaHost = ev.receiver === "host" && host.mode === "host_node" && !!host.node_pubkey;
  if (!viaHost) return { receiverOk: hubOk, pendingTlcs: null };
  let perHost = healthCache.get(ctx.fiber);
  if (!perHost) {
    perHost = new Map();
    healthCache.set(ctx.fiber, perHost);
  }
  const key = `${host.id}:${host.node_pubkey}`;
  const cached = perHost.get(key);
  if (cached && Date.now() - cached.at < HEALTH_TTL_MS) return cached;
  const [receiverOk, pendingTlcs] = await Promise.all([
    ctx.fiber
      .receiverFor(host, "host")
      .nodeInfo()
      .then(() => true)
      .catch(() => false),
    ctx.fiber.hub
      .listChannels(host.node_pubkey!)
      .then((chs) => liveTlcCount(chs.filter((c) => channelStateName(c.state) === "ChannelReady")))
      .catch(() => null),
  ]);
  const fresh = { at: Date.now(), receiverOk, pendingTlcs };
  perHost.set(key, fresh);
  return fresh;
}

/**
 * The worker's health job records hub_ok every 15 s; when its heartbeat is stale (worker down or
 * restarting) ask the hub directly so the dashboard never shows a false "hub unreachable".
 */
let hubCheck: { at: number; ok: boolean } | null = null;
async function hubReachable(ctx: Ctx): Promise<boolean> {
  const beat = Number(systemState(ctx, "worker_heartbeat")?.value ?? 0);
  if (beat && ctx.clock.now() - beat < 60_000 && systemState(ctx, "hub_ok")) return stateFlag(ctx, "hub_ok");
  if (hubCheck && Date.now() - hubCheck.at < HEALTH_TTL_MS) return hubCheck.ok;
  const ok = await ctx.fiber.hub.nodeInfo().then(() => true, () => false);
  hubCheck = { at: Date.now(), ok };
  return ok;
}

// ---------- the snapshot ----------

interface RowJoin extends RsvpRow {
  g_name: string;
  g_email: string;
}

function eventAlarms(ctx: Pick<Ctx, "db">, ev: EventRow, host: HostRow): DashboardDto["alarms"] {
  const rows = ctx.db
    .prepare(
      `SELECT id, level, message, raised_at FROM alarms WHERE cleared_at IS NULL AND (
         (scope = 'event' AND scope_id = @event)
         OR (scope = 'hold' AND scope_id IN (SELECT h.id FROM holds h JOIN rsvps r ON r.id = h.rsvp_id WHERE r.event_id = @event))
         OR (scope = 'node' AND scope_id IN (@host, 'hub'))
       ) ORDER BY raised_at DESC LIMIT 50`,
    )
    .all({ event: ev.id, host: host.id }) as { id: string; level: "info" | "warn" | "critical"; message: string; raised_at: number }[];
  return rows.map((a) => ({ id: a.id, level: a.level, message: a.message, raisedAt: a.raised_at }));
}

export async function buildDashboard(ctx: Ctx, host: HostRow, ev: EventRow): Promise<DashboardDto> {
  const hubOk = await hubReachable(ctx);
  const health = await nodeHealth(ctx, host, ev, hubOk);
  return dashboardSnapshot(ctx, host, ev, { hubOk, receiverOk: health.receiverOk, pendingTlcs: health.pendingTlcs, tlcCap: TLC_CAP });
}

/** Events read by the console summary; older ones are left out (the page says so). */
export const SUMMARY_EVENT_LIMIT = 100;

/**
 * Every non-draft event's dashboard for the console's overview, events list and attendance log,
 * in one request. Node health is asked once (for the host's own receiving node when an event uses
 * it), not once per event.
 */
export async function hostSummary(ctx: Ctx, host: HostRow): Promise<{ dashboards: DashboardDto[]; skipped: number }> {
  const events = ctx.db
    .prepare("SELECT * FROM events WHERE host_id = ? AND status != 'draft' ORDER BY starts_at DESC")
    .all(host.id) as EventRow[];
  const chosen = events.slice(0, SUMMARY_EVENT_LIMIT);
  const hubOk = await hubReachable(ctx);
  const probe = chosen.find((e) => e.receiver === "host" && !e.destination_id) ?? chosen[0];
  const health = probe ? await nodeHealth(ctx, host, probe, hubOk) : { receiverOk: hubOk, pendingTlcs: null };
  const nodes = { hubOk, receiverOk: health.receiverOk, pendingTlcs: health.pendingTlcs, tlcCap: TLC_CAP };
  return { dashboards: await Promise.all(chosen.map((ev) => dashboardSnapshot(ctx, host, ev, nodes))), skipped: events.length - chosen.length };
}

/** The dashboard from the database alone, with node health passed in. */
async function dashboardSnapshot(ctx: Ctx, host: HostRow, ev: EventRow, nodes: DashboardDto["nodes"]): Promise<DashboardDto> {
  const now = ctx.clock.now();
  const rsvps = ctx.db
    .prepare(
      `SELECT r.*, g.name AS g_name, g.email AS g_email FROM rsvps r JOIN guests g ON g.id = r.guest_id
       WHERE r.event_id = ? ORDER BY r.created_at, r.id`,
    )
    .all(ev.id) as RowJoin[];
  const holds = ctx.db
    .prepare(`SELECT h.* FROM holds h JOIN rsvps r ON r.id = h.rsvp_id WHERE r.event_id = ? ORDER BY h.attempt, ${PART_ORDER.replace(/part/g, "h.part")}`)
    .all(ev.id) as HoldRow[];
  // Every hold of each RSVP's latest attempt, primary first (two for a two-part bond).
  const attempts = new Map<string, HoldRow[]>();
  for (const h of holds) {
    const cur = attempts.get(h.rsvp_id);
    if (!cur || cur[0]!.attempt !== h.attempt) attempts.set(h.rsvp_id, [h]);
    else cur.push(h);
  }
  const checkins = new Map(
    (ctx.db.prepare("SELECT c.* FROM checkins c JOIN rsvps r ON r.id = c.rsvp_id WHERE r.event_id = ?").all(ev.id) as CheckinRow[]).map((c) => [
      c.rsvp_id,
      c,
    ]),
  );
  const lateAdmits = new Map(
    (ctx.db.prepare("SELECT l.* FROM late_admits l JOIN rsvps r ON r.id = l.rsvp_id WHERE r.event_id = ?").all(ev.id) as LateAdmitRow[]).map((l) => [
      l.rsvp_id,
      l,
    ]),
  );

  const counts: DashboardDto["counts"] = { rsvps: 0, held: 0, released: 0, checkedIn: 0, noShows: 0, kept: 0, returned: 0, waitlisted: 0, admittedLate: 0, requests: 0, waived: 0 };
  const ended = now >= ev.ends_at;
  const rows: DashboardHoldRow[] = rsvps.map((r) => {
    counts.rsvps++;
    const state: RsvpState = r.state;
    const attempt = attempts.get(r.id) ?? [];
    const hold = attempt[0] ?? null;
    if (state === "held") counts.held++;
    if (state === "requested") counts.requests++;
    if (state === "waived" || (r.bond_waived === 1 && state === "checked_in")) counts.waived++;
    if (state === "released") counts.released++;
    if (state === "checked_in") counts.checkedIn++;
    if (state === "kept") counts.kept++;
    if (state === "returned") counts.returned++;
    if (state === "waitlisted") counts.waitlisted++;
    // Admitted after the doors closed: they came, and their hold is kept (counted in Kept once settled).
    if (state === "admitted_late") {
      counts.admittedLate++;
      if (hold?.state === "settled") counts.kept++;
    }
    // A no-show held a seat through the end of the event without checking in: still held after
    // the end, kept, or returned because nobody checked in (or the deadline guard fired).
    if (ended && (state === "held" || state === "kept" || state === "waived" || state === "no_show" || (state === "returned" && hold && ["no_checkins", "guard"].includes(hold.cancel_reason ?? "")))) {
      counts.noShows++;
    }
    const c = checkins.get(r.id);
    const late = lateAdmits.get(r.id);
    return {
      rsvpId: r.id,
      ticketId: r.ticket_id,
      name: r.g_name,
      email: r.g_email,
      rsvpState: state,
      ticketStatus: ticketStatus(r, hold ? leadHold(attempt) : null, ev),
      waitlistPosition: r.waitlist_position,
      hold: hold ? holdDto(hold) : null,
      checkin: c ? { method: c.method as CheckinMethod, at: c.at } : null,
      lateAdmit: late ? { method: late.method, at: late.at } : null,
      lateRelease: r.late_release === 1,
      createdAt: r.created_at,
      bondWaived: r.bond_waived === 1,
      approval: approvalDto(r, ev, attempt),
      holdParts: attempt.length > 1 ? attempt.map(holdDto) : [],
    };
  });

  return {
    event: await hostEventDto(ctx, ev, host),
    counts,
    rows,
    alarms: eventAlarms(ctx, ev, host),
    reconciliation: lastReconciliation(ctx),
    nodes,
    paymentsPaused: stateFlag(ctx, "payments_paused"),
    series: ev.series_id ? seriesEvents(ctx, ev.series_id) : null,
    version: ev.version,
    serverTime: now,
  };
}

/**
 * Cheap change detector for the stream: the event version (bumped by every hold, RSVP and event
 * change), the worker's system state and the open alarms.
 */
export function dashboardFingerprint(ctx: Pick<Ctx, "db">, eventId: string): string {
  const ev = ctx.db.prepare("SELECT version FROM events WHERE id = ?").get(eventId) as { version: number } | undefined;
  const sys = ctx.db
    .prepare("SELECT COALESCE(MAX(updated_at), 0) AS t FROM system_state WHERE key IN ('hub_ok', 'payments_paused', 'last_reconciliation')")
    .get() as { t: number };
  const alarms = ctx.db
    .prepare("SELECT COUNT(*) AS n, COALESCE(MAX(raised_at), 0) AS t FROM alarms WHERE cleared_at IS NULL")
    .get() as { n: number; t: number };
  return `${ev?.version ?? -1}:${sys.t}:${alarms.n}:${alarms.t}`;
}

// ---------- SSE ----------

export interface StreamOptions {
  pollMs?: number;
  heartbeatMs?: number;
  /** How often the session is re-checked; a signed-out host stops receiving data. */
  sessionCheckMs?: number;
}

/** Open dashboard streams per host session in this process; one more closes the oldest. */
export const DASHBOARD_STREAMS_PER_SESSION = 5;
const dashboardStreams = new StreamSlots(DASHBOARD_STREAMS_PER_SESSION);

/** Open dashboard streams for a host session (by its token hash) in this process. */
export function openDashboardStreams(sessionKey: string): number {
  return dashboardStreams.count(sessionKey);
}

/**
 * `event: dashboard` with a DashboardDto whenever the fingerprint changes; a comment heartbeat.
 * Each stream rebuilds the dashboard as things change, so a session gets a few at a time.
 */
export function dashboardStream(ctx: Ctx, req: Request, host: HostRow, eventId: string, opts: StreamOptions = {}): Response {
  const pollMs = opts.pollMs ?? 1_000;
  const heartbeatMs = opts.heartbeatMs ?? 15_000;
  const sessionCheckMs = opts.sessionCheckMs ?? 30_000;
  const encoder = new TextEncoder();
  const sessionKey = readHostSession(ctx, req)?.tokenHash ?? `host:${host.id}`;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let release: () => void = () => {};

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let last = "";
      let lastBeat = Date.now();
      let lastSessionCheck = Date.now();
      const close = () => {
        if (closed) return;
        closed = true;
        release();
        if (timer) clearTimeout(timer);
        try {
          controller.close();
        } catch {
          // already closed
        }
      };
      release = dashboardStreams.acquire(sessionKey, close);
      req.signal.addEventListener("abort", close, { once: true });
      if (req.signal.aborted) return close();
      const send = (chunk: string) => {
        if (!closed) controller.enqueue(encoder.encode(chunk));
      };
      const tick = async () => {
        if (closed) return;
        try {
          if (Date.now() - lastSessionCheck >= sessionCheckMs) {
            lastSessionCheck = Date.now();
            if (!readHostSession(ctx, req)) return close();
          }
          const fp = dashboardFingerprint(ctx, eventId);
          if (fp !== last) {
            const ev = ctx.db.prepare("SELECT * FROM events WHERE id = ? AND host_id = ?").get(eventId, host.id) as EventRow | undefined;
            if (!ev) return close();
            const fresh = ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(host.id) as HostRow;
            const dto = await buildDashboard(ctx, fresh, ev);
            last = fp;
            send(`event: dashboard\ndata: ${JSON.stringify(dto)}\n\n`);
            lastBeat = Date.now();
          } else if (Date.now() - lastBeat >= heartbeatMs) {
            send(`: heartbeat ${Date.now()}\n\n`);
            lastBeat = Date.now();
          }
        } catch (err) {
          console.error("[vowd] dashboard stream error:", err instanceof Error ? err.message : "unknown");
        }
        if (!closed) timer = setTimeout(() => void tick(), pollMs);
      };
      send("retry: 3000\n\n");
      void tick();
    },
    cancel() {
      closed = true;
      release();
      if (timer) clearTimeout(timer);
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-store, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

// ---------- online code ----------

/** The rotating code the host shows on screen, with how many guests joined and stayed. */
export function onlineCodeDto(ctx: Ctx, ev: EventRow): OnlineCodeDto {
  if (ev.kind !== "online") throw new HttpError(409, "not_online", "On-screen codes are for online events.");
  if (ev.status !== "published") throw new HttpError(409, "event_not_open", "The event is not open for check-in.");
  const code = currentOnlineCode(ctx, ev);
  const c = ctx.db
    .prepare(
      `SELECT SUM(CASE WHEN c.method = 'online_code' THEN 1 ELSE 0 END) AS joined,
              SUM(CASE WHEN c.stayed_at IS NOT NULL THEN 1 ELSE 0 END) AS stayed
       FROM checkins c JOIN rsvps r ON r.id = c.rsvp_id WHERE r.event_id = ?`,
    )
    .get(ev.id) as { joined: number | null; stayed: number | null };
  return {
    ...code,
    // Negative before the start (-90 is 90 minutes to go), so the page can count down.
    minuteOfEvent: Math.floor((ctx.clock.now() - ev.starts_at) / 60_000),
    joined: c.joined ?? 0,
    stayed: c.stayed ?? 0,
  };
}
