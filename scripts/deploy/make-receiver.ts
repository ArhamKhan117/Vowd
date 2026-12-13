// Prepares a separate receiving node (the "host node" that holds are paid to) for a fresh Ubuntu
// server: its fnn config bound to the server's private address with Biscuit auth, and a fresh
// invoice-only token for the app server. The node's own key is created on the server, never here.
//   npx tsx scripts/deploy/make-receiver.ts --bind 10.132.0.3 --app-ip 10.132.0.2 --out /path/outside/repo
// A mainnet receiving node on the same server runs beside it under its own name and ports:
//   ... --network mainnet --name receiver-mainnet --p2p 41030 --rpc 41031
// Then copy <out>/receiver to the server and run `sudo bash receiver-bootstrap.sh` there, and add
// <out>/app.env (HOST_NODE_RPC_URL, HOST_NODE_TOKEN) to the app server's .env.
// With --watchtower it prepares Vowd's watchtower node instead (same server, its own name and
// ports): only the watchtower and info RPC, no channels, no token (its RPC is reachable from the
// app server only, where the watchtower gateway runs); app.env then holds WATCHTOWER_UPSTREAM_URL.
//   ... --watchtower --name watchtower --p2p 41024 --rpc 41025
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FIBER_DIR, NODES, ROOT } from "../nodes/lib";
import { buildNodeConfig } from "../nodes/node-config";
import { newHostToken } from "./host-token";

function arg(name: string, fallback?: string): string {
  const i = process.argv.indexOf(name);
  const v = i > 0 ? process.argv[i + 1] : fallback;
  if (!v) throw new Error(`missing ${name}`);
  return v;
}

const ipv4 = /^\d+\.\d+\.\d+\.\d+$/;
const bind = arg("--bind");
const appIp = arg("--app-ip");
const out = path.resolve(arg("--out"));
if (!ipv4.test(bind) || !ipv4.test(appIp)) throw new Error("--bind and --app-ip must be IPv4 addresses");

const watchtower = process.argv.includes("--watchtower");
const network = arg("--network", "testnet");
if (network !== "testnet" && network !== "mainnet") throw new Error("--network must be testnet or mainnet");
const name = arg("--name", `${watchtower ? "watchtower" : "receiver"}${network === "mainnet" ? "-mainnet" : ""}`);
if (!/^[a-z][a-z0-9-]{2,30}$/.test(name)) throw new Error("--name: lowercase letters, digits and dashes");
// --accept-min: the smallest hub channel the node accepts, in CKB, net of the hub's reserve.
const acceptMin = BigInt(arg("--accept-min", String(NODES.host.autoAcceptMinFunding / 100_000_000n))) * 100_000_000n;
const spec = {
  ...NODES.host,
  p2pPort: Number(arg("--p2p", String(NODES.host.p2pPort))),
  rpcPort: Number(arg("--rpc", String(NODES.host.rpcPort))),
  // A watchtower node never takes a channel.
  autoAcceptMinFunding: watchtower ? 1_000_000_000n * 100_000_000n : acceptMin,
  autoAcceptFunding: watchtower ? 0n : NODES.host.autoAcceptFunding,
};
for (const p of [spec.p2pPort, spec.rpcPort]) if (!(p >= 41000 && p <= 41099)) throw new Error("ports must be within 41000-41099");
const { publicKey, token } = watchtower ? { publicKey: undefined, token: "" } : newHostToken();
rmSync(out, { recursive: true, force: true });
mkdirSync(path.join(out, "receiver"), { recursive: true, mode: 0o700 });
const config = buildNodeConfig(spec, path.join(FIBER_DIR, "bin", "config"), {
  ...(publicKey ? { biscuitPublicKey: publicKey } : { rpcModules: ["watchtower", "info"] }),
  bindHost: bind,
  network,
  ...(network === "mainnet" ? { ckbRpcUrl: process.env.MAINNET_CKB_RPC_URL ?? "https://mainnet.ckbapp.dev/" } : {}),
});
writeFileSync(path.join(out, "receiver", "config.yml"), config, { mode: 0o600 });
writeFileSync(path.join(out, "receiver", "receiver.conf"), `NAME=fnn-${name}\nROLE=${watchtower ? "watchtower" : "receiving"}\nAPP_IP=${appIp}\nP2P_PORT=${spec.p2pPort}\nRPC_PORT=${spec.rpcPort}\n`);
cpSync(path.join(ROOT, "deploy", "receiver-bootstrap.sh"), path.join(out, "receiver", "receiver-bootstrap.sh"));
writeFileSync(
  path.join(out, "app.env"),
  watchtower ? `WATCHTOWER_UPSTREAM_URL=http://${bind}:${spec.rpcPort}\n` : `HOST_NODE_RPC_URL=http://${bind}:${spec.rpcPort}\nHOST_NODE_TOKEN=${token}\n`,
  { mode: 0o600 },
);
console.log(`receiver files: ${path.join(out, "receiver")}`);
console.log(`app server settings (secret, not printed): ${path.join(out, "app.env")}`);
