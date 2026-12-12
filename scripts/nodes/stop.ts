// Stops Vowd's own fnn processes, refusing while any hold is still pending on a channel,
// because hold-TLC crash recovery is not hardened in fnn v0.10.1 (upstream PR 1831).
// Usage: npm run nodes:stop [-- hub|host] [--force]
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { NODES, isRunning, loadEnv, pidFile, readPid, rpc, type NodeSpec } from "./lib";

interface Channel {
  pending_tlcs?: { status: unknown }[];
}

const live = (c: Channel) => (c.pending_tlcs ?? []).filter((t) => !/Remove/.test(JSON.stringify(t.status))).length;

/** Live holds on a node's channels. Resolved TLCs linger as "RemoveAckConfirmed" and do not count. */
async function pendingTlcs(spec: NodeSpec): Promise<number> {
  if (!spec.biscuit) {
    const res = await rpc<{ channels: Channel[] }>(spec.rpcPort, "list_channels", [{}]);
    return res.channels.reduce((n, c) => n + live(c), 0);
  }
  // The host token cannot read channels, so count the same TLCs on the hub's side of the
  // hub-to-host channel. If either node cannot answer, refuse rather than guess zero.
  const info = await rpc<{ pubkey: string }>(spec.rpcPort, "node_info", [], process.env.HOST_NODE_TOKEN);
  const res = await rpc<{ channels: Channel[] }>(NODES.hub.rpcPort, "list_channels", [{ pubkey: info.pubkey }]);
  return res.channels.reduce((n, c) => n + live(c), 0);
}

async function stop(spec: NodeSpec, force: boolean): Promise<void> {
  const pid = readPid(spec.name);
  if (!pid || !isRunning(pid)) {
    console.log(`${spec.name}: not running`);
    rmSync(pidFile(spec.name), { force: true });
    return;
  }
  // Make sure the PID is still our fnn and not a recycled PID belonging to someone else.
  const cmd = execFileSync("ps", ["-o", "command=", "-p", String(pid)]).toString();
  if (!cmd.includes(".fiber/bin/fnn")) {
    console.log(`${spec.name}: pid ${pid} is not our fnn (${cmd.trim()}); leaving it alone`);
    rmSync(pidFile(spec.name), { force: true });
    return;
  }
  const pending = await pendingTlcs(spec).catch((e: Error) => {
    if (force) return 0;
    throw new Error(`${spec.name}: cannot count live holds (${e.message}); refusing to stop without --force`);
  });
  if (pending > 0 && !force) {
    throw new Error(`${spec.name}: ${pending} pending TLC(s); refusing to stop (use --force only if you accept the risk)`);
  }
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 30 && isRunning(pid); i++) await new Promise((r) => setTimeout(r, 1000));
  if (isRunning(pid)) throw new Error(`${spec.name}: pid ${pid} still running after 30 s`);
  rmSync(pidFile(spec.name), { force: true });
  console.log(`${spec.name}: stopped`);
}

async function main(): Promise<void> {
  loadEnv();
  const force = process.argv.includes("--force");
  const only = process.argv.slice(2).find((a) => !a.startsWith("--")) as NodeSpec["name"] | undefined;
  for (const spec of Object.values(NODES)) {
    if (only && spec.name !== only) continue;
    await stop(spec, force);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
