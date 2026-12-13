// GET /api/host/luma/events?eventId=...: events the connected Luma calendar manages (from a day
// ago on), plus the one matching the Vowd event's saved Luma link when there is one.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json, rateLimit } from "@/lib/server/http";
import { requireOwnedEvent } from "@/lib/server/services/events";
import { listLumaEvents } from "@/lib/server/services/luma-sync";

export const GET = handle(async (req: Request) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const eventId = new URL(req.url).searchParams.get("eventId");
  const ev = eventId ? requireOwnedEvent(ctx, host, eventId) : null;
  rateLimit(ctx, `luma-events:${host.id}`, 20, 60_000);
  return json(await listLumaEvents(ctx, host, ev));
});
