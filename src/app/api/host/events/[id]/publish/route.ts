// POST /api/host/events/:id/publish
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { hostEventDto, publishEvent, requireOwnedEvent } from "@/lib/server/services/events";

type Params = { params: Promise<{ id: string }> };

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  return json(await hostEventDto(ctx, await publishEvent(ctx, host, ev), host));
});
