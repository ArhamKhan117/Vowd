// GET /api/host/events: the host's events. POST: create a draft event.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { createEvent, eventInputSchema, hostEventDto, listHostEvents } from "@/lib/server/services/events";

export const GET = handle(async (req: Request) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  return json(await listHostEvents(ctx, host));
});

export const POST = handle(async (req: Request) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const input = await readJson(req, eventInputSchema);
  return json(await hostEventDto(ctx, createEvent(ctx, host, input), host), { status: 201 });
});
