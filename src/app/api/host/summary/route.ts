// GET /api/host/summary -> every non-draft event's dashboard, for the console's overview, events
// list and attendance log in one request.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { hostSummary } from "@/lib/server/services/dashboard";

export const GET = handle(async (req: Request) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  return json(await hostSummary(ctx, host));
});
