// Wallet recovery after a guest's browser data is cleared.
//
// A guest's wallet keys come from their passkey (WebAuthn PRF) and a random salt the browser keeps
// next to the channel state. The passkey survives a cleared browser (it lives in the platform's
// password manager); the salt and the channel state do not. So:
// 1. Each wallet backs up its salt here, by passkey credential id. The salt is not secret: the
//    keys also need the passkey itself, which never leaves the guest's device.
// 2. A browser with no wallet finds the guest's Vowd passkey, fetches its salt and rebuilds the
//    same wallet (same node key, same CKB address).
// 3. The rebuilt node has no record of its old channel, so it asks Vowd's hub to close that
//    channel on chain (forceCloseLostChannel). Only the restored node, connected to the hub, can
//    ask; never while a hold is live on it.
// 4. Vowd's watchtower, which holds that channel's settlement data, settles the guest's share after
//    Fiber's delay (at least one epoch, about four hours), and the worker forwards it to the
//    wallet's own address (jobs/watchtower-payouts.ts).
import { z } from "zod";
import type { Ctx } from "../context";
import { audit } from "../audit";
import type { GuestNodeRow } from "../db/rows";
import { tx } from "../db";
import { channelStateName } from "../fiber/types";
import { isLiveTlc, outpointString } from "../fiber/node";
import { HttpError, clientIp, rateLimit, readJson } from "../http";
import { LIVE_HOLD_STATES } from "./holds";

const MINUTE_MS = 60_000;
const CREDENTIAL_ID = /^[A-Za-z0-9_-]{16,400}$/;
const SALT = /^[A-Za-z0-9_-]{40,64}$/;

const saltSchema = z.object({ credentialId: z.string().regex(CREDENTIAL_ID), salt: z.string().regex(SALT) });

/** POST /api/wallet-salts: backs up a passkey wallet's salt (first write wins). */
export async function saveWalletSalt(ctx: Ctx, req: Request): Promise<{ ok: true }> {
  rateLimit(ctx, `wallet-salt:ip:${clientIp(req, ctx.config)}`, 20, 10 * MINUTE_MS);
  const body = await readJson(req, saltSchema);
  const existing = ctx.db.prepare("SELECT salt FROM wallet_salts WHERE credential_id = ?").get(body.credentialId) as { salt: string } | undefined;
  if (existing && existing.salt !== body.salt) throw new HttpError(409, "salt_exists", "This passkey's backup is already stored.");
  if (!existing) ctx.db.prepare("INSERT INTO wallet_salts (credential_id, salt, created_at) VALUES (?, ?, ?)").run(body.credentialId, body.salt, ctx.clock.now());
  return { ok: true };
}

/** GET /api/wallet-salts/[credentialId]: the salt to rebuild that passkey's wallet. */
export function getWalletSalt(ctx: Ctx, req: Request, credentialId: string): { salt: string } {
  rateLimit(ctx, `wallet-salt-get:ip:${clientIp(req, ctx.config)}`, 30, 10 * MINUTE_MS);
  if (!CREDENTIAL_ID.test(credentialId)) throw new HttpError(404, "not_found", "No wallet backup for this passkey.");
  const row = ctx.db.prepare("SELECT salt FROM wallet_salts WHERE credential_id = ?").get(credentialId) as { salt: string } | undefined;
  if (!row) throw new HttpError(404, "not_found", "No wallet backup for this passkey.");
  return { salt: row.salt };
}

export const LOST_CHANNEL_HOLD_LIVE =
  "A hold is still live on your old channel. It resolves on its own; once it has, your wallet can bring its money back.";

/**
 * The restored node reports that its old channel is gone from this browser: Vowd's hub closes every
 * open hub channel with that node on chain. Refused unless the node is connected to the hub right
 * now (only the holder of the node key can be) and no hold is live on it.
 */
export async function forceCloseLostChannel(ctx: Ctx, node: GuestNodeRow, actor: `guest:${string}`): Promise<{ closed: string[] }> {
  rateLimit(ctx, `lost-channel:${node.id}`, 5, 60 * MINUTE_MS);
  const live = ctx.db
    .prepare(
      `SELECT COUNT(*) AS n FROM holds h JOIN rsvps r ON r.id = h.rsvp_id
       WHERE r.guest_node_id = ? AND h.state IN (${LIVE_HOLD_STATES.map(() => "?").join(",")})`,
    )
    .get(node.id, ...LIVE_HOLD_STATES) as { n: number };
  if (live.n > 0) throw new HttpError(409, "hold_live", LOST_CHANNEL_HOLD_LIVE);

  const closed: string[] = [];
  if (ctx.fiber.mode !== "sim") {
    const peers = await ctx.fiber.hub.listPeers();
    if (!peers.includes(node.node_pubkey)) throw new HttpError(409, "not_connected", "Your wallet is not connected to Vowd's hub yet. Try again in a moment.");
    const channels = (await ctx.fiber.hub.listChannels(node.node_pubkey)).filter((c) => !/Closed|ShuttingDown/.test(channelStateName(c.state)));
    if (channels.some((c) => (c.pending_tlcs ?? []).some((t) => isLiveTlc(t.status)))) throw new HttpError(409, "hold_live", LOST_CHANNEL_HOLD_LIVE);
    for (const c of channels) {
      const known = ctx.db.prepare("SELECT 1 FROM channel_recoveries WHERE channel_id = ?").get(c.channel_id);
      if (!known) await ctx.fiber.hub.forceCloseChannel(c.channel_id);
      tx(ctx.db, () => {
        ctx.db
          .prepare("INSERT OR IGNORE INTO channel_recoveries (channel_id, guest_node_id, channel_outpoint, close_requested_at) VALUES (?, ?, ?, ?)")
          .run(c.channel_id, node.id, outpointString(c.channel_outpoint), ctx.clock.now());
      });
      closed.push(c.channel_id);
    }
  }
  tx(ctx.db, () => {
    ctx.db.prepare("UPDATE guest_nodes SET state = 'closed', channel_id = NULL, channel_outpoint = NULL, updated_at = ? WHERE id = ?").run(ctx.clock.now(), node.id);
    audit(ctx, actor, "guest_node", node.id, "lost_channel_closed", { channels: closed });
  });
  return { closed };
}
