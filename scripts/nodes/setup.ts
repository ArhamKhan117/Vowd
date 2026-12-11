// One-time setup for Vowd's Fiber nodes on CKB testnet.
// Installs fnn v0.10.1, creates node and treasury keys (never printed), writes each node's
// config.yml with ports inside 41000-41099, adds missing secrets to .env, and prints the
// CKB testnet addresses that need funding.
//
// Usage: npm run nodes:setup [-- --fnn-tarball <path-to-fnn_v0.10.1-*.tar.gz>]
import { ccc } from "@ckb-ccc/core";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CKB_RPC_URL,
  ENV_PATH,
  FIBER_DIR,
  FNN_BIN,
  KEYS_DIR,
  NODES,
  ROOT,
  ensureEnvSecrets,
  ensureKeyFile,
  loadEnv,
  nodeDir,
  type NodeSpec,
} from "./lib";
import { buildNodeConfig } from "./node-config";

const FNN_VERSION = "v0.10.1";
const FNN_ASSET = `fnn_${FNN_VERSION}-${os.arch() === "arm64" ? "aarch64" : "x86_64"}-${
  os.platform() === "darwin" ? "darwin" : "linux"
}-portable.tar.gz`;

function installFnn(tarballArg?: string): string {
  const templateDir = path.join(FIBER_DIR, "bin", "config");
  if (existsSync(FNN_BIN) && existsSync(templateDir)) return templateDir;
  mkdirSync(path.join(FIBER_DIR, "bin"), { recursive: true });
  const work = mkdtempSync(path.join(os.tmpdir(), "vowd-fnn-"));
  let tarball = tarballArg;
  if (!tarball) {
    console.log(`Downloading ${FNN_ASSET} from github.com/nervosnetwork/fiber releases`);
    tarball = path.join(work, FNN_ASSET);
    // Plain HTTPS download of the official release asset (servers usually lack the gh CLI).
    execFileSync("curl", ["-fsSL", "-o", tarball, `https://github.com/nervosnetwork/fiber/releases/download/${FNN_VERSION}/${FNN_ASSET}`], {
      stdio: "inherit",
    });
  }
  execFileSync("tar", ["xzf", tarball, "-C", path.join(FIBER_DIR, "bin")]);
  const version = execFileSync(FNN_BIN, ["--version"]).toString().trim();
  if (!version.includes(FNN_VERSION)) throw new Error(`Expected fnn ${FNN_VERSION}, got: ${version}`);
  console.log(`Installed ${version}`);
  return templateDir;
}

function writeNodeConfig(spec: NodeSpec, templateDir: string, biscuitPublicKey?: string): void {
  const dir = nodeDir(spec.name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(dir, "config.yml"), buildNodeConfig(spec, templateDir, { biscuitPublicKey }), { mode: 0o600 });
}

async function addressOf(privateKey: string): Promise<string> {
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
  const signer = new ccc.SignerCkbPrivateKey(client, privateKey);
  return signer.getRecommendedAddress();
}

async function main(): Promise<void> {
  const tarballIdx = process.argv.indexOf("--fnn-tarball");
  const templateDir = installFnn(tarballIdx > 0 ? process.argv[tarballIdx + 1] : undefined);

  ensureEnvSecrets({
    FIBER_SECRET_KEY_PASSWORD: () => randomBytes(24).toString("base64url"),
    VOWD_SECRET_KEY: () => randomBytes(32).toString("hex"),
    VOWD_SESSION_SECRET: () => randomBytes(32).toString("hex"),
    VOWD_ADMIN_SECRET: () => randomBytes(18).toString("base64url"),
    VOWD_LOG_KEY: () => generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
  });
  loadEnv();

  const addresses: Record<string, string> = {};
  for (const spec of Object.values(NODES)) {
    const keyFile = path.join(nodeDir(spec.name), "ckb", "key");
    const addressFile = path.join(nodeDir(spec.name), "address.txt");
    if (!existsSync(addressFile)) {
      // fnn encrypts ckb/key on first start, so derive and record the address before that.
      const key = ensureKeyFile(keyFile);
      writeFileSync(addressFile, (await addressOf(key)) + "\n");
    }
    addresses[spec.name] = readFileSync(addressFile, "utf8").trim();
    const biscuitPub = spec.biscuit ? readBiscuitPublicKey() : undefined;
    writeNodeConfig(spec, templateDir, biscuitPub);
  }

  const treasuryKey = ensureKeyFile(path.join(KEYS_DIR, "treasury.key"));
  addresses.treasury = await addressOf(treasuryKey);
  writeFileSync(path.join(KEYS_DIR, "treasury.address"), addresses.treasury + "\n");

  console.log("\nNode configs written under .fiber/. Testnet addresses (fund the treasury; it funds the nodes):");
  for (const [name, addr] of Object.entries(addresses)) console.log(`  ${name.padEnd(9)} ${addr}`);
  console.log(`\nSecrets live in ${path.relative(ROOT, ENV_PATH)} and keys/ (both git-ignored).`);
}

function readBiscuitPublicKey(): string | undefined {
  const file = path.join(KEYS_DIR, "host-biscuit.public");
  if (!existsSync(file)) {
    console.warn("  host: no keys/host-biscuit.public yet; run `npm run nodes:biscuit` (it re-runs setup) to enable auth");
    return undefined;
  }
  return readFileSync(file, "utf8").trim();
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
