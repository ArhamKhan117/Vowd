// POST /api/host/node/demo (alias of /api/host/demo-node): use Vowd's demo host node (labelled "host's node runs on Vowd's server").
import { hostDto, requireHostSession } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { useDemoNode } from "@/lib/server/services/host-nodes";

export const POST = handle(async (req: Request) => {
  const ctx = getContext();
  const s = requireHostSession(ctx, req);
  const { result, host } = await useDemoNode(ctx, s.host);
  return json({ ...result, host: hostDto(host, s.csrfToken) });
});
