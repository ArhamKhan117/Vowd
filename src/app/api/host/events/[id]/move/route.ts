// POST /api/host/events/:id/move {startsAt, endsAt}: keeps holds that still cover the new time,
// releases the rest and asks those guests to re-hold.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { hostEventDto, moveEvent, moveEventSchema, requireOwnedEvent } from "@/lib/server/services/events";

type Params = { params: Promise<{ id: string }> };

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  const to = await readJson(req, moveEventSchema);
  const { event, kept, rehold } = await moveEvent(ctx, host, ev, to);
  return json({ ...(await hostEventDto(ctx, event, host)), moved: { kept, rehold } });
});
