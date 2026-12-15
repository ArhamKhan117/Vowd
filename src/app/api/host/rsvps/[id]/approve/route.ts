// POST /api/host/rsvps/:id/approve: the host approves a guest's request; the seat is confirmed.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { approveRequest } from "@/lib/server/services/approvals";

type Params = { params: Promise<{ id: string }> };

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  return json(approveRequest(ctx, host, (await params).id));
});
