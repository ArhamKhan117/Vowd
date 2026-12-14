// A stablecoin-capable node pair for testnet: "hub-usd" (guests' channels, CKB and stablecoin) and
// "receiver-usd" (holds are paid to it, invoice-only Biscuit token), whitelisting RUSD and Vowd's
// testnet stand-in. Kept apart from NODES (hub, host), whose processes carry live holds.
//
//   npx tsx scripts/nodes/usd-nodes.ts setup            keys, configs, Biscuit token (keys/receiver-usd.token)
//   npx tsx scripts/nodes/usd-nodes.ts start|status
//   npx tsx scripts/nodes/usd-nodes.ts stop [--force]   refuses while a hold is live
//   npx tsx scripts/nodes/usd-nodes.ts env              prints the stack settings (token by file path only)
//
// Ports: hub-usd P2P+WS 41030, RPC 41031; receiver-usd P2P 41032, RPC 41033.
import { ccc } from "@ckb-ccc/core";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ASSETS, fnnWhitelistEntry, parseAmount } from "../../src/lib/shared/assets";
import { newHostToken } from "../deploy/host-token";
import { CKB_RPC_URL, FIBER_DIR, FNN_BIN, KEYS_DIR, ensureKeyFile, fmtCkb, isRunning, loadEnv, rpc } from "./lib";
import { buildNodeConfig, type NodeConfigSpec } from "./node-config";

const CKB = 100_000_000n;

export interface UsdNodeSpec extends NodeConfigSpec {
  name: "hub-usd" | "receiver-usd";
  biscuit: boolean;
}

export const USD_NODES: Record<UsdNodeSpec["name"], UsdNodeSpec> = {
  "hub-usd": { name: "hub-usd", p2pPort: 41030, rpcPort: 41031, autoAcceptMinFunding: 300n * CKB, autoAcceptFunding: 100n * CKB, biscuit: false },
  "receiver-usd": { name: "receiver-usd", p2pPort: 41032, rpcPort: 41033, autoAcceptMinFunding: 1000n * CKB, autoAcceptFunding: 100n * CKB, biscuit: true },
};

/** Stablecoin channels auto-accepted from 1 token (a guest's channel is about one bond). */
export function usdWhitelist(): Record<string, unknown>[] {
  return [ASSETS.rusd, ASSETS.vusd].map((a) => fnnWhitelistEntry(a, parseAmount(a, 1)));
}

export const RECEIVER_USD_TOKEN_FILE = path.join(KEYS_DIR, "receiver-usd.token");
const RECEIVER_USD_PUBLIC = path.join(KEYS_DIR, "receiver-usd-biscuit.public");

const dirOf = (name: string) => path.join(FIBER_DIR, name);
const pidOf = (name: string) => path.join(dirOf(name), "fnn.pid");

export function receiverUsdToken(): string {
  return readFileSync(RECEIVER_USD_TOKEN_FILE, "utf8").trim();
}

export async function usdRpc<T = unknown>(name: UsdNodeSpec["name"], method: string, params: unknown[] = []): Promise<T> {
  const spec = USD_NODES[name];
  return rpc<T>(spec.rpcPort, method, params, spec.biscuit ? receiverUsdToken() : undefined);
}

function readPid(name: string): number | null {
  if (!existsSync(pidOf(name))) return null;
  const pid = Number(readFileSync(pidOf(name), "utf8").trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

async function setup(): Promise<void> {
  const templateDir = path.join(FIBER_DIR, "bin", "config");
  if (!existsSync(FNN_BIN)) throw new Error("fnn missing: run npm run nodes:setup first");
  if (!existsSync(RECEIVER_USD_TOKEN_FILE) || !existsSync(RECEIVER_USD_PUBLIC)) {
    const { publicKey, token } = newHostToken();
    mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(RECEIVER_USD_PUBLIC, publicKey + "\n");
    writeFileSync(RECEIVER_USD_TOKEN_FILE, token + "\n", { mode: 0o600 });
  }
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
  for (const spec of Object.values(USD_NODES)) {
    const dir = dirOf(spec.name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const addressFile = path.join(dir, "address.txt");
    if (!existsSync(addressFile)) {
      // fnn encrypts ckb/key on first start, so derive and record the address before that.
      const key = ensureKeyFile(path.join(dir, "ckb", "key"));
      writeFileSync(addressFile, (await new ccc.SignerCkbPrivateKey(client, key).getRecommendedAddress()) + "\n");
    }
    const biscuitPublicKey = spec.biscuit ? readFileSync(RECEIVER_USD_PUBLIC, "utf8").trim() : undefined;
    writeFileSync(path.join(dir, "config.yml"), buildNodeConfig(spec, templateDir, { biscuitPublicKey, udtWhitelist: usdWhitelist() }), { mode: 0o600 });
    console.log(`${spec.name}: config written; address ${readFileSync(addressFile, "utf8").trim()}`);
  }
}

async function start(spec: UsdNodeSpec): Promise<void> {
  const existing = readPid(spec.name);
  if (existing && isRunning(existing)) {
    console.log(`${spec.name}: already running (pid ${existing})`);
    return;
  }
  if (!process.env.FIBER_SECRET_KEY_PASSWORD) throw new Error("FIBER_SECRET_KEY_PASSWORD missing from .env");
  const dir = dirOf(spec.name);
  const log = openSync(path.join(dir, "fnn.log"), "a");
  const child = spawn(FNN_BIN, ["-c", path.join(dir, "config.yml"), "-d", dir], {
    detached: true,
    stdio: ["ignore", log, log],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, FIBER_SECRET_KEY_PASSWORD: process.env.FIBER_SECRET_KEY_PASSWORD, RUST_LOG: process.env.FNN_RUST_LOG ?? "info" } as unknown as NodeJS.ProcessEnv,
  });
  closeSync(log);
  if (!child.pid) throw new Error(`${spec.name}: failed to spawn fnn`);
  writeFileSync(pidOf(spec.name), String(child.pid));
  child.unref();
  for (let i = 0; i < 60; i++) {
    try {
      await usdRpc(spec.name, "node_info");
      console.log(`${spec.name}: started (pid ${child.pid}), P2P ${spec.p2pPort}, RPC ${spec.rpcPort}`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error(`${spec.name}: RPC did not come up; see .fiber/${spec.name}/fnn.log`);
}

interface Channel {
  channel_id: string;
  pubkey: string;
  state: string | { state_name: string };
  local_balance: string;
  remote_balance: string;
  offered_tlc_balance?: string;
  received_tlc_balance?: string;
  funding_udt_type_script?: unknown;
  channel_outpoint?: string | null;
  pending_tlcs?: { status: unknown }[];
}
const liveTlcs = (c: Channel) => (c.pending_tlcs ?? []).filter((t) => !/Remove/.test(JSON.stringify(t.status))).length;

/** Live holds touch hub-usd on one side or the other, so its channels count them all. */
async function liveHolds(): Promise<number> {
  const { channels } = await usdRpc<{ channels: Channel[] }>("hub-usd", "list_channels", [{}]);
  return channels.reduce((n, c) => n + liveTlcs(c), 0);
}

async function stop(spec: UsdNodeSpec, force: boolean): Promise<void> {
  const pid = readPid(spec.name);
  if (!pid || !isRunning(pid)) {
    console.log(`${spec.name}: not running`);
    rmSync(pidOf(spec.name), { force: true });
    return;
  }
  const cmd = execFileSync("ps", ["-o", "command=", "-p", String(pid)]).toString();
  if (!cmd.includes(".fiber/bin/fnn") || !cmd.includes(spec.name)) {
    console.log(`${spec.name}: pid ${pid} is not this fnn; leaving it alone`);
    return;
  }
  const live = await liveHolds().catch((e: Error) => {
    if (force) return 0;
    throw new Error(`cannot count live holds (${e.message}); refusing without --force`);
  });
  if (live > 0 && !force) throw new Error(`${spec.name}: ${live} live hold(s); refusing to stop`);
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 30 && isRunning(pid); i++) await new Promise((r) => setTimeout(r, 1000));
  rmSync(pidOf(spec.name), { force: true });
  console.log(`${spec.name}: stopped`);
}

async function status(): Promise<void> {
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
  for (const spec of Object.values(USD_NODES)) {
    const pid = readPid(spec.name);
    console.log(`\n${spec.name}: ${pid && isRunning(pid) ? `running (pid ${pid})` : "NOT RUNNING"}`);
    try {
      const info = await usdRpc<{ pubkey: string; udt_cfg_infos?: { name: string }[] }>(spec.name, "node_info");
      console.log(`  pubkey ${info.pubkey} udts ${(info.udt_cfg_infos ?? []).map((u) => u.name).join(",")}`);
    } catch (e) {
      console.log(`  node_info failed: ${(e as Error).message}`);
    }
    const address = readFileSync(path.join(dirOf(spec.name), "address.txt"), "utf8").trim();
    const { script } = await ccc.Address.fromString(address, client);
    console.log(`  on-chain ${fmtCkb(await client.getBalanceSingle(script))} at ${address}`);
    if (spec.biscuit) continue;
    const { channels } = await usdRpc<{ channels: Channel[] }>(spec.name, "list_channels", [{}]);
    for (const c of channels) {
      const st = typeof c.state === "string" ? c.state : c.state.state_name;
      const asset = c.funding_udt_type_script ? "UDT" : "CKB";
      console.log(`  ${asset} channel ${c.channel_id.slice(0, 12)} peer ${c.pubkey.slice(0, 12)} ${st} local ${BigInt(c.local_balance)} remote ${BigInt(c.remote_balance)} live holds ${liveTlcs(c)} outpoint ${c.channel_outpoint ?? "-"}`);
    }
  }
}

async function main(): Promise<void> {
  loadEnv();
  const [cmd = "status", only] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const specs = Object.values(USD_NODES).filter((s) => !only || s.name === only);
  if (cmd === "setup") await setup();
  else if (cmd === "start") for (const s of specs) await start(s);
  else if (cmd === "stop") for (const s of specs.reverse()) await stop(s, process.argv.includes("--force"));
  else if (cmd === "status") await status();
  else if (cmd === "env") {
    console.log(`HUB_RPC_URL=http://127.0.0.1:${USD_NODES["hub-usd"].rpcPort}`);
    console.log(`HUB_PUBLIC_MULTIADDR=/ip4/127.0.0.1/tcp/${USD_NODES["hub-usd"].p2pPort}/ws`);
    console.log(`HOST_NODE_RPC_URL=http://127.0.0.1:${USD_NODES["receiver-usd"].rpcPort}`);
    console.log(`HOST_NODE_TOKEN=<contents of ${path.relative(process.cwd(), RECEIVER_USD_TOKEN_FILE)}>`);
  } else throw new Error(`unknown command ${cmd}`);
}

if (process.argv[1]?.endsWith("usd-nodes.ts")) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
