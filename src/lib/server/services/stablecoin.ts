// Stablecoin bonds: what an event's bond is paid in, what a guest's stablecoin channel and gift
// hold, and whether Vowd's hub can carry the deployment's stablecoin. The asset registry itself is
// src/lib/shared/assets.ts; settlement, cancel, guard and reconcile do not depend on the asset.
import { ASSETS, isAssetId, parseAmount, sameScript, toRpcScript, type AssetId, type AssetInfo } from "@/lib/shared/assets";
import { ckbToShannons } from "@/lib/shared/units";
import type { Ctx } from "../context";
import type { EventRow, HostRow } from "../db/rows";
import { channelAsset } from "../fiber/node";
import { channelStateName } from "../fiber/types";
import { HttpError } from "../http";
import { hostForEvent } from "./destinations";

/** What an event's bond is paid in. */
export function eventAsset(event: Pick<EventRow, "bond_asset">): AssetInfo {
  return isAssetId(event.bond_asset) ? ASSETS[event.bond_asset] : ASSETS.ckb;
}

/** Base units a guest's stablecoin channel holds (the stablecoin in a gift, the largest bond). */
export function stablecoinChannelUnits(ctx: Pick<Ctx, "config">, asset: AssetInfo): bigint {
  return parseAmount(asset, ctx.config.GUEST_CHANNEL_STABLECOIN);
}

/** Extra public-event fields for a stablecoin event (none for CKB, so CKB payloads are unchanged). */
export function stablecoinEventFields(ctx: Pick<Ctx, "config">, event: Pick<EventRow, "bond_asset">): { bondAsset?: AssetId; guestChannelStablecoin?: string } {
  const asset = eventAsset(event);
  if (asset.id === "ckb") return {};
  return { bondAsset: asset.id, guestChannelStablecoin: stablecoinChannelUnits(ctx, asset).toString() };
}

/** The assets a host may pick for a new event on this deployment: CKB, plus the stablecoin when enabled. */
export function bondAssetChoices(ctx: Pick<Ctx, "config">): AssetInfo[] {
  return ctx.config.stablecoin ? [ASSETS.ckb, ctx.config.stablecoin] : [ASSETS.ckb];
}

/**
 * Validates a bond for an asset: CKB is unchanged; a stablecoin bond must be the deployment's
 * stablecoin and fit in a guest's stablecoin channel. Returns the bond in base units.
 */
export function stablecoinBondUnits(ctx: Pick<Ctx, "config">, assetId: AssetId, amount: number): bigint {
  const asset = ASSETS[assetId];
  if (assetId !== "ckb" && ctx.config.stablecoin?.id !== assetId) {
    throw new HttpError(400, "invalid", `bondAsset: ${asset.symbol} bonds are not available here`);
  }
  let units: bigint;
  try {
    units = parseAmount(asset, amount);
  } catch (err) {
    throw new HttpError(400, "invalid", `bond: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (units <= 0n) throw new HttpError(400, "invalid", "bond: must be more than zero");
  if (assetId !== "ckb" && units > stablecoinChannelUnits(ctx, asset)) {
    throw new HttpError(400, "invalid", `bond: at most ${ctx.config.GUEST_CHANNEL_STABLECOIN} ${asset.symbol} (a guest's ${asset.symbol} channel holds that much)`);
  }
  return units;
}

/** The gift a wallet gets for its first bond in `asset`: CKB alone, or a little CKB plus the stablecoin. */
export function giftFor(ctx: Pick<Ctx, "config">, asset: AssetInfo): { ckb: bigint; udt: { asset: AssetInfo; amount: bigint } | null } {
  if (asset.id === "ckb") return { ckb: ckbToShannons(ctx.config.GUEST_GIFT_CKB), udt: null };
  return { ckb: ckbToShannons(ctx.config.GUEST_GIFT_STABLECOIN_CKB), udt: { asset, amount: stablecoinChannelUnits(ctx, asset) } };
}

/** True when the hub's node_info lists the asset in its UDT whitelist (CKB is always carried). */
export function hubCarries(nodeInfo: { udt_cfg_infos?: unknown }, asset: AssetInfo): boolean {
  if (!asset.udt) return true;
  const list = Array.isArray(nodeInfo.udt_cfg_infos) ? (nodeInfo.udt_cfg_infos as { script?: unknown }[]) : [];
  const want = toRpcScript(asset.udt.script);
  return list.some((u) => {
    const sc = u.script as { args?: unknown } | undefined;
    if (!sc || typeof sc.args !== "string") return false;
    // fnn reports the whitelist's args as written in its config, which may be an anchored pattern.
    return sameScript({ ...sc, args: sc.args.replace(/^\^/, "").replace(/\$$/, "") }, want);
  });
}

/**
 * Before a stablecoin event is published: the deployment offers that stablecoin, Vowd's hub
 * carries it, and (when holds go to a receiving node) the hub has a ready channel of it there.
 */
export async function assertStablecoinRoute(ctx: Ctx, host: HostRow, ev: EventRow): Promise<void> {
  const asset = eventAsset(ev);
  if (asset.id === "ckb") return;
  if (ctx.config.stablecoin?.id !== asset.id) throw new HttpError(409, "stablecoin_off", `${asset.symbol} bonds are not available here. Choose CKB.`);
  let info: Awaited<ReturnType<typeof ctx.fiber.hub.nodeInfo>>;
  try {
    info = await ctx.fiber.hub.nodeInfo();
  } catch {
    throw new HttpError(503, "hub_unavailable", "Vowd's hub did not answer. Try again in a minute.");
  }
  if (!hubCarries(info, asset)) throw new HttpError(409, "stablecoin_unavailable", `Vowd's hub does not carry ${asset.symbol} yet. Choose CKB for now.`);
  const receiving = hostForEvent(ctx, ev, host);
  // Fallback mode (the hub receives and forwards kept bonds by CKB keysend) carries CKB only.
  if (!ev.destination_id && receiving.mode !== "host_node") {
    throw new HttpError(409, "stablecoin_needs_node", `${asset.symbol} bonds need a receiving node (your own or Vowd's demo node). Fallback mode carries CKB only.`);
  }
  const pubkey = receiving.node_pubkey;
  const channels = pubkey ? await ctx.fiber.hub.listChannels(pubkey).catch(() => []) : [];
  const ready = channels.some((c) => channelStateName(c.state) === "ChannelReady" && channelAsset(c) === asset.id);
  if (!ready) {
    throw new HttpError(409, "stablecoin_channel_pending", `Vowd's hub has no ${asset.symbol} channel to the receiving node yet. Publish once it is open, or choose CKB.`);
  }
}
