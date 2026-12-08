// The server context: config, database, crypto, clock and Fiber gateway. Route handlers and the
// worker call getContext(); tests build their own with createContext().
import type { FiberMode } from "@/lib/shared/network";
import { existsSync } from "node:fs";
import path from "node:path";
import { guardedFetch } from "./auth/ssrf";
import { getConfig, type Config } from "./config";
import { LogSigner, SecretBox } from "./crypto";
import { openDb, type DB } from "./db";
import { FiberNode } from "./fiber/node";
import { HttpFiberTransport, type FiberTransport } from "./fiber/rpc";
import { isTrustedNodeUrl } from "./fiber/trusted-nodes";

export interface Clock {
  now(): number;
}

export const systemClock: Clock = { now: () => Date.now() };

export interface HostNodeRef {
  id: string;
  mode: string | null;
  node_rpc_url: string | null;
  node_token_enc: string | null;
}

export interface FiberGateway {
  readonly mode: FiberMode;
  hub: FiberNode;
  /** The node that receives holds for an event: the host's own node, or the hub in fallback mode. */
  receiverFor(host: HostNodeRef, receiver: "host" | "hub"): FiberNode;
  hubPubkey(): Promise<string>;
  hubTlcExpiryDeltaMs: number;
}

export interface Ctx {
  config: Config;
  db: DB;
  box: SecretBox;
  log: LogSigner;
  clock: Clock;
  fiber: FiberGateway;
  /** Process role, recorded in the audit log. */
  role: "web" | "worker" | "test" | "script";
}

export function createFiberGateway(opts: {
  mode: FiberMode;
  hubTransport: FiberTransport;
  makeReceiverTransport: (host: HostNodeRef) => FiberTransport;
  hubTlcExpiryDeltaMs: number;
}): FiberGateway {
  const hub = new FiberNode(opts.hubTransport);
  const receivers = new Map<string, FiberNode>();
  let pubkey: string | null = null;
  return {
    mode: opts.mode,
    hub,
    hubTlcExpiryDeltaMs: opts.hubTlcExpiryDeltaMs,
    receiverFor(host, receiver) {
      if (receiver === "hub" || host.mode !== "host_node") return hub;
      const key = `${host.id}:${host.node_rpc_url}:${host.node_token_enc?.slice(-12) ?? ""}`;
      let node = receivers.get(key);
      if (!node) {
        node = new FiberNode(opts.makeReceiverTransport(host));
        receivers.set(key, node);
      }
      return node;
    },
    async hubPubkey() {
      if (!pubkey) pubkey = (await hub.nodeInfo()).pubkey;
      return pubkey;
    },
  };
}

export function createContext(overrides: Partial<Ctx> & { role: Ctx["role"] }): Ctx {
  const config = overrides.config ?? getConfig();
  const box = overrides.box ?? new SecretBox(config.VOWD_SECRET_KEY);
  const db = overrides.db ?? openDb(path.resolve(config.VOWD_DB_PATH));
  const log = overrides.log ?? new LogSigner(config.VOWD_LOG_KEY);
  const fiber =
    overrides.fiber ??
    createFiberGateway({
      mode: config.FIBER_MODE,
      hubTlcExpiryDeltaMs: config.HUB_TLC_EXPIRY_DELTA_MS,
      hubTransport:
        config.FIBER_MODE === "sim"
          ? new HttpFiberTransport({ name: "hub", url: `${config.SIM_FIBER_URL}/hub` })
          : new HttpFiberTransport({ name: "hub", url: config.HUB_RPC_URL }),
      makeReceiverTransport: (host) => {
        if (!host.node_rpc_url) throw new Error("Host has no node RPC URL");
        const token = host.node_token_enc ? box.open(host.node_token_enc, `host-token:${host.id}`) : undefined;
        // A host's own node URL is user-supplied: every call re-checks the resolved address and
        // refuses redirects and oversized bodies. Vowd's own nodes are trusted local addresses.
        const trusted = isTrustedNodeUrl(config, host.node_rpc_url);
        return new HttpFiberTransport({
          name: `host:${host.id}`,
          url: host.node_rpc_url,
          token,
          ...(trusted ? {} : { fetchImpl: guardedFetch({ maxBytes: 256 * 1024 }) }),
        });
      },
    });
  return { config, db, box, log, fiber, clock: overrides.clock ?? systemClock, role: overrides.role };
}

let shared: Ctx | null = null;

/** Process-wide context for the web app (route handlers) and the worker. */
export function getContext(role: Ctx["role"] = "web"): Ctx {
  if (!shared) {
    loadDotEnvIfPresent();
    shared = createContext({ role });
  }
  return shared;
}

function loadDotEnvIfPresent(): void {
  // Next.js loads .env itself; the worker and scripts run under tsx and need this.
  const file = path.resolve(".env");
  if (!process.env.VOWD_SECRET_KEY && existsSync(file)) process.loadEnvFile(file);
}
