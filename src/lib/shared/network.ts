// The CKB networks Vowd runs on. Every network-specific value lives here, so testnet and mainnet
// differ only by FIBER_MODE. The simulator behaves like testnet (test CKB, testnet formats).

export type Network = "testnet" | "mainnet";
export type FiberMode = Network | "sim";

export interface NetworkInfo {
  network: Network;
  /** Shown in banners and chips. */
  label: string;
  /** Fiber invoice prefix (fnn Currency: Fibt on testnet, Fibb on mainnet). */
  invoicePrefix: "fibt" | "fibb";
  /** The `currency` new_invoice must be given: fnn refuses any other on this chain. */
  invoiceCurrency: "Fibt" | "Fibb";
  /** CKB address prefix (bech32m human-readable part plus the separator). */
  addressPrefix: "ckt1" | "ckb1";
  /** Genesis block hash, as fnn reports it in node_info.chain_hash. */
  genesisHash: string;
  /** Public CKB RPC with the indexer, CORS open, used by default by the browser node and the server. */
  defaultCkbRpcUrl: string;
  explorerUrl: string;
  /** What a bond is paid in, in plain words. */
  assetWords: string;
}

export const NETWORKS: Record<Network, NetworkInfo> = {
  testnet: {
    network: "testnet",
    label: "Testnet",
    invoicePrefix: "fibt",
    invoiceCurrency: "Fibt",
    addressPrefix: "ckt1",
    genesisHash: "0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606",
    defaultCkbRpcUrl: "https://testnet.ckbapp.dev/",
    explorerUrl: "https://testnet.explorer.nervos.org",
    assetWords: "test CKB",
  },
  mainnet: {
    network: "mainnet",
    label: "Mainnet",
    invoicePrefix: "fibb",
    invoiceCurrency: "Fibb",
    addressPrefix: "ckb1",
    genesisHash: "0x92b197aa1fba0f63633922c61c92375c9c074a93e85963554f5499fe1450d0e5",
    defaultCkbRpcUrl: "https://mainnet.ckbapp.dev/",
    explorerUrl: "https://explorer.nervos.org",
    assetWords: "CKB",
  },
};

/** The chain a Fiber mode runs on; the simulator uses testnet formats. */
export function networkOf(mode: FiberMode): Network {
  return mode === "mainnet" ? "mainnet" : "testnet";
}

export function networkInfo(mode: FiberMode): NetworkInfo {
  return NETWORKS[networkOf(mode)];
}

/** True for a CKB address of this network (full bech32m address, secp256k1 or any lock). */
export function isAddressOn(mode: FiberMode, address: string): boolean {
  const prefix = networkInfo(mode).addressPrefix;
  return new RegExp(`^${prefix}[02-9ac-hj-np-z]{40,}$`).test(address);
}

/** True for a Fiber invoice of this network. */
export function isInvoiceOn(mode: FiberMode, invoice: string): boolean {
  return invoice.toLowerCase().startsWith(networkInfo(mode).invoicePrefix);
}

/** The network a Fiber invoice belongs to, or null for an unknown prefix. */
export function invoiceNetwork(invoice: string): Network | null {
  const s = invoice.toLowerCase();
  if (s.startsWith("fibt")) return "testnet";
  if (s.startsWith("fibb")) return "mainnet";
  return null;
}

/** The standard line under every guest message about what a bond is paid in. */
export function bondFootnote(mode: FiberMode): string {
  return networkOf(mode) === "mainnet" ? "Mainnet: real CKB, held in your own channel and released at check-in." : "Testnet: test CKB only.";
}

/** The deployment's Fiber mode for server code without a context (mail footers). */
export function deploymentMode(): FiberMode {
  const v = typeof process !== "undefined" ? process.env.FIBER_MODE : undefined;
  return v === "mainnet" || v === "sim" ? v : "testnet";
}
