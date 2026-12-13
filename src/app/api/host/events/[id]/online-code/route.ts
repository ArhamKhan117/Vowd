// GET /api/host/events/:id/online-code: the rotating on-screen code and joined/stayed counts.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { onlineCodeDto } from "@/lib/server/services/dashboard";
import { requireOwnedEvent } from "@/lib/server/services/events";

type Params = { params: Promise<{ id: string }> };

export const GET = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  return json(onlineCodeDto(ctx, requireOwnedEvent(ctx, host, (await params).id)));
});
