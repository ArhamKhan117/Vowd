// GET /api/hub-info -> {pubkey, multiaddr}: the address a browser Fiber node dials for Vowd's hub.
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const GET = handle(async () => {
  const ctx = getContext();
  const pubkey = await ctx.fiber.hubPubkey();
  const { nodeIdToPeerId } = await import("@fiber-pay/sdk");
  return json({ pubkey, multiaddr: `${ctx.config.HUB_PUBLIC_MULTIADDR}/p2p/${await nodeIdToPeerId(pubkey)}` });
});
