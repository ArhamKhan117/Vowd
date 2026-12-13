// Public event data for the RSVP page: terms, the seat counter and what the guest's browser node
// needs to reach Vowd's hub. Drafts are invisible; nothing personal is exposed.
import { nodeIdToPeerId } from "@fiber-pay/sdk";
import { z } from "zod";
import type { PublicEventDto } from "@/lib/shared/api";
import { lockWindowOpensAt } from "@/lib/shared/timing";
import type { Ctx } from "../context";
import type { EventRow, HostRow } from "../db/rows";
import { HttpError, clientIp, rateLimit, readJson } from "../http";
import { keptBondGoesTo } from "./destinations";
import { guestsPreview } from "./guest-names";
import { termsDto } from "./terms";
import { quorumDto } from "./quorum";
import { seatsTaken, waitlistCount } from "./waitlist";
import { stablecoinEventFields } from "./stablecoin";

// Rejects anything that is not a plain slug (path tricks, oversized input) before touching the database.
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const HUB_LOOKUP_TIMEOUT_MS = 3_000;

export interface EventWithHost {
  event: EventRow;
  host: HostRow;
}

/** Loads a non-draft event by slug, or 404. */
export function loadPublicEvent(ctx: Pick<Ctx, "db">, slug: string): EventWithHost {
  const event = SLUG.test(slug)
    ? (ctx.db.prepare("SELECT * FROM events WHERE slug = ?").get(slug) as EventRow | undefined)
    : undefined;
  if (!event || event.status === "draft") throw new HttpError(404, "not_found", "Event not found");
  const host = ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(event.host_id) as HostRow;
  return { event, host };
}

/** Same rule as the lock path: the host's node receives only in host-node mode; a destination is always a node behind the hub. */
export function effectiveReceiver(event: Pick<EventRow, "receiver" | "destination_id">, host: Pick<HostRow, "mode">): "host" | "hub" {
  if (event.receiver === "host" && event.destination_id) return "host";
  return event.receiver === "host" && host.mode === "host_node" ? "host" : "hub";
}

export function receiverLabel(event: Pick<EventRow, "receiver" | "destination_id">, host: Pick<HostRow, "mode" | "is_demo_node">): PublicEventDto["receiverLabel"] {
  if (effectiveReceiver(event, host) === "hub") return "custodial_fallback";
  if (event.destination_id) return "host_node";
  return host.is_demo_node ? "host_node_demo" : "host_node";
}

const peerIds = new Map<string, string>();

/** libp2p peer id (Qm...) of a node, derived from its secp256k1 public key. Cached. */
export async function peerIdFor(pubkey: string): Promise<string> {
  let id = peerIds.get(pubkey);
  if (!id) {
    id = await nodeIdToPeerId(pubkey);
    peerIds.set(pubkey, id);
  }
  return id;
}

export function hubMultiaddrFor(prefix: string, peerId: string): string {
  return `${prefix.trim().replace(/\/p2p\/[^/]+$/, "").replace(/\/+$/, "")}/p2p/${peerId}`;
}

/**
 * The hub's pubkey and dialable multiaddr. If the hub cannot be reached within 3 s the page
 * still renders (empty strings); the guest's setup retries once the hub is back.
 */
export async function hubConnectInfo(ctx: Pick<Ctx, "fiber" | "config">): Promise<{ pubkey: string; multiaddr: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pubkey = await Promise.race([
      ctx.fiber.hubPubkey(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("hub lookup timed out")), HUB_LOOKUP_TIMEOUT_MS);
      }),
    ]);
    return { pubkey, multiaddr: hubMultiaddrFor(ctx.config.HUB_PUBLIC_MULTIADDR, await peerIdFor(pubkey)) };
  } catch (err) {
    console.warn("[vowd] hub pubkey unavailable:", err instanceof Error ? err.message : String(err));
    return { pubkey: "", multiaddr: "" };
  } finally {
    clearTimeout(timer);
  }
}

export async function publicEventDto(ctx: Ctx, slug: string): Promise<PublicEventDto> {
  const { event, host } = loadPublicEvent(ctx, slug);
  const hub = await hubConnectInfo(ctx);
  return {
    id: event.id,
    slug: event.slug,
    title: event.title,
    description: event.description,
    hostName: host.name,
    startsAt: event.starts_at,
    endsAt: event.ends_at,
    timezone: event.timezone,
    kind: event.kind,
    place: event.place,
    capacity: event.capacity,
    seatsHeld: seatsTaken(ctx, event.id),
    waitlistCount: waitlistCount(ctx, event.id),
    bondShannons: event.bond_shannons,
    ...stablecoinEventFields(ctx, event),
    usdLabel: event.usd_label,
    costBasis: event.cost_basis,
    releaseCutoffAt: event.release_cutoff_at,
    graceMinutes: event.grace_minutes,
    commitmentQuestion: event.commitment_question,
    status: event.status,
    holdProfile: event.hold_profile,
    receiver: effectiveReceiver(event, host),
    receiverLabel: receiverLabel(event, host),
    keptBondGoesTo: keptBondGoesTo(ctx, event, host),
    lockWindowOpensAt: lockWindowOpensAt(event.starts_at),
    hubPubkey: hub.pubkey,
    hubMultiaddr: hub.multiaddr,
    ckbRpcUrl: ctx.config.CKB_RPC_URL,
    fiberMode: ctx.config.FIBER_MODE,
    watchtowerUrl: ctx.config.VOWD_WATCHTOWER_URL ?? null,
    inviteOnly: !!event.invite_code,
    guestChannelCkb: ctx.config.GUEST_CHANNEL_CKB,
    serverTime: ctx.clock.now(),
    quorum: quorumDto(ctx, event),
    doorsCloseAt: event.doors_close_at,
    guestsPreview: guestsPreview(ctx, event.id),
    ...termsDto(event),
  };
}

// ---------- funnel ----------

export const FUNNEL_KINDS = ["page_open", "rsvp_start", "setup_done", "lock_done", "release", "check_in"] as const;

const funnelSchema = z.object({
  kind: z.enum(FUNNEL_KINDS),
  /** Anonymous per-tab id generated by the page; never tied to a name or email. */
  session: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  durationMs: z.number().min(0).max(7 * 24 * 3_600_000).transform(Math.round).optional(),
});

export async function recordFunnel(ctx: Ctx, req: Request, slug: string): Promise<{ ok: true }> {
  const { event } = loadPublicEvent(ctx, slug);
  rateLimit(ctx, `funnel:ip:${clientIp(req, ctx.config)}`, 120, 60_000);
  const body = await readJson(req, funnelSchema);
  ctx.db
    .prepare("INSERT INTO funnel_events (event_id, session, kind, at, duration_ms) VALUES (?, ?, ?, ?, ?)")
    .run(event.id, body.session, body.kind, ctx.clock.now(), body.durationMs ?? null);
  return { ok: true };
}
