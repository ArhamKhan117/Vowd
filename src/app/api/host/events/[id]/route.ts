// GET /api/host/events/:id and PATCH (time changes on a published event go through /move).
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { eventPatchSchema, hostEventDto, requireOwnedEvent, updateEvent } from "@/lib/server/services/events";

type Params = { params: Promise<{ id: string }> };

export const GET = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  return json(await hostEventDto(ctx, ev, host));
});

export const PATCH = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  const patch = await readJson(req, eventPatchSchema);
  return json(await hostEventDto(ctx, await updateEvent(ctx, host, ev, patch), host));
});
