// GET /api/host/destinations: the host's named receiving nodes for kept bonds, with status.
// POST /api/host/destinations {label, rpcUrl, token}: runs the same connection test as the host's
// own node and saves the destination if it passes.
// PATCH /api/host/destinations {destinationId}: the destination preselected for new events (null
// for the host's own node); existing events and holds are not touched.
import { hostDto, requireHostSession } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { addDestination, defaultDestinationSchema, destinationInputSchema, listDestinationDtos, setDefaultDestination } from "@/lib/server/services/destinations";

export const GET = handle(async (req: Request) => {
  const ctx = getContext();
  const s = requireHostSession(ctx, req);
  return json({ destinations: await listDestinationDtos(ctx, s.host), defaultDestinationId: s.host.default_destination_id ?? null });
});

export const POST = handle(async (req: Request) => {
  const ctx = getContext();
  const s = requireHostSession(ctx, req);
  const input = await readJson(req, destinationInputSchema);
  return json(await addDestination(ctx, s.host, input));
});

export const PATCH = handle(async (req: Request) => {
  const ctx = getContext();
  const s = requireHostSession(ctx, req);
  const { destinationId } = await readJson(req, defaultDestinationSchema);
  return json({ host: hostDto(setDefaultDestination(ctx, s.host, destinationId), s.csrfToken) });
});
