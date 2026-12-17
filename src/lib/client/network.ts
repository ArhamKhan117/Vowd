// The network this site was built for. Each Vowd site (testnet, mainnet) is its own deployment,
// so the pages know their network at build time; next.config.ts copies FIBER_MODE into it.
import { networkInfo, networkOf, type FiberMode, type NetworkInfo } from "@/lib/shared/network";
import { SITE_URLS } from "@/lib/shared/project-facts";

export const SITE_MODE: FiberMode = ((): FiberMode => {
  const v = process.env.NEXT_PUBLIC_VOWD_FIBER_MODE;
  return v === "mainnet" || v === "sim" ? v : "testnet";
})();

export const SITE_NETWORK: NetworkInfo = networkInfo(SITE_MODE);

export const isMainnetSite = networkOf(SITE_MODE) === "mainnet";

/** "test CKB" on testnet, "CKB" on mainnet. */
export const assetWords = SITE_NETWORK.assetWords;

/** Note after a USD figure: an estimate on mainnet, a label only on testnet. */
export const usdNote = isMainnetSite ? "(approximate)" : "(test CKB, label only)";

/** The Vowd sites for each network, from VOWD_NETWORK_LINKS at build time ("testnet=https://...,mainnet=https://..."). */
export const SITE_LINKS: { network: "testnet" | "mainnet"; url: string }[] = (process.env.NEXT_PUBLIC_VOWD_NETWORK_LINKS ?? "")
  .split(",")
  .map((p) => p.trim())
  .map((p) => /^(testnet|mainnet)=(https?:\/\/[^\s,]+)$/.exec(p))
  .filter((m): m is RegExpExecArray => m !== null)
  .map((m) => ({ network: m[1] as "testnet" | "mainnet", url: m[2]!.replace(/\/+$/, "") }));

/** This site's public address: from VOWD_NETWORK_LINKS when set, else Vowd's own domain for the network. */
export const SITE_URL: string =
  SITE_MODE === "sim"
    ? "http://localhost:41000"
    : (SITE_LINKS.find((l) => l.network === SITE_NETWORK.network)?.url ?? SITE_URLS[SITE_NETWORK.network]);
