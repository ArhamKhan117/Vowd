// Builds the kit for Vowd's mainnet deployment, which runs beside testnet on the same two servers:
// a mainnet hub and app on the app server (/opt/vowd-mainnet, ports 41030-41033) and a mainnet
// receiving node on the receiving server (ports 41030/41031). Every key that controls funds (the
// treasury, the hub, the receiving node) is generated on its server, never here. The app secrets
// and the receiving node's invoice-only token are generated here, written outside the repository
// and never printed.
//   npx tsx scripts/deploy/make-mainnet.ts --ip 34.22.178.99 --app-ip 10.132.0.2 --receiver-ip 10.132.0.3 \
//     --public-url https://vowd-mainnet.vercel.app --testnet-url https://vowd-rsvp.vercel.app \
//     --hosts host@example.org --out /path/outside/repo
// Then: copy <out>/app to the app server and run `sudo bash mainnet-bootstrap.sh` in it; copy
// <out>/receiver to the receiving server and run `sudo bash receiver-bootstrap.sh` in it.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { FIBER_DIR, NODES, ROOT, type NodeSpec } from "../nodes/lib";
import { buildNodeConfig } from "../nodes/node-config";

const CKB = 100_000_000n;
const MAINNET_CKB_RPC = "https://mainnet.ckbapp.dev/";

function arg(name: string): string {
  const i = process.argv.indexOf(name);
  const v = i > 0 ? process.argv[i + 1] : undefined;
  if (!v) throw new Error(`missing ${name}`);
  return v;
}

const ipv4 = /^\d+\.\d+\.\d+\.\d+$/;
const ip = arg("--ip");
const appIp = arg("--app-ip");
const receiverIp = arg("--receiver-ip");
const publicUrl = new URL(arg("--public-url")).origin;
const testnetUrl = new URL(arg("--testnet-url")).origin;
const hosts = arg("--hosts")
  .split(",")
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);
const out = path.resolve(arg("--out"));
if (![ip, appIp, receiverIp].every((v) => ipv4.test(v))) throw new Error("--ip, --app-ip and --receiver-ip must be IPv4 addresses");
if (hosts.length === 0 || !hosts.every((e) => /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(e))) throw new Error("--hosts: comma-separated emails");
if (out.startsWith(ROOT)) throw new Error("--out must be outside the repository");
const dashed = ip.replace(/\./g, "-");
const apiHost = `api-mainnet-${dashed}.sslip.io`;
const hubHost = `hub-mainnet-${dashed}.sslip.io`;

rmSync(out, { recursive: true, force: true });
mkdirSync(path.join(out, "app"), { recursive: true, mode: 0o700 });

// 1. The receiving node kit (and its invoice-only token for the app).
execFileSync(
  "npx",
  ["tsx", "scripts/deploy/make-receiver.ts", "--network", "mainnet", "--name", "receiver-mainnet", "--p2p", "41030", "--rpc", "41031", "--accept-min", "300", "--bind", receiverIp, "--app-ip", appIp, "--out", path.join(out, "receiver-kit")],
  { cwd: ROOT, stdio: "inherit" },
);
cpSync(path.join(out, "receiver-kit", "receiver"), path.join(out, "receiver"), { recursive: true });
const receiverEnv = readFileSync(path.join(out, "receiver-kit", "app.env"), "utf8");
rmSync(path.join(out, "receiver-kit"), { recursive: true, force: true });

// 2. The mainnet hub: guests open 150 CKB channels (about 51 CKB usable, enough for a 20 CKB bond);
// fnn compares the minimum with the opener's funding net of its ~99 CKB reserve.
const hub: NodeSpec = { ...NODES.hub, p2pPort: 41030, rpcPort: 41031, autoAcceptMinFunding: 40n * CKB, autoAcceptFunding: 100n * CKB };
writeFileSync(path.join(out, "app", "hub-config.yml"), buildNodeConfig(hub, path.join(FIBER_DIR, "bin", "config"), { network: "mainnet", ckbRpcUrl: MAINNET_CKB_RPC }), { mode: 0o600 });

// 3. The app's settings. FIBER_SECRET_KEY_PASSWORD is added on the server.
const env: Record<string, string> = {
  VOWD_PUBLIC_URL: publicUrl,
  VOWD_DB_PATH: "./data/vowd.db",
  VOWD_SECRET_KEY: randomBytes(32).toString("hex"),
  VOWD_SESSION_SECRET: randomBytes(32).toString("hex"),
  VOWD_ADMIN_SECRET: randomBytes(18).toString("base64url"),
  VOWD_LOG_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
  FIBER_MODE: "mainnet",
  HUB_RPC_URL: `http://127.0.0.1:${hub.rpcPort}`,
  HUB_PUBLIC_MULTIADDR: `/dns4/${hubHost}/tcp/443/wss`,
  CKB_RPC_URL: MAINNET_CKB_RPC,
  TREASURY_KEY_FILE: "./keys/treasury.key",
  // A demo funded with about 3,500 CKB: a 150 CKB guest channel plus a 65 CKB change cell per
  // sponsored wallet, eight wallets in all, bonds up to 20 CKB.
  GUEST_CHANNEL_CKB: "150",
  GUEST_GIFT_CKB: "215",
  TREASURY_FLOOR_CKB: "20",
  GUEST_GIFTS_PER_DAY: "8",
  VOWD_MAX_BOND_CKB: "20",
  VOWD_MAX_CAPACITY: "10",
  VOWD_MAX_LIVE_HOLDS: "10",
  VOWD_GIFT_BUDGET_CKB: "1720",
  VOWD_HOST_ALLOWLIST: hosts.join(","),
  VOWD_NETWORK_LINKS: `testnet=${testnetUrl},mainnet=${publicUrl}`,
  MAIL_PROVIDER: "dev",
  VOWD_TRUSTED_PROXY_HEADER: "x-vercel-forwarded-for",
  VOWD_WORKER_HEALTH_PORT: "41033",
};
writeFileSync(path.join(out, "app", "mainnet.env"), Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n" + receiverEnv, { mode: 0o600 });

// 4. Proxy names, units, the bootstrap and the code.
writeFileSync(path.join(out, "app", "caddy-mainnet.snippet"), `\n${apiHost} {\n\tencode zstd gzip\n\treverse_proxy 127.0.0.1:41032\n}\n\n${hubHost} {\n\treverse_proxy 127.0.0.1:${hub.p2pPort}\n}\n`);
for (const u of ["vowd-mainnet-hub.service", "vowd-mainnet-web.service", "vowd-mainnet-worker.service"]) cpSync(path.join(ROOT, "deploy", "systemd", u), path.join(out, "app", u));
cpSync(path.join(ROOT, "deploy", "mainnet-bootstrap.sh"), path.join(out, "app", "mainnet-bootstrap.sh"));
const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
writeFileSync(path.join(out, "files.txt"), files.join("\n") + "\n");
execFileSync("tar", ["czf", path.join(out, "app", "code.tgz"), ...(process.platform === "darwin" ? ["--no-mac-metadata", "--no-xattrs"] : []), "-T", path.join(out, "files.txt")], {
  cwd: ROOT,
  env: { ...process.env, COPYFILE_DISABLE: "1" },
});
rmSync(path.join(out, "files.txt"));
console.log(`app server kit:       ${path.join(out, "app")}`);
console.log(`receiving server kit: ${path.join(out, "receiver")}`);
console.log(`backend origin for the mainnet Vercel project: https://${apiHost}`);
console.log(`hub WebSocket: wss://${hubHost}`);
