// DELETE /api/host/destinations/:id: removes a destination (refused while holds on it are live
// or an open event sends kept bonds there). Holds created on it keep resolving on it.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { removeDestination } from "@/lib/server/services/destinations";

type Params = { params: Promise<{ id: string }> };

export const DELETE = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  removeDestination(ctx, host, (await params).id);
  return json({ ok: true });
});
