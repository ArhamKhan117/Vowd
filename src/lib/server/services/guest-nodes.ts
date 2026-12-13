// Guest wallet onboarding: the browser registers its Fiber node, Vowd's treasury gifts test CKB
// (the worker sends it), and the page reports its channel to the hub. A browser that already has
// a funded wallet links it to the same guest's next RSVP with no new gift.
//
// Gifts are bounded three ways, because the email and device id a guest sends are their own
// choice: one per guest and per browser a day, at most capacity + 10 per event a day, and
// GUEST_GIFTS_PER_DAY across the whole treasury. Only a guest holding a seat gets one.
import { z } from "zod";
import type { GuestNodeDto } from "@/lib/shared/api";
import { DAY_MS, MINUTE_MS, ckbToShannons } from "@/lib/shared/units";
import { isAddressOn, networkInfo } from "@/lib/shared/network";
import { assertGiftBudget, assertNotPaused } from "./network-limits";
import { audit } from "../audit";
import type { Ctx } from "../context";
import { randomId, safeEqual, sha256Hex } from "../crypto";
import { tx } from "../db";
import type { GuestNodeRow, RsvpRow } from "../db/rows";
import { HttpError, RSVP_SECRET_HEADER, clientIp, rateLimit, readJson, requireRsvp } from "../http";
import { systemFlag } from "./tickets";
import { forceCloseLostChannel } from "./wallet-recovery";
import { eventAsset, giftFor } from "./stablecoin";
import { isAssetId, parseAmount, type AssetInfo } from "@/lib/shared/assets";

export const SETUP_BUSY_MESSAGE = "Setup is busy, try again in a few minutes.";

/** States in which a wallet already has (or is getting) its gift: link it, never gift again. */
const LINKABLE: readonly GuestNodeRow["state"][] = ["new", "funding", "funded", "channel_opening", "ready"];
/** A new gift is only for a guest who holds a seat; a waitlisted guest is funded once they claim one. */
const GIFTABLE_RSVP: readonly RsvpRow["state"][] = ["reserved", "locking", "requested"];
/** Gifts an event may draw per day beyond its capacity (re-holds, a guest switching browsers). */
export const EVENT_GIFT_SLACK = 10;

export function getGuestNodeRow(ctx: Pick<Ctx, "db">, id: string): GuestNodeRow | undefined {
  return ctx.db.prepare("SELECT * FROM guest_nodes WHERE id = ?").get(id) as GuestNodeRow | undefined;
}

export function guestNodeDto(ctx: Pick<Ctx, "db" | "config">, node: GuestNodeRow): GuestNodeDto {
  const transfer = ctx.db
    .prepare("SELECT amount_shannons, tx_hash FROM treasury_transfers WHERE guest_node_id = ? ORDER BY created_at DESC LIMIT 1")
    .get(node.id) as { amount_shannons: string; tx_hash: string | null } | undefined;
  return {
    id: node.id,
    state: node.state,
    nodePubkey: node.node_pubkey,
    ckbAddress: node.ckb_address,
    giftShannons: transfer?.amount_shannons ?? String(ckbToShannons(ctx.config.GUEST_GIFT_CKB)),
    fundingTxHash: node.funding_tx_hash ?? transfer?.tx_hash ?? null,
    fundedAt: node.funded_at,
    channelId: node.channel_id,
    readyAt: node.ready_at,
    mockedFunding: true,
    ...stablecoinGiftDto(ctx, node.id),
    recoveringSince:
      (ctx.db.prepare("SELECT MIN(close_requested_at) AS t FROM channel_recoveries WHERE guest_node_id = ? AND paid_out_at IS NULL").get(node.id) as { t: number | null }).t ?? null,
  };
}

function stablecoinGiftDto(ctx: Pick<Ctx, "db">, nodeId: string): Pick<GuestNodeDto, "stablecoinGift"> {
  const t = ctx.db
    .prepare("SELECT udt_asset, udt_amount, state, tx_hash FROM treasury_transfers WHERE guest_node_id = ? AND udt_asset IS NOT NULL ORDER BY created_at DESC LIMIT 1")
    .get(nodeId) as { udt_asset: string; udt_amount: string; state: "pending" | "sent" | "committed" | "failed"; tx_hash: string | null } | undefined;
  if (!t || !isAssetId(t.udt_asset)) return {};
  return { stablecoinGift: { asset: t.udt_asset, amount: t.udt_amount, state: t.state, txHash: t.tx_hash } };
}

/** The device id the browser sent with its RSVP (gates one treasury gift per device per day). */
export function deviceIdForRsvp(ctx: Pick<Ctx, "db">, rsvpId: string): string {
  const row = ctx.db.prepare("SELECT device_id FROM rsvps WHERE id = ?").get(rsvpId) as { device_id: string } | undefined;
  return row?.device_id ?? "";
}

/** True when this guest (by guest id) or this browser (by device id) already has a ready wallet. */
export function hasReadyWallet(ctx: Pick<Ctx, "db">, guestId: string | null, deviceId: string): boolean {
  const row = ctx.db
    .prepare("SELECT 1 FROM guest_nodes WHERE state = 'ready' AND ((guest_id IS NOT NULL AND guest_id = ?) OR (device_id != '' AND device_id = ?)) LIMIT 1")
    .get(guestId ?? "", deviceId);
  return row !== undefined;
}

const giftLimitPerGuest = (words: string) =>
  `${words[0]!.toUpperCase()}${words.slice(1)} from Vowd is limited to one new wallet per person and per browser each day. Open your ticket in the browser you used before, or try again tomorrow.`;
const giftLimitEvent = (words: string) => `This event has given out all the ${words} it can for new wallets today. Please try again tomorrow.`;
const giftLimitDaily = (words: string) => `Vowd has given out all the ${words} it can for today. Please try again tomorrow.`;

function countGifts(ctx: Pick<Ctx, "db">, where: string, ...args: (string | number)[]): number {
  return (
    ctx.db
      .prepare(
        `SELECT COUNT(DISTINCT t.id) AS n FROM treasury_transfers t JOIN guest_nodes n ON n.id = t.guest_node_id
         WHERE t.state != 'failed' AND t.created_at > ? AND ${where}`,
      )
      .get(...args) as { n: number }
  ).n;
}

/** Throws 429 gift_limit when a new gift would pass any of the daily limits. */
function assertGiftAllowed(ctx: Pick<Ctx, "db" | "config">, rsvp: RsvpRow, deviceId: string, now: number): void {
  assertNotPaused(ctx);
  const words = networkInfo(ctx.config.FIBER_MODE).assetWords;
  const since = now - DAY_MS;
  const byGuest = countGifts(ctx, "n.guest_id = ?", since, rsvp.guest_id);
  const byDevice = deviceId ? countGifts(ctx, "n.device_id = ?", since, deviceId) : 0;
  if (byGuest > 0 || byDevice > 0) throw new HttpError(429, "gift_limit", giftLimitPerGuest(words));
  const event = ctx.db.prepare("SELECT capacity FROM events WHERE id = ?").get(rsvp.event_id) as { capacity: number };
  const byEvent = countGifts(
    ctx,
    "EXISTS (SELECT 1 FROM rsvps r WHERE r.guest_node_id = t.guest_node_id AND r.event_id = ?)",
    since,
    rsvp.event_id,
  );
  if (byEvent >= event.capacity + EVENT_GIFT_SLACK) throw new HttpError(429, "gift_limit", giftLimitEvent(words));
  if (countGifts(ctx, "1 = 1", since) >= ctx.config.GUEST_GIFTS_PER_DAY) throw new HttpError(429, "gift_limit", giftLimitDaily(words));
  // The CKB budget is checked in insertGift, against the CKB this gift really carries.
}

// Stored without 0x, as fnn reports node pubkeys, so one wallet is never registered twice.
const pubkeySchema = z
  .string()
  .trim()
  .transform((s) => s.toLowerCase().replace(/^0x/, ""))
  .pipe(z.string().regex(/^0[23][0-9a-f]{64}$/, "must be a 33-byte compressed public key (hex)"));

const registerSchema = z.object({
  rsvpId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  nodePubkey: pubkeySchema,
  ckbAddress: z.string().trim().min(10).max(200),
  proof: z.object({ rsvpId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), rsvpSecret: z.string().min(16).max(128) }).optional(),
});

/** True when `proof` is an RSVP of this browser that this wallet was registered with. */
function provesWallet(ctx: Pick<Ctx, "db">, node: GuestNodeRow, proof: { rsvpId: string; rsvpSecret: string } | undefined): boolean {
  if (!proof) return false;
  const prior = ctx.db.prepare("SELECT secret_hash, guest_node_id FROM rsvps WHERE id = ?").get(proof.rsvpId) as
    | { secret_hash: string; guest_node_id: string | null }
    | undefined;
  return !!prior && prior.guest_node_id === node.id && safeEqual(sha256Hex(proof.rsvpSecret), prior.secret_hash);
}

function assertAddress(ctx: Pick<Ctx, "config">, address: string): void {
  // The simulator's wallet has no chain address; on a real network the gift must go to an address of that network.
  if (ctx.config.FIBER_MODE === "sim") return;
  const net = networkInfo(ctx.config.FIBER_MODE);
  if (!isAddressOn(ctx.config.FIBER_MODE, address)) throw new HttpError(400, "invalid", `ckbAddress: must be a CKB ${net.label.toLowerCase()} address (${net.addressPrefix}...)`);
}

/** POST /api/guest-nodes */
export async function registerGuestNode(ctx: Ctx, req: Request): Promise<GuestNodeDto> {
  const body = await readJson(req, registerSchema);
  const rsvp = requireRsvp(ctx, req, body.rsvpId);
  rateLimit(ctx, `guest-node:rsvp:${rsvp.id}`, 10, 10 * MINUTE_MS);
  rateLimit(ctx, `guest-node:ip:${clientIp(req, ctx.config)}`, 30, 10 * MINUTE_MS);
  assertAddress(ctx, body.ckbAddress);
  const sim = ctx.config.FIBER_MODE === "sim";
  const actor = `guest:${rsvp.id}` as const;

  const nodeId = tx(ctx.db, (): string => {
    const now = ctx.clock.now();
    const existing = ctx.db.prepare("SELECT * FROM guest_nodes WHERE node_pubkey = ?").get(body.nodePubkey) as GuestNodeRow | undefined;
    // A pubkey alone proves nothing (the browser node cannot sign for its key yet), so an existing
    // wallet is only ever linked to, or re-registered by, the guest it belongs to.
    if (existing && existing.guest_id !== rsvp.guest_id && !provesWallet(ctx, existing, body.proof)) {
      throw new HttpError(
        409,
        "wallet_taken",
        "This browser's wallet already belongs to a ticket booked with another email. Book with that email, or hold this seat from a different browser.",
      );
    }
    if (existing && LINKABLE.includes(existing.state)) {
      ctx.db.prepare("UPDATE rsvps SET guest_node_id = ?, version = version + 1, updated_at = ? WHERE id = ?").run(existing.id, now, rsvp.id);
      audit(ctx, actor, "guest_node", existing.id, "linked", { rsvp: rsvp.id });
      // A wallet funded for one asset gets a one-time top-up for its first bond in the other.
      if (!sim && GIFTABLE_RSVP.includes(rsvp.state)) topUpForAsset(ctx, existing.id, rsvpAsset(ctx, rsvp), actor, now);
      return existing.id;
    }

    if (!GIFTABLE_RSVP.includes(rsvp.state)) {
      throw new HttpError(409, "no_seat", "Your wallet is set up once you have a seat.");
    }
    const deviceId = deviceIdForRsvp(ctx, rsvp.id);
    const asset = rsvpAsset(ctx, rsvp);
    if (!sim) {
      if (systemFlag(ctx, "treasury_low")) throw new HttpError(503, "setup_busy", SETUP_BUSY_MESSAGE);
      if (asset.udt && systemFlag(ctx, "treasury_udt_low")) throw new HttpError(503, "setup_busy", SETUP_BUSY_MESSAGE);
      assertGiftAllowed(ctx, rsvp, deviceId, now);
    }

    // The simulator's payers start with a channel and a balance, so a sim wallet is ready at once.
    const state: GuestNodeRow["state"] = sim ? "ready" : "funding";
    const id = existing?.id ?? randomId();
    if (existing) {
      ctx.db
        .prepare(
          `UPDATE guest_nodes SET guest_id = ?, ckb_address = ?, state = ?, funded_at = ?, ready_at = ?, device_id = ?,
             channel_id = NULL, channel_outpoint = NULL, updated_at = ? WHERE id = ?`,
        )
        .run(rsvp.guest_id, body.ckbAddress, state, sim ? now : null, sim ? now : null, deviceId, now, id);
    } else {
      ctx.db
        .prepare(
          `INSERT INTO guest_nodes (id, guest_id, node_pubkey, ckb_address, state, funded_at, ready_at, device_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, rsvp.guest_id, body.nodePubkey, body.ckbAddress, state, sim ? now : null, sim ? now : null, deviceId, now, now);
    }
    if (!sim) insertGift(ctx, id, asset, now);
    ctx.db.prepare("UPDATE rsvps SET guest_node_id = ?, version = version + 1, updated_at = ? WHERE id = ?").run(id, now, rsvp.id);
    audit(ctx, actor, "guest_node", id, existing ? "re_registered" : "registered", { rsvp: rsvp.id, gift: !sim });
    return id;
  });
  const node = getGuestNodeRow(ctx, nodeId);
  if (!node) throw new Error("guest node vanished");
  return guestNodeDto(ctx, node);
}

/**
 * Auth for /api/guest-nodes/[id]/**: the RSVP secret must belong to an RSVP linked to this
 * wallet (or to the same guest). The secret is 256 bits, so looking it up by its hash is safe.
 */
export function requireGuestNode(ctx: Pick<Ctx, "db">, req: Request, nodeId: string): { node: GuestNodeRow; rsvp: RsvpRow } {
  const secret = req.headers.get(RSVP_SECRET_HEADER) ?? "";
  const node = getGuestNodeRow(ctx, nodeId);
  const rsvp = secret ? (ctx.db.prepare("SELECT * FROM rsvps WHERE secret_hash = ?").get(sha256Hex(secret)) as RsvpRow | undefined) : undefined;
  if (!node || !rsvp || !(rsvp.guest_node_id === node.id || (node.guest_id !== null && node.guest_id === rsvp.guest_id))) {
    throw new HttpError(404, "not_found", "Wallet not found");
  }
  return { node, rsvp };
}

const channelSchema = z.object({
  // "lost": a wallet rebuilt from its passkey has no record of its old channel (wallet-recovery.ts).
  state: z.enum(["opening", "ready", "failed", "closed", "lost"]),
  channelId: z.string().regex(/^0x[0-9a-f]{64}$/).optional(),
  channelOutpoint: z.string().max(300).optional(),
  detail: z.string().max(500).optional(),
});

/** POST /api/guest-nodes/[id]/channel: what the browser node reports about its hub channel. */
export async function reportChannel(ctx: Ctx, req: Request, nodeId: string): Promise<GuestNodeDto> {
  const { node, rsvp } = requireGuestNode(ctx, req, nodeId);
  rateLimit(ctx, `guest-node:channel:${node.id}`, 60, 10 * MINUTE_MS);
  const body = await readJson(req, channelSchema);
  if (body.state === "lost") {
    await forceCloseLostChannel(ctx, node, `guest:${rsvp.id}`);
    const after = getGuestNodeRow(ctx, node.id);
    if (!after) throw new HttpError(404, "not_found", "Wallet not found");
    return guestNodeDto(ctx, after);
  }
  tx(ctx.db, () => {
    const now = ctx.clock.now();
    const current = getGuestNodeRow(ctx, node.id);
    if (!current) throw new HttpError(404, "not_found", "Wallet not found");
    const set = (patch: Partial<GuestNodeRow>) => {
      const keys = Object.keys(patch);
      ctx.db
        .prepare(`UPDATE guest_nodes SET ${keys.map((k) => `${k} = @${k}`).join(", ")}, updated_at = @__now WHERE id = @__id`)
        .run({ ...patch, __now: now, __id: current.id });
    };
    const channel = {
      ...(body.channelId ? { channel_id: body.channelId } : {}),
      ...(body.channelOutpoint ? { channel_outpoint: body.channelOutpoint } : {}),
    };
    switch (body.state) {
      case "opening":
        // Never step back from ready: a stale report must not hide a working wallet.
        if (current.state !== "ready") set({ state: "channel_opening", funded_at: current.funded_at ?? now, ...channel });
        break;
      case "ready":
        set({ state: "ready", ready_at: current.ready_at ?? now, funded_at: current.funded_at ?? now, ...channel });
        break;
      case "failed":
        // The funds are still in the wallet; the page retries the channel.
        if (current.state === "channel_opening") set({ state: "funded" });
        break;
      case "closed":
        set({ state: "closed" });
        break;
    }
    audit(ctx, `guest:${rsvp.id}`, "guest_node", current.id, "channel_reported", {
      state: body.state,
      channel_id: body.channelId ?? null,
      detail: body.detail?.slice(0, 200) ?? null,
    });
  });
  const fresh = getGuestNodeRow(ctx, node.id);
  if (!fresh) throw new HttpError(404, "not_found", "Wallet not found");
  return guestNodeDto(ctx, fresh);
}

// ---------- gifts per asset ----------

/** What the RSVP's event bond is paid in. */
function rsvpAsset(ctx: Pick<Ctx, "db">, rsvp: RsvpRow): AssetInfo {
  return eventAsset(ctx.db.prepare("SELECT bond_asset FROM events WHERE id = ?").get(rsvp.event_id) as { bond_asset: string });
}

/** True when the wallet already got (or is getting) its gift for `asset`. */
export function hasGiftFor(ctx: Pick<Ctx, "db">, nodeId: string, asset: AssetInfo): boolean {
  const row = asset.udt
    ? ctx.db.prepare("SELECT 1 FROM treasury_transfers WHERE guest_node_id = ? AND state != 'failed' AND udt_asset = ? LIMIT 1").get(nodeId, asset.id)
    : ctx.db.prepare("SELECT 1 FROM treasury_transfers WHERE guest_node_id = ? AND state != 'failed' AND udt_asset IS NULL LIMIT 1").get(nodeId);
  return row !== undefined;
}

/** Queues the treasury gift for `asset`: CKB alone, or a little CKB plus the stablecoin (giftFor). */
function insertGift(ctx: Pick<Ctx, "db" | "config">, nodeId: string, asset: AssetInfo, now: number): void {
  const gift = giftFor(ctx, asset);
  // The amount actually gifted: GUEST_GIFT_CKB, or GUEST_GIFT_STABLECOIN_CKB next to a stablecoin.
  assertGiftBudget(ctx, gift.ckb);
  if (gift.udt) assertStablecoinBudget(ctx, gift.udt.asset, gift.udt.amount);
  ctx.db
    .prepare(
      "INSERT INTO treasury_transfers (id, guest_node_id, amount_shannons, udt_asset, udt_amount, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
    )
    .run(randomId(), nodeId, String(gift.ckb), gift.udt?.asset.id ?? null, gift.udt ? String(gift.udt.amount) : null, now, now);
}

/**
 * A wallet linked to an RSVP whose bond is in an asset it was never given (a CKB wallet's first
 * stablecoin bond, or the reverse) gets that gift once. Bounded by the daily total and the budget;
 * refused while the treasury is low on either asset.
 */
function topUpForAsset(ctx: Pick<Ctx, "db" | "config" | "clock">, nodeId: string, asset: AssetInfo, actor: `guest:${string}`, now: number): void {
  if (hasGiftFor(ctx, nodeId, asset)) return;
  // Wallets from before stablecoin bonds have CKB gifts; only a stablecoin-first wallet needs CKB.
  if (!asset.udt && !ctx.db.prepare("SELECT 1 FROM treasury_transfers WHERE guest_node_id = ? AND state != 'failed' LIMIT 1").get(nodeId)) return;
  assertNotPaused(ctx);
  if (systemFlag(ctx, "treasury_low") || (asset.udt && systemFlag(ctx, "treasury_udt_low"))) throw new HttpError(503, "setup_busy", SETUP_BUSY_MESSAGE);
  const words = networkInfo(ctx.config.FIBER_MODE).assetWords;
  if (countGifts(ctx, "1 = 1", now - DAY_MS) >= ctx.config.GUEST_GIFTS_PER_DAY) throw new HttpError(429, "gift_limit", giftLimitDaily(words));
  insertGift(ctx, nodeId, asset, now);
  audit(ctx, actor, "guest_node", nodeId, "top_up", { asset: asset.id });
}

/** Throws 429 gift_limit when a stablecoin gift would pass VOWD_STABLECOIN_GIFT_BUDGET (0: no total). */
function assertStablecoinBudget(ctx: Pick<Ctx, "db" | "config">, asset: AssetInfo, amount: bigint): void {
  if (ctx.config.VOWD_STABLECOIN_GIFT_BUDGET <= 0) return;
  const rows = ctx.db.prepare("SELECT udt_amount FROM treasury_transfers WHERE udt_asset = ? AND state != 'failed'").all(asset.id) as { udt_amount: string | null }[];
  const given = rows.reduce((sum, r) => sum + BigInt(r.udt_amount ?? "0"), 0n);
  if (given + amount > parseAmount(asset, ctx.config.VOWD_STABLECOIN_GIFT_BUDGET)) {
    throw new HttpError(429, "gift_limit", `Vowd has given out all the ${asset.symbol} in its sponsored budget. Please try again later.`);
  }
}
