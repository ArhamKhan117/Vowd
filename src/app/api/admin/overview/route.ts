// GET /api/admin/overview: node health, channels, treasury, alarms, reconciliation, audit.
import { requireAdmin } from "@/lib/server/auth/admin";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { adminOverview } from "@/lib/server/services/admin";

export const GET = handle(async (req: Request) => {
  const ctx = getContext();
  requireAdmin(ctx, req);
  return json(await adminOverview(ctx));
});
