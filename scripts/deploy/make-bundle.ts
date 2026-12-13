// Builds the backend deployment bundle for one server (GCP VM): the publishable files plus a fresh
// production .env and a new invoice-only Biscuit key and token for that server's host node.
// Secrets are generated here and never printed; the bundle goes outside the repository.
//   npx tsx scripts/deploy/make-bundle.ts --ip 34.1.2.3 --public-url https://vowd.vercel.app --out /path/to/dir
// Hostnames use sslip.io (no domain needed): api-<ip>.sslip.io and hub-<ip>.sslip.io.
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ROOT } from "../nodes/lib";
import { newHostToken } from "./host-token";

function arg(name: string): string {
  const i = process.argv.indexOf(name);
  const v = i > 0 ? process.argv[i + 1] : undefined;
  if (!v) throw new Error(`missing ${name}`);
  return v;
}

const ip = arg("--ip");
const publicUrl = arg("--public-url").replace(/\/$/, "");
const out = path.resolve(arg("--out"));
if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) throw new Error("--ip must be an IPv4 address");
const dashed = ip.replace(/\./g, "-");
const apiHost = `api-${dashed}.sslip.io`;
const hubHost = `hub-${dashed}.sslip.io`;

rmSync(out, { recursive: true, force: true });
mkdirSync(path.join(out, "vowd"), { recursive: true, mode: 0o755 });
mkdirSync(path.join(out, "vowd", "keys"), { mode: 0o700 });
const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
for (const f of files) {
  mkdirSync(path.dirname(path.join(out, "vowd", f)), { recursive: true });
  cpSync(path.join(ROOT, f), path.join(out, "vowd", f));
}

// A new Biscuit key pair for this server's host node, and its invoice-only token.
const { publicKey: pub, token } = newHostToken();
writeFileSync(path.join(out, "vowd", "keys", "host-biscuit.public"), pub + "\n");

const env = {
  VOWD_PUBLIC_URL: publicUrl,
  VOWD_DB_PATH: "./data/vowd.db",
  VOWD_SECRET_KEY: randomBytes(32).toString("hex"),
  VOWD_SESSION_SECRET: randomBytes(32).toString("hex"),
  VOWD_ADMIN_SECRET: randomBytes(18).toString("base64url"),
  VOWD_LOG_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
  FIBER_MODE: "testnet",
  FIBER_SECRET_KEY_PASSWORD: randomBytes(24).toString("base64url"),
  HUB_RPC_URL: "http://127.0.0.1:41011",
  HUB_PUBLIC_MULTIADDR: `/dns4/${hubHost}/tcp/443/wss`,
  HOST_NODE_RPC_URL: "http://127.0.0.1:41021",
  HOST_NODE_TOKEN: token,
  CKB_RPC_URL: "https://testnet.ckbapp.dev/",
  TREASURY_KEY_FILE: "./keys/treasury.key",
  MAIL_PROVIDER: "dev",
  VOWD_DEMO_HOSTS: "1",
  // Vercel forwards the visitor address in this header; nothing else is trusted.
  VOWD_TRUSTED_PROXY_HEADER: "x-vercel-forwarded-for",
};
writeFileSync(path.join(out, "vowd", ".env"), Object.entries(env).map(([k, v]) => `${k}=${v}`).join("\n") + "\n", { mode: 0o600 });
writeFileSync(
  path.join(out, "vowd", "deploy", "Caddyfile.generated"),
  `${apiHost} {\n\tencode zstd gzip\n\treverse_proxy 127.0.0.1:41000\n}\n\n${hubHost} {\n\treverse_proxy 127.0.0.1:41010\n}\n`,
);
// No macOS extended attributes in the archive (GNU tar on the server warns about each one).
execFileSync("tar", ["czf", path.join(out, "vowd-bundle.tgz"), ...(process.platform === "darwin" ? ["--no-mac-metadata", "--no-xattrs"] : []), "-C", out, "vowd"], {
  env: { ...process.env, COPYFILE_DISABLE: "1" },
});
console.log(`bundle: ${path.join(out, "vowd-bundle.tgz")}`);
console.log(`backend origin for Vercel: https://${apiHost}`);
console.log(`hub WebSocket: wss://${hubHost}`);
