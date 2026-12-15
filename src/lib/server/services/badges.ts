// Attendance badges: a checked-in guest may ask for an on-chain badge for the event, a Spore (DOB)
// minted into their own wallet's CKB address by the worker (jobs/badges.ts) and paid for by the
// treasury. Nothing is minted without the guest's tap, because a badge links their wallet to the
// event publicly. The on-chain content names the event, its date, the host's display name and the
// event's attendance log, never the guest.
//
// Who qualifies: an RSVP that was checked in, on time or after the doors closed (admitted late).
// Both were at the event, and Vowd's own "showed up" count treats them the same; a late arrival's
// kept bond is about money, the badge is about attendance. One badge per RSVP.
import type { BadgeDto, PublicBadgesDto } from "@/lib/shared/api";
import { NETWORKS, networkOf, isAddressOn, type Network } from "@/lib/shared/network";
import { DAY_MS, MINUTE_MS, ckbToShannons } from "@/lib/shared/units";
import { audit } from "../audit";
import type { Config } from "../config";
import type { Ctx } from "../context";
import { randomId } from "../crypto";
import { tx } from "../db";
import type { EventRow, RsvpRow } from "../db/rows";
import { HttpError, rateLimit, requireRsvp } from "../http";

export type BadgeState = "requested" | "pending" | "minted" | "failed";

export interface BadgeRow {
  id: string;
  rsvp_id: string;
  event_id: string;
  network: string;
  to_address: string;
  state: BadgeState;
  spore_id: string | null;
  tx_hash: string | null;
  capacity_shannons: string | null;
  attempts: number;
  last_error: string | null;
  requested_at: number;
  minted_at: number | null;
  updated_at: number;
}

export interface BadgeClusterRow {
  event_id: string;
  network: string;
  state: "wanted" | "pending" | "live" | "failed";
  cluster_id: string | null;
  type_hash: string | null;
  tx_hash: string | null;
  capacity_shannons: string | null;
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

/** RSVP states that may collect a badge: checked in on time, or admitted after the doors closed. */
export const BADGE_RSVP_STATES: readonly RsvpRow["state"][] = ["checked_in", "admitted_late"];

export const BADGES_OFF = "Attendance badges are switched off on this site.";
export const BADGE_NO_WALLET = "This ticket has no wallet to receive a badge.";
export const BADGE_LIMIT_DAY = "Vowd has given out all the badges it can for today. Please try again tomorrow.";
export const BADGE_LIMIT_EVENT = "This event has given out all the badges it can.";
export const BADGE_PAUSED = "Badges are paused for now. Please try again later.";
export const BADGE_NOT_ATTENDED = "Only guests who were checked in can collect a badge.";
export const BADGE_NOT_OFFERED = "The host does not offer badges for this event.";
export const BADGE_BUDGET = "Vowd has given out all the badges its budget allows. Thank you for coming.";

/**
 * Treasury CKB counted for a badge or a collection until its minted cell's capacity is known: a
 * little above what the cells take (a badge about 280 CKB, a collection with a long title more).
 */
export const BADGE_CAPACITY_ESTIMATE = 300n * 100_000_000n;
export const CLUSTER_CAPACITY_ESTIMATE = 600n * 100_000_000n;

/** Badges are on unless switched off; on mainnet (real CKB) they need an explicit "on". */
export function badgesEnabled(config: Pick<Config, "VOWD_BADGES" | "FIBER_MODE">): boolean {
  if (config.VOWD_BADGES) return config.VOWD_BADGES === "on";
  return config.FIBER_MODE !== "mainnet";
}

export function badgeNetwork(config: Pick<Config, "FIBER_MODE">): Network {
  return networkOf(config.FIBER_MODE);
}

export function isSimulated(config: Pick<Config, "FIBER_MODE">): boolean {
  return config.FIBER_MODE === "sim";
}

/** The host's per-event switch. Badges already asked for are still minted when it is turned off. */
export function setOfferBadges(ctx: Pick<Ctx, "db">, eventId: string, offer: boolean): void {
  ctx.db.prepare("UPDATE events SET offer_badges = ? WHERE id = ?").run(offer ? 1 : 0, eventId);
}

// ---------- on-chain content ----------

export const CLUSTER_NAME_MAX = 80;

/** The event's date (YYYY-MM-DD) in its own time zone. */
export function eventDate(ev: Pick<EventRow, "starts_at" | "timezone">): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: ev.timezone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ev.starts_at);
  } catch {
    return new Date(ev.starts_at).toISOString().slice(0, 10);
  }
}

export function logUrl(config: Pick<Config, "VOWD_PUBLIC_URL">, slug: string): string {
  return `${config.VOWD_PUBLIC_URL.replace(/\/$/, "")}/log/${encodeURIComponent(slug)}`;
}

/**
 * The event's Spore cluster: an explorer shows it as the badge collection. Its name and description
 * carry the event's public facts once, so each badge stays small.
 */
export function clusterContent(
  config: Pick<Config, "VOWD_PUBLIC_URL">,
  ev: Pick<EventRow, "title" | "slug" | "starts_at" | "timezone">,
  hostName: string,
): { name: string; description: string } {
  const title = ev.title.trim();
  const name = `Vowd attendance: ${title}`;
  const host = hostName.trim();
  return {
    name: name.length > CLUSTER_NAME_MAX ? `${name.slice(0, CLUSTER_NAME_MAX - 3)}...` : name,
    // A host without a display name is left out rather than shown as an empty string.
    description: JSON.stringify({ app: "vowd", event: title, date: eventDate(ev), ...(host ? { host } : {}), log: logUrl(config, ev.slug) }),
  };
}

/** One badge: the event's log reference and date. The cluster it belongs to names the event. */
export function sporeContent(ev: Pick<EventRow, "slug" | "starts_at" | "timezone">): string {
  return JSON.stringify({ vowd: "attendance", event: ev.slug, date: eventDate(ev) });
}

export const SPORE_CONTENT_TYPE = "application/json";

// ---------- explorer links ----------

export function explorerTxUrl(network: Network, txHash: string): string {
  return `${NETWORKS[network].explorerUrl}/transaction/${txHash}`;
}

/** The badge's own page on the CKB explorer (a DOB in its collection). */
export function explorerBadgeUrl(network: Network, clusterTypeHash: string, sporeId: string): string {
  return `${NETWORKS[network].explorerUrl}/dob-info/${clusterTypeHash}/${sporeId}`;
}

export function explorerCollectionUrl(network: Network, clusterTypeHash: string): string {
  return `${NETWORKS[network].explorerUrl}/dob-collections/${clusterTypeHash}`;
}

// ---------- reads ----------

export function getBadgeByRsvp(ctx: Pick<Ctx, "db">, rsvpId: string): BadgeRow | undefined {
  return ctx.db.prepare("SELECT * FROM badges WHERE rsvp_id = ?").get(rsvpId) as BadgeRow | undefined;
}

export function getCluster(ctx: Pick<Ctx, "db">, eventId: string): BadgeClusterRow | undefined {
  return ctx.db.prepare("SELECT * FROM badge_clusters WHERE event_id = ?").get(eventId) as BadgeClusterRow | undefined;
}

function walletAddress(ctx: Pick<Ctx, "db">, rsvp: Pick<RsvpRow, "guest_node_id">): string | null {
  if (!rsvp.guest_node_id) return null;
  const row = ctx.db.prepare("SELECT ckb_address FROM guest_nodes WHERE id = ?").get(rsvp.guest_node_id) as { ckb_address: string } | undefined;
  return row?.ckb_address || null;
}

/** Badges given out (or on their way) in the last 24 hours, across every event. */
function countToday(ctx: Pick<Ctx, "db" | "clock">): number {
  return (
    ctx.db.prepare("SELECT COUNT(*) AS n FROM badges WHERE state != 'failed' AND requested_at > ?").get(ctx.clock.now() - DAY_MS) as { n: number }
  ).n;
}

function countEvent(ctx: Pick<Ctx, "db">, eventId: string): number {
  return (ctx.db.prepare("SELECT COUNT(*) AS n FROM badges WHERE state != 'failed' AND event_id = ?").get(eventId) as { n: number }).n;
}

/** Treasury CKB badges have taken or are about to take: their cells (estimated until built) and fees. */
export function badgeSpend(ctx: Pick<Ctx, "db">): bigint {
  const sum = (sql: string, estimate: bigint) =>
    (ctx.db.prepare(sql).all() as { c: string | null }[]).reduce((t, r) => t + (r.c === null ? estimate : BigInt(r.c)), 0n);
  const fees = (ctx.db.prepare("SELECT fee_shannons AS c FROM badge_txs WHERE state != 'abandoned'").all() as { c: string }[]).reduce((t, r) => t + BigInt(r.c), 0n);
  return (
    sum("SELECT capacity_shannons AS c FROM badges WHERE state != 'failed'", BADGE_CAPACITY_ESTIMATE) +
    sum("SELECT capacity_shannons AS c FROM badge_clusters WHERE state != 'failed'", CLUSTER_CAPACITY_ESTIMATE) +
    fees
  );
}

/** True when one more badge (and its event's collection, if the event has none yet) would pass VOWD_BADGE_BUDGET_CKB. */
function overBadgeBudget(ctx: Pick<Ctx, "db" | "config">, eventId: string): boolean {
  const budget = ctx.config.VOWD_BADGE_BUDGET_CKB;
  if (budget <= 0) return false;
  const cluster = getCluster(ctx, eventId);
  const next = BADGE_CAPACITY_ESTIMATE + (!cluster || cluster.state === "failed" ? CLUSTER_CAPACITY_ESTIMATE : 0n);
  return badgeSpend(ctx) + next > ckbToShannons(budget);
}

function treasuryLow(ctx: Pick<Ctx, "db">): boolean {
  const row = ctx.db.prepare("SELECT value FROM system_state WHERE key = 'treasury_low'").get() as { value: string } | undefined;
  return row?.value === "1";
}

/** Why a new badge cannot be collected right now, or null when it can. */
function refusal(ctx: Pick<Ctx, "db" | "clock" | "config">, rsvp: RsvpRow, ev: EventRow): { code: string; status: number; message: string } | null {
  if (!badgesEnabled(ctx.config)) return { status: 403, code: "badges_off", message: BADGES_OFF };
  if (ev.offer_badges === 0) return { status: 403, code: "badges_off", message: BADGE_NOT_OFFERED };
  if (!BADGE_RSVP_STATES.includes(rsvp.state)) return { status: 409, code: "not_attended", message: BADGE_NOT_ATTENDED };
  const address = walletAddress(ctx, rsvp);
  if (!address || (!isSimulated(ctx.config) && !isAddressOn(ctx.config.FIBER_MODE, address))) {
    return { status: 409, code: "no_wallet", message: BADGE_NO_WALLET };
  }
  if (ctx.config.limits.paused || treasuryLow(ctx)) return { status: 503, code: "badges_paused", message: BADGE_PAUSED };
  if (countEvent(ctx, ev.id) >= ctx.config.BADGES_PER_EVENT) return { status: 429, code: "badge_limit", message: BADGE_LIMIT_EVENT };
  if (countToday(ctx) >= ctx.config.BADGES_PER_DAY) return { status: 429, code: "badge_limit", message: BADGE_LIMIT_DAY };
  if (overBadgeBudget(ctx, ev.id)) return { status: 429, code: "badge_limit", message: BADGE_BUDGET };
  return null;
}

/** The ticket's badge section, or null when there is nothing to show (not offered, not attended). */
export function badgeDto(ctx: Pick<Ctx, "db" | "clock" | "config">, rsvp: RsvpRow, ev: EventRow): BadgeDto | null {
  const existing = getBadgeByRsvp(ctx, rsvp.id);
  const network = badgeNetwork(ctx.config);
  const simulated = isSimulated(ctx.config);
  const base = {
    network,
    simulated,
    sporeId: null,
    txHash: null,
    explorerUrl: null,
    txUrl: null,
    logUrl: `/log/${encodeURIComponent(ev.slug)}#badges`,
    mintedAt: null,
    note: null,
  } satisfies Partial<BadgeDto>;
  if (existing) {
    const state: BadgeDto["state"] = existing.state === "minted" ? "minted" : existing.state === "failed" ? "failed" : "collecting";
    const cluster = getCluster(ctx, ev.id);
    const onChain = !simulated && !!existing.tx_hash && !existing.tx_hash.startsWith("sim-");
    return {
      ...base,
      state,
      sporeId: existing.state === "minted" ? existing.spore_id : null,
      txHash: existing.state === "minted" ? existing.tx_hash : null,
      explorerUrl:
        existing.state === "minted" && onChain && cluster?.type_hash && existing.spore_id ? explorerBadgeUrl(network, cluster.type_hash, existing.spore_id) : null,
      txUrl: existing.state === "minted" && onChain && existing.tx_hash ? explorerTxUrl(network, existing.tx_hash) : null,
      mintedAt: existing.minted_at,
      note: existing.state === "failed" ? "The badge could not be minted. Vowd has been alerted." : null,
    };
  }
  if (!badgesEnabled(ctx.config) || ev.offer_badges === 0 || !BADGE_RSVP_STATES.includes(rsvp.state)) return null;
  const why = refusal(ctx, rsvp, ev);
  return why ? { ...base, state: "unavailable", note: why.message } : { ...base, state: "available" };
}

// ---------- the guest's tap ----------

/**
 * POST /api/rsvps/:id/badge. Records the guest's request; the worker mints it. A second tap
 * returns the same badge. The badge goes to the wallet this RSVP was held from.
 */
export function requestBadge(ctx: Pick<Ctx, "db" | "clock" | "config">, req: Request, rsvpId: string): BadgeRow {
  const rsvp = requireRsvp(ctx, req, rsvpId);
  rateLimit(ctx, `badge:rsvp:${rsvp.id}`, 10, 10 * MINUTE_MS);
  const network = badgeNetwork(ctx.config);
  return tx(ctx.db, () => {
    const existing = getBadgeByRsvp(ctx, rsvp.id);
    if (existing) return existing;
    const fresh = ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(rsvp.id) as RsvpRow;
    const ev = ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(fresh.event_id) as EventRow;
    const why = refusal(ctx, fresh, ev);
    if (why) throw new HttpError(why.status, why.code, why.message);
    const now = ctx.clock.now();
    const id = randomId();
    const address = walletAddress(ctx, fresh) as string;
    ctx.db
      .prepare(
        `INSERT INTO badges (id, rsvp_id, event_id, network, to_address, state, requested_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'requested', ?, ?)`,
      )
      .run(id, fresh.id, ev.id, network, address, now, now);
    ctx.db
      .prepare(
        `INSERT INTO badge_clusters (event_id, network, state, created_at, updated_at) VALUES (?, ?, 'wanted', ?, ?)
         ON CONFLICT(event_id) DO NOTHING`,
      )
      .run(ev.id, network, now, now);
    audit(ctx, `guest:${fresh.id}`, "badge", id, "requested", { event_id: ev.id, network });
    return getBadgeByRsvp(ctx, fresh.id) as BadgeRow;
  });
}

// ---------- public ----------

/** Minted badges of an event for its public attendance log: badge ids and transactions, no wallets. */
export function publicBadges(ctx: Pick<Ctx, "db" | "config">, ev: Pick<EventRow, "id" | "offer_badges">): PublicBadgesDto | null {
  const cluster = getCluster(ctx, ev.id);
  if (!cluster && (!badgesEnabled(ctx.config) || ev.offer_badges === 0)) return null;
  const network = (cluster?.network as Network | undefined) ?? badgeNetwork(ctx.config);
  const simulated = isSimulated(ctx.config) || !!cluster?.tx_hash?.startsWith("sim-");
  const rows = ctx.db
    .prepare("SELECT spore_id, tx_hash, minted_at FROM badges WHERE event_id = ? AND state = 'minted' ORDER BY minted_at, id")
    .all(ev.id) as { spore_id: string; tx_hash: string; minted_at: number }[];
  const typeHash = cluster?.state === "live" ? cluster.type_hash : null;
  return {
    network,
    simulated,
    clusterId: cluster?.state === "live" ? cluster.cluster_id : null,
    collectionUrl: typeHash && !simulated ? explorerCollectionUrl(network, typeHash) : null,
    items: rows.map((r) => ({
      sporeId: r.spore_id,
      txHash: r.tx_hash,
      mintedAt: r.minted_at,
      explorerUrl: typeHash && !simulated ? explorerBadgeUrl(network, typeHash, r.spore_id) : null,
      txUrl: simulated ? null : explorerTxUrl(network, r.tx_hash),
    })),
  };
}
