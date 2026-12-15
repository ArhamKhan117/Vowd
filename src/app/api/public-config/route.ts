// GET /api/public-config -> what this deployment does, for pages served apart from the backend
// (labels that depend on configuration, such as whether email is actually delivered, and the
// network switcher).
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import type { PublicConfigDto } from "@/lib/shared/api";
import { networkOf } from "@/lib/shared/network";

export const GET = handle(async () => {
  const ctx = getContext();
  const here = networkOf(ctx.config.FIBER_MODE);
  const body: PublicConfigDto = {
    fiberMode: ctx.config.FIBER_MODE,
    emailDelivery: ctx.config.MAIL_PROVIDER === "dev" ? "dev_mailbox" : "live",
    networks: ctx.config.networkLinks.map((l) => ({ ...l, current: l.network === here })),
    paused: ctx.config.limits.paused,
    inviteOnly: ctx.config.limits.inviteOnly,
    ...(ctx.config.stablecoin
      ? {
          stablecoin: {
            id: ctx.config.stablecoin.id,
            symbol: ctx.config.stablecoin.symbol,
            name: ctx.config.stablecoin.name,
            decimals: ctx.config.stablecoin.decimals,
            maxBond: ctx.config.GUEST_CHANNEL_STABLECOIN,
            ...(ctx.config.stablecoin.standInFor ? { standInFor: ctx.config.stablecoin.standInFor } : {}),
          },
        }
      : {}),
  };
  return json(body);
});
