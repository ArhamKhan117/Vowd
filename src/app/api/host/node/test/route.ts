// POST /api/host/node/test {rpcUrl, token}: the same connection test, nothing saved.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { connectNodeSchema, rateLimitNodeTests, testNodeConnection } from "@/lib/server/services/host-nodes";

export const POST = handle(async (req: Request) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const input = await readJson(req, connectNodeSchema);
  rateLimitNodeTests(ctx, host);
  return json((await testNodeConnection(ctx, host, input)).result);
});
