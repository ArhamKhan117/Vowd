// POST /api/host/rsvps/:id/decline: the host declines a guest's request; its hold is released.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { declineRequest } from "@/lib/server/services/approvals";

type Params = { params: Promise<{ id: string }> };

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  return json(await declineRequest(ctx, host, (await params).id));
});
