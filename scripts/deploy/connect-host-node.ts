// Connects Vowd's own receiving node (HOST_NODE_RPC_URL with HOST_NODE_TOKEN from the server's
// .env) as the receiving node of a host account, for Vowd's own events. Run on the server, so the
// node token never leaves it; the host must have signed in once (npm run host-link <email>).
//   npx tsx scripts/deploy/connect-host-node.ts <host email>
import { getContext } from "../../src/lib/server/context";
import { normalizeEmail } from "../../src/lib/server/auth/session";
import { connectNode, getHostRow } from "../../src/lib/server/services/host-nodes";

async function main(): Promise<void> {
  const raw = process.argv[2];
  if (!raw) throw new Error("usage: npx tsx scripts/deploy/connect-host-node.ts <host email>");
  const ctx = getContext("script");
  const { HOST_NODE_RPC_URL, HOST_NODE_TOKEN } = ctx.config;
  if (!HOST_NODE_TOKEN) throw new Error("HOST_NODE_TOKEN is not set in .env");
  const row = ctx.db.prepare("SELECT id FROM hosts WHERE email = ?").get(normalizeEmail(raw)) as { id: string } | undefined;
  if (!row) throw new Error("no host with that email: sign in once first (npm run host-link <email>)");
  const { result, host } = await connectNode(ctx, getHostRow(ctx, row.id), { rpcUrl: HOST_NODE_RPC_URL, token: HOST_NODE_TOKEN });
  if (!result.ok) throw new Error(`node test failed: ${JSON.stringify(result)}`);
  console.log(`connected ${host.node_rpc_url} (${host.node_pubkey}); hub channel ${host.hub_channel_outpoint ?? "not ready"}`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
