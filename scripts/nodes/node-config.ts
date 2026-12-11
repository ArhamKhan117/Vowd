// fnn node config for Vowd's nodes, built from the fnn release's template for the chosen network.
import { readFileSync } from "node:fs";
import path from "node:path";
import { Document, parseDocument } from "yaml";
import { CKB_RPC_URL, HUB_TLC_EXPIRY_DELTA_MS, type NodeSpec } from "./lib";

export interface NodeConfigOptions {
  biscuitPublicKey?: string;
  /** Address the P2P and RPC listeners bind to (default 127.0.0.1; a separate receiving server binds its private address). */
  bindHost?: string;
  /** Which fnn release template to start from (default testnet). */
  network?: "testnet" | "mainnet";
  /** CKB RPC the node uses (default: CKB_RPC_URL on testnet; mainnet must name one, its template points at a local node). */
  ckbRpcUrl?: string;
  /**
   * fnn ckb.udt_whitelist entries (fnnWhitelistEntry in src/lib/shared/assets.ts) for a node that
   * carries stablecoin channels. Without it the node carries CKB only.
   */
  udtWhitelist?: Record<string, unknown>[];
  /** fnn rpc.enabled_modules; default: fnn's own list. A watchtower node runs only watchtower and info. */
  rpcModules?: string[];
}

/** What a config needs from a node: its name, ports and CKB auto-accept amounts. */
export type NodeConfigSpec = Pick<NodeSpec, "p2pPort" | "rpcPort" | "autoAcceptMinFunding" | "autoAcceptFunding"> & { name: string };

export function buildNodeConfig(spec: NodeConfigSpec, templateDir: string, opts: NodeConfigOptions = {}): string {
  const bind = opts.bindHost ?? "127.0.0.1";
  // Read with the failsafe schema so 0x-hex hashes stay strings, then restore real booleans and
  // decimal integers before writing (fnn's serde wants typed values there).
  const network = opts.network ?? "testnet";
  if (network === "mainnet" && !opts.ckbRpcUrl) throw new Error("a mainnet node config needs an explicit CKB RPC URL");
  const template = parseDocument(readFileSync(path.join(templateDir, network, "config.yml"), "utf8"), {
    schema: "failsafe",
  }).toJS() as Record<string, Record<string, unknown>>;
  const cfg = retype(template) as Record<string, Record<string, unknown>>;
  const fiber = cfg.fiber!;
  fiber.listening_addr = `/ip4/${bind}/tcp/${spec.p2pPort}`;
  // Private nodes: guests and the host connect to the hub directly, so no public bootnodes.
  fiber.bootnode_addrs = [];
  fiber.announce_listening_addr = false;
  fiber.announced_addrs = [];
  fiber.announced_node_name = `vowd-${spec.name}`;
  fiber.auto_announce_node = false;
  fiber.sync_network_graph = false;
  fiber.store_sync_writes = true;
  fiber.open_channel_auto_accept_min_ckb_funding_amount = Number(spec.autoAcceptMinFunding);
  fiber.auto_accept_channel_ckb_funding_amount = Number(spec.autoAcceptFunding);
  fiber.tlc_expiry_delta = HUB_TLC_EXPIRY_DELTA_MS;
  fiber.tlc_fee_proportional_millionths = 0;
  cfg.rpc = {
    listening_addr: `${bind}:${spec.rpcPort}`,
    ...(opts.biscuitPublicKey ? { biscuit_public_key: opts.biscuitPublicKey } : {}),
    ...(opts.rpcModules ? { enabled_modules: opts.rpcModules } : {}),
  };
  // CKB-only nodes drop the UDT whitelist the template ships with; stablecoin nodes list theirs.
  cfg.ckb = { rpc_url: opts.ckbRpcUrl ?? CKB_RPC_URL, ...(opts.udtWhitelist?.length ? { udt_whitelist: opts.udtWhitelist } : {}) };
  return new Document(cfg).toString({ lineWidth: 0 });
}

function retype(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(retype);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, retype(x)]));
  if (v === "true") return true;
  if (v === "false") return false;
  if (typeof v === "string" && /^\d+$/.test(v)) return Number(v);
  return v;
}
