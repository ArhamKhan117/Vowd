import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { requestBadge } from "@/lib/server/services/badges";
import { buildTicket } from "@/lib/server/services/tickets";

/** The guest asks for their attendance badge (opt-in); the worker mints it. Returns the ticket. */
export const POST = handle(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const ctx = getContext();
  requestBadge(ctx, req, id);
  return json(buildTicket(ctx, id));
});
