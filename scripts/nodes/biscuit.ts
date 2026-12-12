// Creates the demo host node's Biscuit keypair and mints the invoice-only token Vowd uses
// against it: read("invoices"), write("invoices") and read("node") and nothing else, so the
// token cannot open channels, send payments or touch peers.
//
// Writes keys/host-biscuit.private, keys/host-biscuit.public and HOST_NODE_TOKEN in .env.
// Neither the private key nor the token is ever printed.
// Usage: npm run nodes:biscuit [-- --rotate]
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { ENV_PATH, FIBER_DIR, KEYS_DIR } from "./lib";

const BISCUIT = path.join(FIBER_DIR, "tools", "bin", "biscuit");
const PRIVATE = path.join(KEYS_DIR, "host-biscuit.private");
const PUBLIC = path.join(KEYS_DIR, "host-biscuit.public");

export const HOST_TOKEN_DATALOG = ['read("invoices");', 'write("invoices");', 'read("node");'].join("\n");

function ensureKeypair(rotate: boolean): void {
  if (existsSync(PRIVATE) && existsSync(PUBLIC) && !rotate) return;
  if (!existsSync(BISCUIT)) {
    throw new Error("biscuit-cli missing: cargo install biscuit-cli --vers 0.6.0-beta.2 --root .fiber/tools --locked");
  }
  const out = execFileSync(BISCUIT, ["keypair"]).toString();
  const priv = /Private key: (ed25519-private\/[0-9a-f]{64})/.exec(out)?.[1];
  const pub = /Public key: (ed25519\/[0-9a-f]{64})/.exec(out)?.[1];
  if (!priv || !pub) throw new Error("Unexpected biscuit keypair output");
  mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(PRIVATE, priv + "\n", { mode: 0o600 });
  writeFileSync(PUBLIC, pub + "\n");
}

function mintToken(): string {
  const priv = readFileSync(PRIVATE, "utf8").trim();
  const token = execFileSync(BISCUIT, ["generate", "--private-key", priv, "-"], { input: HOST_TOKEN_DATALOG })
    .toString()
    .trim();
  if (!/^[A-Za-z0-9_\-=+/]+$/.test(token)) throw new Error("Unexpected token output");
  return token;
}

function setEnv(key: string, value: string): void {
  const lines = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf8").split("\n") : [];
  const idx = lines.findIndex((l) => l.startsWith(`${key}=`));
  if (idx >= 0) lines[idx] = `${key}=${value}`;
  else lines.splice(lines.at(-1) === "" ? lines.length - 1 : lines.length, 0, `${key}=${value}`);
  writeFileSync(ENV_PATH, lines.join("\n").replace(/\n*$/, "\n"), { mode: 0o600 });
}

function main(): void {
  ensureKeypair(process.argv.includes("--rotate"));
  setEnv("HOST_NODE_TOKEN", mintToken());
  console.log(`Host node Biscuit public key: ${readFileSync(PUBLIC, "utf8").trim()}`);
  console.log("Minted HOST_NODE_TOKEN (invoices read/write, node read) into .env");
  console.log("Re-run `npm run nodes:setup` so the host config picks up the public key.");
}

if (process.argv[1]?.endsWith("biscuit.ts")) main();
