// POST /api/host/fallback: Vowd's hub receives the holds (custodial for forfeits, labelled).
import { hostDto, requireHostSession } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { useFallback } from "@/lib/server/services/host-nodes";

export const POST = handle(async (req: Request) => {
  const ctx = getContext();
  const s = requireHostSession(ctx, req);
  return json({ ok: true, host: hostDto(useFallback(ctx, s.host), s.csrfToken) });
});
