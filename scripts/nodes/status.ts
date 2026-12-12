// Prints the state of Vowd's own nodes: process, node_info, channels with pending TLCs, and
// on-chain balances. Usage: npm run nodes:status
import { ccc } from "@ckb-ccc/core";
import { readFileSync } from "node:fs";
import path from "node:path";
import { CKB_RPC_URL, NODES, fmtCkb, isRunning, loadEnv, nodeDir, readPid, rpc } from "./lib";

interface Channel {
  channel_id: string;
  pubkey: string;
  state: string | { state_name: string };
  local_balance: string;
  remote_balance: string;
  pending_tlcs: { status: unknown }[];
  is_public: boolean;
}

async function main(): Promise<void> {
  loadEnv();
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
  for (const spec of Object.values(NODES)) {
    const pid = readPid(spec.name);
    const token = spec.biscuit ? process.env.HOST_NODE_TOKEN : undefined;
    let detail: string;
    let answers = false;
    try {
      const info = await rpc<{ pubkey: string; version: string; peers_count: string; channel_count: string }>(spec.rpcPort, "node_info", [], token);
      detail = `  ${info.version} pubkey ${info.pubkey} peers ${Number(info.peers_count)} channels ${Number(info.channel_count)}`;
      answers = true;
    } catch (e) {
      detail = `  node_info failed: ${(e as Error).message}`;
    }
    // Under systemd there is no fnn.pid: a node whose RPC answers is running.
    const state = pid && isRunning(pid) ? `running (pid ${pid})` : answers ? "running (RPC answers; no pid file, e.g. systemd)" : "NOT RUNNING";
    console.log(`\n${spec.name}: ${state}`);
    console.log(detail);
    const address = readFileSync(path.join(nodeDir(spec.name), "address.txt"), "utf8").trim();
    const { script } = await ccc.Address.fromString(address, client);
    console.log(`  on-chain ${fmtCkb(await client.getBalanceSingle(script))} at ${address}`);
    if (spec.biscuit) continue; // the host token cannot list channels; the hub shows the same channel
    try {
      const { channels } = await rpc<{ channels: Channel[] }>(spec.rpcPort, "list_channels", [{}]);
      for (const c of channels) {
        const state = typeof c.state === "string" ? c.state : c.state.state_name;
        console.log(`  channel ${c.channel_id.slice(0, 12)} peer ${c.pubkey.slice(0, 12)} ${state} local ${fmtCkb(c.local_balance)} remote ${fmtCkb(c.remote_balance)} live holds ${c.pending_tlcs.filter((t) => !/Remove/.test(JSON.stringify(t.status))).length}${c.is_public ? " PUBLIC" : ""}`);
      }
    } catch (e) {
      console.log(`  list_channels failed: ${(e as Error).message}`);
    }
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
