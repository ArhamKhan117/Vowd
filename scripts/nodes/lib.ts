// Shared helpers for running Vowd's own Fiber nodes (hub and demo host node) on CKB testnet.
// Every port stays inside 41000-41099 because other projects share this machine.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const ROOT = path.resolve(import.meta.dirname, "../..");
export const FIBER_DIR = path.join(ROOT, ".fiber");
export const FNN_BIN = path.join(FIBER_DIR, "bin", "fnn");
export const KEYS_DIR = path.join(ROOT, "keys");
export const ENV_PATH = path.join(ROOT, ".env");

const CKB = 100_000_000n;

export interface NodeSpec {
  /** "dest" is a second local receiving node for forfeit destinations (scripts/nodes/dest-node.ts). */
  name: "hub" | "host" | "dest";
  p2pPort: number;
  rpcPort: number;
  /** Smallest channel the node accepts automatically (shannons). */
  autoAcceptMinFunding: bigint;
  /** What the node adds from its own funds to a channel it auto-accepts (shannons). */
  autoAcceptFunding: bigint;
  /** Protect the RPC with Biscuit auth (the host node exposes an invoice-only token). */
  biscuit: boolean;
}

export const NODES: Record<"hub" | "host", NodeSpec> = {
  hub: {
    name: "hub",
    p2pPort: 41010,
    rpcPort: 41011,
    // Guests open 500 CKB channels. fnn compares this minimum with the opener's funding NET of
    // its ~100 CKB reserve (a 500 CKB request arrives as 400 CKB), so accept from 300 CKB.
    // The hub only adds the minimum itself (reserve plus shutdown fee).
    autoAcceptMinFunding: 300n * CKB,
    autoAcceptFunding: 100n * CKB,
    biscuit: false,
  },
  host: {
    name: "host",
    p2pPort: 41020,
    rpcPort: 41021,
    // Only the hub opens a channel to the host node, funded on the hub's side.
    autoAcceptMinFunding: 1000n * CKB,
    autoAcceptFunding: 100n * CKB,
    biscuit: true,
  },
};

/** Hop delta the hub uses when forwarding to the host node: 4 hours, set explicitly. */
export const HUB_TLC_EXPIRY_DELTA_MS = 4 * 60 * 60 * 1000;

export const CKB_RPC_URL = process.env.CKB_RPC_URL ?? "https://testnet.ckbapp.dev/";

export function nodeDir(name: NodeSpec["name"]): string {
  return path.join(FIBER_DIR, name);
}

export function loadEnv(): void {
  if (existsSync(ENV_PATH)) process.loadEnvFile(ENV_PATH);
}

/** Read a 0x-prefixed 32-byte secret key from a file, creating it if missing. Never printed. */
export function ensureKeyFile(file: string): string {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (!existsSync(file)) {
    writeFileSync(file, randomBytes(32).toString("hex") + "\n", { mode: 0o600 });
  }
  const raw = readFileSync(file, "utf8").trim().split(/\s+/)[0] ?? "";
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`Key file ${path.relative(ROOT, file)} is not a 32-byte hex key`);
  }
  return raw.startsWith("0x") ? raw : `0x${raw}`;
}

/** Append missing secrets to .env without overwriting existing values. */
export function ensureEnvSecrets(defaults: Record<string, () => string>): void {
  const existing = existsSync(ENV_PATH) ? readFileSync(ENV_PATH, "utf8") : "";
  const present = new Set(
    existing
      .split("\n")
      .map((l) => l.split("=")[0]?.trim())
      .filter(Boolean),
  );
  const additions: string[] = [];
  for (const [key, make] of Object.entries(defaults)) {
    if (!present.has(key)) additions.push(`${key}=${make()}`);
  }
  if (additions.length) {
    const sep = existing && !existing.endsWith("\n") ? "\n" : "";
    writeFileSync(ENV_PATH, existing + sep + additions.join("\n") + "\n", { mode: 0o600 });
  }
}

export function pidFile(name: NodeSpec["name"]): string {
  return path.join(nodeDir(name), "fnn.pid");
}

export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function readPid(name: NodeSpec["name"]): number | null {
  const file = pidFile(name);
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export async function rpc<T = unknown>(
  port: number,
  method: string,
  params: unknown[] = [],
  token?: string,
): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${port}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result as T;
}

export const hex = (n: bigint | number): string => `0x${BigInt(n).toString(16)}`;
export const ckb = (n: number): bigint => BigInt(Math.round(n * 1e8));
export const fmtCkb = (shannons: bigint | string): string =>
  `${(Number(BigInt(shannons)) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 8 })} CKB`;
