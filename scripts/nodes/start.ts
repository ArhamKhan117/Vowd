// Starts Vowd's own fnn processes (hub, host) in the background and records their PIDs.
// Only ever touches processes whose PID file lives under .fiber/; never kills anything else.
// Usage: npm run nodes:start [-- hub|host]
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FNN_BIN, NODES, isRunning, loadEnv, nodeDir, pidFile, readPid, rpc, type NodeSpec } from "./lib";

async function waitForRpc(spec: NodeSpec, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const token = spec.biscuit ? process.env.HOST_NODE_TOKEN : undefined;
  while (Date.now() < deadline) {
    try {
      await rpc(spec.rpcPort, "node_info", [], token);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error(`${spec.name}: RPC on ${spec.rpcPort} did not come up; see .fiber/${spec.name}/fnn.log`);
}

async function start(spec: NodeSpec): Promise<void> {
  const existing = readPid(spec.name);
  if (existing && isRunning(existing)) {
    console.log(`${spec.name}: already running (pid ${existing})`);
    return;
  }
  const dir = nodeDir(spec.name);
  if (!existsSync(path.join(dir, "config.yml"))) throw new Error(`${spec.name}: run npm run nodes:setup first`);
  if (!process.env.FIBER_SECRET_KEY_PASSWORD) throw new Error("FIBER_SECRET_KEY_PASSWORD missing from .env");
  const log = openSync(path.join(dir, "fnn.log"), "a");
  const child = spawn(FNN_BIN, ["-c", path.join(dir, "config.yml"), "-d", dir], {
    detached: true,
    stdio: ["ignore", log, log],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      FIBER_SECRET_KEY_PASSWORD: process.env.FIBER_SECRET_KEY_PASSWORD,
      RUST_LOG: process.env.FNN_RUST_LOG ?? "info",
    } as unknown as NodeJS.ProcessEnv,
  });
  closeSync(log);
  if (!child.pid) throw new Error(`${spec.name}: failed to spawn fnn`);
  writeFileSync(pidFile(spec.name), String(child.pid));
  child.unref();
  await waitForRpc(spec);
  console.log(`${spec.name}: started (pid ${child.pid}), P2P/WS ${spec.p2pPort}, RPC ${spec.rpcPort}`);
}

async function main(): Promise<void> {
  loadEnv();
  const only = process.argv[2] as NodeSpec["name"] | undefined;
  for (const spec of Object.values(NODES)) {
    if (only && spec.name !== only) continue;
    await start(spec);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
