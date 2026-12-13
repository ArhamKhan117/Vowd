// POST /api/host/events/:id/cancel: releases every hold (nothing moves) and tells every guest.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { cancelEvent, hostEventDto, requireOwnedEvent } from "@/lib/server/services/events";

type Params = { params: Promise<{ id: string }> };

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  const { event, holds } = await cancelEvent(ctx, host, ev);
  return json({ ...(await hostEventDto(ctx, event, host)), cancelledHolds: holds });
});
