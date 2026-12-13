// POST /api/host/node {rpcUrl, token}: tests the host's node and saves it if the test passes.
import { hostDto, requireHostSession } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { connectNode, connectNodeSchema } from "@/lib/server/services/host-nodes";

export const POST = handle(async (req: Request) => {
  const ctx = getContext();
  const s = requireHostSession(ctx, req);
  const input = await readJson(req, connectNodeSchema);
  const { result, host } = await connectNode(ctx, s.host, input);
  return json({ ...result, host: hostDto(host, s.csrfToken) });
});
