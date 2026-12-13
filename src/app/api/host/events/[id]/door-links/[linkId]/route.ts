// DELETE /api/host/events/:id/door-links/:linkId: turns a door link off.
import { revokeDoorLink } from "@/lib/server/auth/door";
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { requireOwnedEvent } from "@/lib/server/services/events";

type Params = { params: Promise<{ id: string; linkId: string }> };

export const DELETE = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const { id, linkId } = await params;
  return json(revokeDoorLink(ctx, host, requireOwnedEvent(ctx, host, id), linkId));
});
