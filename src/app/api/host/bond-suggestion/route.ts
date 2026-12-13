// GET /api/host/bond-suggestion?costPerHeadCkb=: the bond, capped at the host's cost per head.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { suggestBond } from "@/lib/server/services/events";

export const GET = handle(async (req: Request) => {
  const ctx = getContext();
  requireHost(ctx, req);
  const raw = new URL(req.url).searchParams.get("costPerHeadCkb");
  const n = raw === null || raw.trim() === "" ? null : Number(raw);
  return json(suggestBond(n));
});
