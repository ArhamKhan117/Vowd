// GET /api/host/events/:id/stream: server-sent `dashboard` events whenever the dashboard changes.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle } from "@/lib/server/http";
import { dashboardStream } from "@/lib/server/services/dashboard";
import { requireOwnedEvent } from "@/lib/server/services/events";

export const dynamic = "force-dynamic";

type Params = { params: Promise<{ id: string }> };

export const GET = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  return dashboardStream(ctx, req, host, ev.id);
});
