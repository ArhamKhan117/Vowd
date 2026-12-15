// Forfeit destinations: named receiving nodes a host registers (for example a node a charity
// runs), next to their own receiving node. Each is verified exactly like the host's own node
// (egress guard, invoice-only token probe, node identity, network) and needs a ready private
// channel from Vowd's hub. Per event the host picks where kept bonds go; holds for that event are
// hold invoices on the chosen node.
//
// A hold always resolves on the node it was created on: the hold row records its destination,
// a destination's node identity never changes (remove it and add another instead), removal is
// soft, and changing an event's destination or removing a destination is refused while holds
// on it are live. The host's own node is still guarded by host-nodes.ts (no switch with live holds).
import { z } from "zod";
import type { DestinationDto } from "@/lib/shared/api";
import { audit } from "../audit";
import type { Ctx } from "../context";
import { randomId } from "../crypto";
import { tx } from "../db";
import type { EventRow, HostDestinationRow, HostRow } from "../db/rows";
import { outpointString } from "../fiber/node";
import type { Channel } from "../fiber/types";
import { HttpError } from "../http";
import { isDemoHostAccount } from "./events";
import { connectNodeSchema, pickReadyChannel, rateLimitNodeTests, testNodeConnection, type ConnectResult, type ProbeOptions } from "./host-nodes";

export const MAX_DESTINATIONS = 10;

export const destinationInputSchema = connectNodeSchema.extend({
  // Shown on the event page and in plain-text emails and calendar files: one line of text.
  label: z
    .string()
    .trim()
    .min(1, "Add a name guests will see")
    .max(60, "At most 60 characters")
    .refine((v) => !/[\u0000-\u001f\u007f]/.test(v), "Use one line of plain text"),
});
export type DestinationInput = z.infer<typeof destinationInputSchema>;

export const defaultDestinationSchema = z.object({ destinationId: z.string().trim().min(1).max(64).nullable() });

/** Hold states during which the hold still lives on its receiving node. */
const LIVE = ["invoice_pending", "invoice_open", "held", "cancel_requested", "settle_requested", "unknown"] as const;
const LIVE_SQL = LIVE.map((s) => `'${s}'`).join(",");

// ---------- loading ----------

export function getDestination(ctx: Pick<Ctx, "db">, id: string): HostDestinationRow | undefined {
  return ctx.db.prepare("SELECT * FROM host_destinations WHERE id = ?").get(id) as HostDestinationRow | undefined;
}

export function activeDestinations(ctx: Pick<Ctx, "db">, hostId: string): HostDestinationRow[] {
  return ctx.db
    .prepare("SELECT * FROM host_destinations WHERE host_id = ? AND removed_at IS NULL ORDER BY created_at")
    .all(hostId) as HostDestinationRow[];
}

/** A destination this host may pick for an event now: their own, not removed, not a demo account. */
export function requireUsableDestination(ctx: Pick<Ctx, "db">, host: HostRow, id: string): HostDestinationRow {
  if (isDemoHostAccount(host)) throw new HttpError(403, "demo_no_destinations", "Demo host accounts use Vowd's demo node only.");
  const d = getDestination(ctx, id);
  if (!d || d.host_id !== host.id || d.removed_at !== null) throw new HttpError(400, "bad_destination", "Choose one of your destinations.");
  return d;
}

// ---------- node resolution (used by the hold state machine) ----------

/**
 * The host as seen by one receiving node: the host's own row when `destinationId` is null, else
 * the same host with its node fields taken from the destination (always a node behind the hub).
 * The token stays sealed; the Fiber gateway opens it with the host's associated data.
 */
export function hostWithDestination(ctx: Pick<Ctx, "db">, host: HostRow, destinationId: string | null | undefined): HostRow {
  if (!destinationId) return host;
  const d = getDestination(ctx, destinationId);
  // Never fall back to another node: a hold looked up on the wrong node reads "not found".
  if (!d || d.host_id !== host.id) throw new Error(`destination ${destinationId} of host ${host.id} not found`);
  return {
    ...host,
    mode: "host_node",
    node_rpc_url: d.node_rpc_url,
    node_pubkey: d.node_pubkey,
    node_token_enc: d.node_token_enc,
    hub_channel_id: d.hub_channel_id,
    hub_channel_outpoint: d.hub_channel_outpoint,
    is_demo_node: 0,
  };
}

/**
 * The node a hold was created on, as a host row (see hostWithDestination). A hold records its
 * receiving node at creation (migration 11): while that is still the node the host or destination
 * points at, the current row is used (so a rotated token keeps working); once it points elsewhere,
 * the hold is resolved on the recorded node with the recorded token. The URL still goes through
 * the gateway, so the trusted-node rules (VOWD_TRUSTED_NODE_RPC_URLS) and the egress guard apply.
 */
export function hostForHold(ctx: Pick<Ctx, "db">, host: HostRow, holdId: string): HostRow {
  const row = ctx.db
    .prepare("SELECT destination_id, receiver, node_rpc_url, node_pubkey, node_token_enc FROM holds WHERE id = ?")
    .get(holdId) as
    | { destination_id: string | null; receiver: "host" | "hub"; node_rpc_url: string | null; node_pubkey: string | null; node_token_enc: string | null }
    | undefined;
  const current = hostWithDestination(ctx, host, row?.destination_id);
  if (!row || row.receiver !== "host" || !row.node_rpc_url) return current;
  if (current.mode === "host_node" && current.node_rpc_url === row.node_rpc_url && current.node_pubkey === row.node_pubkey) return current;
  return {
    ...current,
    mode: "host_node",
    node_rpc_url: row.node_rpc_url,
    node_pubkey: row.node_pubkey,
    node_token_enc: row.node_token_enc,
    hub_channel_id: null,
    hub_channel_outpoint: null,
  };
}

/** The node new holds for this event are created on, as a host row. */
export function hostForEvent(ctx: Pick<Ctx, "db">, event: Pick<EventRow, "destination_id">, host: HostRow): HostRow {
  return hostWithDestination(ctx, host, event.destination_id);
}

/**
 * Live holds on a receiving node, across every host and destination that uses it (several hosts
 * can share one node). The live-hold cap applies per node.
 */
export function liveHoldsOnNode(ctx: Pick<Ctx, "db">, nodePubkey: string): number {
  return (
    ctx.db
      .prepare(
        // The node each hold recorded at creation; older holds fall back to their destination or host.
        `SELECT COUNT(*) AS n FROM holds h JOIN rsvps r ON r.id = h.rsvp_id JOIN events e ON e.id = r.event_id
           JOIN hosts hs ON hs.id = e.host_id LEFT JOIN host_destinations d ON d.id = h.destination_id
         WHERE h.receiver = 'host' AND COALESCE(h.node_pubkey, d.node_pubkey, hs.node_pubkey) = ?
           AND h.state IN (${LIVE_SQL})`,
      )
      .get(nodePubkey) as { n: number }
  ).n;
}

export function liveDestinationHolds(ctx: Pick<Ctx, "db">, destinationId: string): number {
  return (ctx.db.prepare(`SELECT COUNT(*) AS n FROM holds WHERE destination_id = ? AND state IN (${LIVE_SQL})`).get(destinationId) as { n: number }).n;
}

/** Live holds of an event, on whichever node each was created. */
export function liveEventHolds(ctx: Pick<Ctx, "db">, eventId: string): number {
  return (
    ctx.db
      .prepare(`SELECT COUNT(*) AS n FROM holds h JOIN rsvps r ON r.id = h.rsvp_id WHERE r.event_id = ? AND h.state IN (${LIVE_SQL})`)
      .get(eventId) as { n: number }
  ).n;
}

/** What the event page says about where a kept bond goes. */
export function keptBondGoesTo(ctx: Pick<Ctx, "db">, event: Pick<EventRow, "destination_id">, host: Pick<HostRow, "name">): { kind: "host" | "destination"; label: string } {
  const d = event.destination_id ? getDestination(ctx, event.destination_id) : undefined;
  if (d) return { kind: "destination", label: d.label };
  return { kind: "host", label: host.name };
}

/** The no-show sentence in guest copy (emails, calendar file): who receives a kept bond. */
export function noShowSentence(ctx: Pick<Ctx, "db">, event: Pick<EventRow, "destination_id">): string {
  const d = event.destination_id ? getDestination(ctx, event.destination_id) : undefined;
  return d ? `Do not show and it goes to ${d.label}.` : "Do not show and the host keeps it.";
}

// ---------- event destination changes ----------

/**
 * Validates a destination for an event (null is the host's own node). Throws a 400 with plain
 * words. Channel readiness is checked at publish and when a published event switches.
 */
export function checkEventDestination(ctx: Pick<Ctx, "db">, host: HostRow, destinationId: string | null): void {
  if (destinationId === null) return;
  requireUsableDestination(ctx, host, destinationId);
}

/** A published event may only switch to a destination whose hub channel is ready. */
export async function requireReadyDestination(ctx: Ctx, host: HostRow, destinationId: string): Promise<HostDestinationRow> {
  const d = await refreshDestinationChannel(ctx, requireUsableDestination(ctx, host, destinationId), { force: true });
  if (!d.hub_channel_outpoint) {
    throw new HttpError(409, "destination_channel_pending", `Vowd's hub has no ready channel to ${d.label} yet. Choose it once the channel is ready.`);
  }
  return d;
}

/**
 * Moves an event's kept bonds to another node, refused while any hold of the event is live
 * (each live hold must resolve on the node it was created on). Guarded in one statement, so a
 * hold created at the same moment either blocks the change or sees the new destination.
 */
export function setEventDestination(ctx: Ctx, host: HostRow, ev: EventRow, destinationId: string | null, receiver: "host" | "hub"): boolean {
  const res = ctx.db
    .prepare(
      `UPDATE events SET destination_id = ?, receiver = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND NOT EXISTS (SELECT 1 FROM holds h JOIN rsvps r ON r.id = h.rsvp_id WHERE r.event_id = events.id AND h.state IN (${LIVE_SQL}))`,
    )
    .run(destinationId, receiver, ctx.clock.now(), ev.id);
  if (res.changes !== 1) {
    throw new HttpError(409, "live_holds", "Guests' holds for this event are still live. You can change where kept bonds go once they are released or settled.");
  }
  audit(ctx, `host:${host.id}`, "event", ev.id, "destination_changed", { from: ev.destination_id ?? null, to: destinationId });
  return true;
}

// ---------- hub channel to a destination ----------

const lastChannelCheck = new Map<string, number>();

/** Looks for the hub's ready channel to the destination and stores it (throttled per destination). */
export async function refreshDestinationChannel(ctx: Ctx, d: HostDestinationRow, opts: { force?: boolean } = {}): Promise<HostDestinationRow> {
  if (d.hub_channel_outpoint || d.removed_at !== null) return d;
  const now = ctx.clock.now();
  if (!opts.force && now - (lastChannelCheck.get(d.id) ?? 0) < 5_000) return d;
  lastChannelCheck.set(d.id, now);
  let channel: Channel | null = null;
  try {
    channel = pickReadyChannel(await ctx.fiber.hub.listChannels(d.node_pubkey));
  } catch {
    return d;
  }
  if (!channel) return d;
  ctx.db
    .prepare("UPDATE host_destinations SET hub_channel_id = ?, hub_channel_outpoint = ? WHERE id = ? AND hub_channel_outpoint IS NULL")
    .run(channel.channel_id, outpointString(channel.channel_outpoint), d.id);
  audit(ctx, "system", "destination", d.id, "hub_channel_ready", { channel_id: channel.channel_id });
  return getDestination(ctx, d.id)!;
}

// ---------- register, remove, default ----------

export async function addDestination(
  ctx: Ctx,
  host: HostRow,
  input: DestinationInput,
  opts: ProbeOptions = {},
): Promise<{ result: ConnectResult; destination: DestinationDto | null }> {
  if (isDemoHostAccount(host)) throw new HttpError(403, "demo_no_destinations", "Demo host accounts use Vowd's demo node only.");
  if (activeDestinations(ctx, host.id).length >= MAX_DESTINATIONS) {
    throw new HttpError(409, "too_many_destinations", `You can have up to ${MAX_DESTINATIONS} destinations. Remove one first.`);
  }
  rateLimitNodeTests(ctx, host);
  const outcome = await testNodeConnection(ctx, host, { rpcUrl: input.rpcUrl, token: input.token }, opts);
  if (!outcome.result.ok || !outcome.pubkey) return { result: outcome.result, destination: null };
  const pubkey = outcome.pubkey;
  if (host.mode === "host_node" && host.node_pubkey?.toLowerCase() === pubkey.toLowerCase()) {
    throw new HttpError(409, "own_node", "This is already your receiving node. Kept bonds can go to it without adding it as a destination.");
  }
  const id = randomId();
  const inserted = tx(ctx.db, () => {
    const dup = ctx.db
      .prepare("SELECT label FROM host_destinations WHERE host_id = ? AND lower(node_pubkey) = lower(?) AND removed_at IS NULL")
      .get(host.id, pubkey) as { label: string } | undefined;
    if (dup) return dup.label;
    ctx.db
      .prepare(
        `INSERT INTO host_destinations (id, host_id, label, node_rpc_url, node_pubkey, node_token_enc, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      // context.ts opens a receiving node's token with exactly this associated data.
      .run(id, host.id, input.label, input.rpcUrl.trim(), pubkey, input.token ? ctx.box.seal(input.token, `host-token:${host.id}`) : null, ctx.clock.now());
    audit(ctx, `host:${host.id}`, "destination", id, "added", { pubkey });
    return null;
  });
  if (inserted !== null) throw new HttpError(409, "already_added", `This node is already one of your destinations (${inserted}).`);
  const saved = await refreshDestinationChannel(ctx, getDestination(ctx, id)!, { force: true });
  return { result: { ...outcome.result, hubChannelReady: !!saved.hub_channel_outpoint }, destination: (await listDestinationDtos(ctx, getHost(ctx, host.id), { only: id }))[0] ?? null };
}

/** Soft removal: refused while holds on it are live or an open event still sends kept bonds there. */
export function removeDestination(ctx: Ctx, host: HostRow, id: string): void {
  const outcome = tx(ctx.db, (): string | null => {
    const d = getDestination(ctx, id);
    if (!d || d.host_id !== host.id || d.removed_at !== null) return "not_found";
    if (liveDestinationHolds(ctx, id) > 0) return "live_holds";
    const open = ctx.db.prepare("SELECT COUNT(*) AS n FROM events WHERE destination_id = ? AND status IN ('draft', 'published')").get(id) as { n: number };
    if (open.n > 0) return `events:${open.n}`;
    ctx.db.prepare("UPDATE host_destinations SET removed_at = ? WHERE id = ?").run(ctx.clock.now(), id);
    ctx.db.prepare("UPDATE hosts SET default_destination_id = NULL WHERE id = ? AND default_destination_id = ?").run(host.id, id);
    audit(ctx, `host:${host.id}`, "destination", id, "removed", {});
    return null;
  });
  if (outcome === "not_found") throw new HttpError(404, "not_found", "Destination not found.");
  if (outcome === "live_holds") throw new HttpError(409, "live_holds", "Guests' holds are still live on this node. You can remove it once they are released or settled.");
  if (outcome?.startsWith("events:")) {
    const n = Number(outcome.slice(7));
    throw new HttpError(409, "in_use", `${n === 1 ? "An open event sends" : `${n} open events send`} kept bonds here. Choose another destination for ${n === 1 ? "it" : "them"} first.`);
  }
}

/** The destination preselected for new events. Existing events and holds are not touched. */
export function setDefaultDestination(ctx: Ctx, host: HostRow, id: string | null): HostRow {
  if (id !== null) requireUsableDestination(ctx, host, id);
  ctx.db.prepare("UPDATE hosts SET default_destination_id = ? WHERE id = ?").run(id, host.id);
  audit(ctx, `host:${host.id}`, "host", host.id, "default_destination", { destination: id });
  return getHost(ctx, host.id);
}

function getHost(ctx: Pick<Ctx, "db">, id: string): HostRow {
  return ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(id) as HostRow;
}

// ---------- status for the console ----------

interface Reach {
  at: number;
  ok: boolean;
}
const reachCache = new WeakMap<Ctx["fiber"], Map<string, Reach>>();
const REACH_TTL_MS = 15_000;
const REACH_TIMEOUT_MS = 4_000;

/** node_info on the destination, cached so polling the console never fans out RPCs. */
async function reachable(ctx: Ctx, host: HostRow, d: HostDestinationRow): Promise<boolean> {
  let cache = reachCache.get(ctx.fiber);
  if (!cache) {
    cache = new Map();
    reachCache.set(ctx.fiber, cache);
  }
  const hit = cache.get(d.id);
  if (hit && Date.now() - hit.at < REACH_TTL_MS) return hit.ok;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ok = await Promise.race([
    ctx.fiber
      .receiverFor(hostWithDestination(ctx, host, d.id), "host")
      .nodeInfo()
      .then((info) => info.pubkey?.toLowerCase() === d.node_pubkey.toLowerCase()),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), REACH_TIMEOUT_MS);
    }),
  ]).catch(() => false);
  clearTimeout(timer);
  cache.set(d.id, { at: Date.now(), ok });
  return ok;
}

export async function listDestinationDtos(ctx: Ctx, host: HostRow, opts: { only?: string } = {}): Promise<DestinationDto[]> {
  const rows = activeDestinations(ctx, host.id).filter((d) => !opts.only || d.id === opts.only);
  return Promise.all(
    rows.map(async (row) => {
      const d = await refreshDestinationChannel(ctx, row);
      const eventsUsing = (
        ctx.db.prepare("SELECT COUNT(*) AS n FROM events WHERE destination_id = ? AND status IN ('draft', 'published')").get(d.id) as { n: number }
      ).n;
      return {
        id: d.id,
        label: d.label,
        nodeRpcUrl: d.node_rpc_url,
        nodePubkey: d.node_pubkey,
        hubChannelReady: !!d.hub_channel_outpoint,
        reachable: await reachable(ctx, host, d),
        liveHolds: liveDestinationHolds(ctx, d.id),
        eventsUsing,
        isDefault: host.default_destination_id === d.id,
        createdAt: d.created_at,
      };
    }),
  );
}
