// Receiving nodes Vowd itself configured. Only these may be plain http or on a private network;
// a host's own node URL is user-supplied and every call to it goes through the egress guard.
import { normalizeUrl } from "../auth/ssrf";
import type { Config } from "../config";

type NodeUrlConfig = Pick<Config, "FIBER_MODE" | "SIM_FIBER_URL" | "HOST_NODE_RPC_URL" | "VOWD_TRUSTED_NODE_RPC_URLS">;

/** Vowd's own demo host node: the simulator in sim mode, else the configured host node. */
export function demoNodeRpcUrl(config: Pick<Config, "FIBER_MODE" | "SIM_FIBER_URL" | "HOST_NODE_RPC_URL">): string {
  return config.FIBER_MODE === "sim" ? `${config.SIM_FIBER_URL.replace(/\/+$/, "")}/host` : config.HOST_NODE_RPC_URL;
}

/** The simulator's second receiving node, so a forfeit destination can be tried in SIMULATED mode. */
function simDestinationUrls(config: Pick<Config, "FIBER_MODE" | "SIM_FIBER_URL">): string[] {
  return config.FIBER_MODE === "sim" ? [`${config.SIM_FIBER_URL.replace(/\/+$/, "")}/dest`] : [];
}

/** Normalised URLs (so "http://10.0.0.3:41021" and "http://10.0.0.3:41021/" are the same node). */
export function trustedNodeUrls(config: NodeUrlConfig): string[] {
  const raw = [config.HOST_NODE_RPC_URL, demoNodeRpcUrl(config), ...simDestinationUrls(config), ...config.VOWD_TRUSTED_NODE_RPC_URLS];
  return [...new Set(raw.map((u) => normalizeUrl(u)).filter((u): u is string => u !== null))];
}

export function isTrustedNodeUrl(config: NodeUrlConfig, url: string): boolean {
  const n = normalizeUrl(url);
  return n !== null && trustedNodeUrls(config).includes(n);
}
