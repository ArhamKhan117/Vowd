// POST /api/host/events/:id/series-publish: publishes every draft in the event's series.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { requireOwnedEvent } from "@/lib/server/services/events";
import { publishSeries } from "@/lib/server/services/series";

type Params = { params: Promise<{ id: string }> };

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  return json(await publishSeries(ctx, host, ev));
});
