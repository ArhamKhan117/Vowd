// GET /api/host/me: the signed-in host (with the CSRF token for mutations).
// PATCH /api/host/me {name}: sets the name shown on event pages.
import { hostDto, requireHostSession, updateHostName, updateHostSchema } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { refreshHubChannel } from "@/lib/server/services/host-nodes";

export const GET = handle(async (req: Request) => {
  const ctx = getContext();
  const s = requireHostSession(ctx, req);
  // While Vowd's channel to the host's node is still opening, each poll re-checks it (throttled).
  const host = await refreshHubChannel(ctx, s.host);
  return json(hostDto(host, s.csrfToken));
});

export const PATCH = handle(async (req: Request) => {
  const ctx = getContext();
  const s = requireHostSession(ctx, req);
  const { name } = await readJson(req, updateHostSchema);
  return json(hostDto(updateHostName(ctx, s.host, name), s.csrfToken));
});
