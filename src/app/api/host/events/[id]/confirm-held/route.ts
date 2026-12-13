// POST /api/host/events/:id/confirm-held: the host confirms the event took place.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { confirmHeld, hostEventDto, requireOwnedEvent } from "@/lib/server/services/events";

type Params = { params: Promise<{ id: string }> };

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  return json(await hostEventDto(ctx, confirmHeld(ctx, host, ev), host));
});
