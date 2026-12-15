// POST /api/host/rsvps/:id/waive: the host forgives a late release; its hold is released.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { waiveLateRelease } from "@/lib/server/services/events";

type Params = { params: Promise<{ id: string }> };

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  return json(await waiveLateRelease(ctx, host, (await params).id));
});
