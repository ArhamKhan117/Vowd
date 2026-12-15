// A second local receiving node ("dest") for trying forfeit destinations on testnet: a host
// registers it as a named destination and picks it per event. Self-contained so it never
// rewrites the hub's or host node's config or the shared .env.
//   setup   key (generated locally, never printed), Biscuit keypair, invoice-only token in
//           .fiber/dest/token (0600), config.yml on 41034 (P2P) / 41035 (RPC, Biscuit on)
//   fund    tops the node up to 250 CKB on chain from the treasury (its channel reserve)
//   start   starts fnn in the background (pid in .fiber/dest/fnn.pid)
//   stop    refuses while the hub's channel to this node carries live holds
//   status  node_info, on-chain balance, the hub's channels to it, the P2P multiaddr
// Then open the hub's channel with:
//   npx tsx scripts/nodes/open-host-channel.ts <multiaddr from status> 1000
import { ccc } from "@ckb-ccc/core";
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { nodeIdToPeerId } from "@fiber-pay/sdk";
import { createTreasury } from "../../src/lib/server/ckb/treasury";
import { HOST_TOKEN_DATALOG } from "./biscuit";
import { CKB_RPC_URL, FIBER_DIR, FNN_BIN, KEYS_DIR, NODES, ensureKeyFile, fmtCkb, isRunning, loadEnv, nodeDir, pidFile, readPid, rpc, type NodeSpec } from "./lib";
import { buildNodeConfig } from "./node-config";

const CKB = 100_000_000n;
export const DEST: NodeSpec = {
  name: "dest",
  p2pPort: 41034,
  rpcPort: 41035,
  // Only the hub opens a channel to it (1,000 CKB; compared net of the hub's reserve).
  autoAcceptMinFunding: 500n * CKB,
  autoAcceptFunding: 100n * CKB,
  biscuit: true,
};
const DIR = nodeDir("dest");
const TOKEN_FILE = path.join(DIR, "token");
const BISCUIT = path.join(FIBER_DIR, "tools", "bin", "biscuit");
const PRIVATE = path.join(KEYS_DIR, "dest-biscuit.private");
const PUBLIC = path.join(KEYS_DIR, "dest-biscuit.public");
const FUND_TARGET = 250n * CKB;

export function destToken(): string {
  return readFileSync(TOKEN_FILE, "utf8").trim();
}

export const DEST_RPC_URL = `http://127.0.0.1:${DEST.rpcPort}`;

async function addressOf(privateKey: string): Promise<string> {
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
  return new ccc.SignerCkbPrivateKey(client, privateKey).getRecommendedAddress();
}

async function setup(): Promise<void> {
  const templateDir = path.join(FIBER_DIR, "bin", "config");
  if (!existsSync(FNN_BIN) || !existsSync(templateDir)) throw new Error("fnn is not installed; run npm run nodes:setup once first");
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const addressFile = path.join(DIR, "address.txt");
  if (!existsSync(addressFile)) {
    // fnn encrypts ckb/key on first start, so derive and record the address before that.
    writeFileSync(addressFile, (await addressOf(ensureKeyFile(path.join(DIR, "ckb", "key")))) + "\n");
  }
  if (!existsSync(PRIVATE) || !existsSync(PUBLIC)) {
    const out = execFileSync(BISCUIT, ["keypair"]).toString();
    const priv = /Private key: (ed25519-private\/[0-9a-f]{64})/.exec(out)?.[1];
    const pub = /Public key: (ed25519\/[0-9a-f]{64})/.exec(out)?.[1];
    if (!priv || !pub) throw new Error("Unexpected biscuit keypair output");
    writeFileSync(PRIVATE, priv + "\n", { mode: 0o600 });
    writeFileSync(PUBLIC, pub + "\n");
  }
  if (!existsSync(TOKEN_FILE)) {
    const token = execFileSync(BISCUIT, ["generate", "--private-key", readFileSync(PRIVATE, "utf8").trim(), "-"], { input: HOST_TOKEN_DATALOG })
      .toString()
      .trim();
    if (!/^[A-Za-z0-9_\-=+/]+$/.test(token)) throw new Error("Unexpected token output");
    writeFileSync(TOKEN_FILE, token + "\n", { mode: 0o600 });
  }
  writeFileSync(path.join(DIR, "config.yml"), buildNodeConfig(DEST, templateDir, { biscuitPublicKey: readFileSync(PUBLIC, "utf8").trim() }), { mode: 0o600 });
  console.log(`dest: config written (P2P ${DEST.p2pPort}, RPC ${DEST.rpcPort}, Biscuit on); address ${readFileSync(addressFile, "utf8").trim()}`);
}

async function fund(): Promise<void> {
  const address = readFileSync(path.join(DIR, "address.txt"), "utf8").trim();
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
  const { script } = await ccc.Address.fromString(address, client);
  const have = BigInt(await client.getBalanceSingle(script));
  if (have >= FUND_TARGET) {
    console.log(`dest: has ${fmtCkb(have)}; no top-up`);
    return;
  }
  const treasury = createTreasury({ keyFile: path.join(KEYS_DIR, "treasury.key"), ckbRpcUrl: CKB_RPC_URL });
  const tx = await treasury.send(address, FUND_TARGET - have);
  console.log(`dest: sent ${fmtCkb(FUND_TARGET - have)} from the treasury in ${tx}`);
}

async function start(): Promise<void> {
  const existing = readPid("dest");
  if (existing && isRunning(existing)) {
    console.log(`dest: already running (pid ${existing})`);
    return;
  }
  if (!process.env.FIBER_SECRET_KEY_PASSWORD) throw new Error("FIBER_SECRET_KEY_PASSWORD missing from .env");
  const log = openSync(path.join(DIR, "fnn.log"), "a");
  const child = spawn(FNN_BIN, ["-c", path.join(DIR, "config.yml"), "-d", DIR], {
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
  if (!child.pid) throw new Error("dest: failed to spawn fnn");
  writeFileSync(pidFile("dest"), String(child.pid));
  child.unref();
  for (let i = 0; i < 60; i++) {
    try {
      await rpc(DEST.rpcPort, "node_info", [], destToken());
      console.log(`dest: started (pid ${child.pid}), P2P ${DEST.p2pPort}, RPC ${DEST.rpcPort}`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  throw new Error("dest: RPC did not come up; see .fiber/dest/fnn.log");
}

interface Channel {
  channel_id: string;
  state: string | { state_name: string };
  local_balance: string;
  remote_balance: string;
  channel_outpoint: string | null;
  pending_tlcs?: { status: unknown }[];
}

async function hubChannels(pubkey: string): Promise<Channel[]> {
  return (await rpc<{ channels: Channel[] }>(NODES.hub.rpcPort, "list_channels", [{ pubkey }])).channels;
}

async function stop(): Promise<void> {
  const pid = readPid("dest");
  if (!pid || !isRunning(pid)) {
    console.log("dest: not running");
    rmSync(pidFile("dest"), { force: true });
    return;
  }
  const cmd = execFileSync("ps", ["-o", "command=", "-p", String(pid)]).toString();
  if (!cmd.includes(".fiber/bin/fnn")) {
    console.log(`dest: pid ${pid} is not our fnn; leaving it alone`);
    rmSync(pidFile("dest"), { force: true });
    return;
  }
  // The token cannot list channels: count live holds on the hub's side of its channel.
  const info = await rpc<{ pubkey: string }>(DEST.rpcPort, "node_info", [], destToken());
  const live = (await hubChannels(info.pubkey)).reduce((n, c) => n + (c.pending_tlcs ?? []).filter((t) => !/Remove/.test(JSON.stringify(t.status))).length, 0);
  if (live > 0 && !process.argv.includes("--force")) throw new Error(`dest: ${live} live hold(s) on its channel; refusing to stop`);
  process.kill(pid, "SIGTERM");
  rmSync(pidFile("dest"), { force: true });
  console.log(`dest: stopped (pid ${pid})`);
}

async function status(): Promise<void> {
  const pid = readPid("dest");
  console.log(`dest: ${pid && isRunning(pid) ? `running (pid ${pid})` : "NOT RUNNING"}`);
  const address = readFileSync(path.join(DIR, "address.txt"), "utf8").trim();
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
  const { script } = await ccc.Address.fromString(address, client);
  console.log(`  on-chain ${fmtCkb(await client.getBalanceSingle(script))} at ${address}`);
  try {
    const info = await rpc<{ pubkey: string; version: string }>(DEST.rpcPort, "node_info", [], destToken());
    console.log(`  ${info.version} pubkey ${info.pubkey}`);
    console.log(`  multiaddr /ip4/127.0.0.1/tcp/${DEST.p2pPort}/p2p/${await nodeIdToPeerId(info.pubkey)}`);
    for (const c of await hubChannels(info.pubkey)) {
      const st = typeof c.state === "string" ? c.state : c.state.state_name;
      console.log(`  hub channel ${c.channel_id.slice(0, 12)} ${st} hub-side ${fmtCkb(BigInt(c.local_balance))} dest-side ${fmtCkb(BigInt(c.remote_balance))}`);
    }
  } catch (e) {
    console.log(`  node_info failed: ${(e as Error).message}`);
  }
}

async function main(): Promise<void> {
  loadEnv();
  const cmd = process.argv[2];
  if (cmd === "setup") await setup();
  else if (cmd === "fund") await fund();
  else if (cmd === "start") await start();
  else if (cmd === "stop") await stop();
  else if (cmd === "status") await status();
  else throw new Error("usage: dest-node.ts setup|fund|start|stop|status");
}

if (process.argv[1]?.endsWith("dest-node.ts")) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
