// What a bond can be paid in. CKB is the default; a deployment may also enable one stablecoin, a
// UDT (user-defined token) that Fiber carries in its own channels. Every asset-specific value
// (symbol, decimals, type script, cell deps) lives here, so the server, the guest's browser node
// and Vowd's node configs agree on it.
//
// Amounts are always integers in the asset's base unit: shannons for CKB (8 decimals), the token's
// smallest unit for a UDT. Fiber itself never applies decimals.
import type { Network } from "./network";

export type AssetId = "ckb" | "rusd" | "vusd" | "usdi";
export type StablecoinId = Exclude<AssetId, "ckb">;

/** A CKB script in Vowd's camelCase form. */
export interface ScriptRef {
  codeHash: string;
  hashType: "type" | "data" | "data1" | "data2";
  args: string;
}

/** A Fiber RPC script (snake_case), as in open_channel.funding_udt_type_script and new_invoice.udt_type_script. */
export interface RpcScript {
  code_hash: string;
  hash_type: string;
  args: string;
}

/** A cell dep as fnn's udt_whitelist takes it: by type id (follows upgrades) or by out point. */
export type FnnCellDep =
  | { type_id: RpcScript }
  | { cell_dep: { out_point: { tx_hash: string; index: string }; dep_type: "code" | "dep_group" } };

export interface UdtInfo {
  script: ScriptRef;
  cellDeps: FnnCellDep[];
}

export interface AssetInfo {
  id: AssetId;
  /** Shown beside amounts: "CKB", "RUSD". */
  symbol: string;
  /** Plain name for forms and help text. */
  name: string;
  decimals: number;
  /** The chain the asset exists on; CKB exists on both. */
  networks: readonly Network[];
  /** null for CKB itself. */
  udt: UdtInfo | null;
  /** Pegged to the US dollar. */
  usdPegged: boolean;
  /** A token Vowd issued itself on testnet to stand in for a real stablecoin; always labelled. */
  standInFor?: StablecoinId;
  /** Where its tokens come from, in plain words (shown to operators and on the testnet page). */
  source: string;
}

const TYPE_ID_CODE_HASH = "0x00000000000000000000000000000000000000000000000000545950455f4944";
/** The xUDT script on CKB testnet (RFC 0052), used by Vowd's stand-in. */
const TESTNET_XUDT_CODE_HASH = "0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb";

export const ASSETS: Record<AssetId, AssetInfo> = {
  ckb: {
    id: "ckb",
    symbol: "CKB",
    name: "CKB",
    decimals: 8,
    networks: ["testnet", "mainnet"],
    udt: null,
    usdPegged: false,
    source: "Native CKB.",
  },
  // Stable++ RUSD on testnet, exactly as fnn v0.10.1 and fiber-js 0.10.1 whitelist it.
  rusd: {
    id: "rusd",
    symbol: "RUSD",
    name: "RUSD (Stable++)",
    decimals: 8,
    networks: ["testnet"],
    udt: {
      script: {
        codeHash: "0x1142755a044bf2ee358cba9f2da187ce928c91cd4dc8692ded0337efa677d21a",
        hashType: "type",
        args: "0x878fcc6f1f08d48e87bb1c3b3d5083f23f8a39c5d5c764f253b55b998526439b",
      },
      cellDeps: [{ type_id: { code_hash: TYPE_ID_CODE_HASH, hash_type: "type", args: "0x97d30b723c0b2c66e9cb8d4d0df4ab5d7222cbb00d4a9a2055ce2e5d7f0d8b0f" } }],
    },
    usdPegged: true,
    source: "Stable++ testnet faucet (20 RUSD per claim, wallet sign-in required).",
  },
  // Vowd's own testnet token: an xUDT whose owner is Vowd's issuer key, so Vowd can mint it for
  // guests. It behaves exactly like RUSD in Fiber (same decimals, a whitelisted UDT channel).
  vusd: {
    id: "vusd",
    symbol: "vUSD",
    name: "Vowd test dollar",
    decimals: 8,
    networks: ["testnet"],
    udt: {
      script: {
        codeHash: TESTNET_XUDT_CODE_HASH,
        hashType: "type",
        args: "0x435d5aab9f17c83a5c9b07aa1a667082a2e444823718e2f90651fe19e9eadda4",
      },
      cellDeps: [{ type_id: { code_hash: TYPE_ID_CODE_HASH, hash_type: "type", args: "0x44ec8b96663e06cc94c8c468a4d46d7d9af69eaf418f6390c9f11bb763dda0ae" } }],
    },
    usdPegged: true,
    standInFor: "rusd",
    source: "Issued by Vowd on testnet only (scripts/nodes/stablecoin.ts).",
  },
  // USDI on mainnet, exactly as fnn v0.10.1 whitelists it. Registered, but off unless enabled.
  usdi: {
    id: "usdi",
    symbol: "USDI",
    name: "USDI",
    decimals: 6,
    networks: ["mainnet"],
    udt: {
      script: {
        codeHash: "0xbfa35a9c38a676682b65ade8f02be164d48632281477e36f8dc2f41f79e56bfc",
        hashType: "type",
        args: "0xd591ebdc69626647e056e13345fd830c8b876bb06aa07ba610479eb77153ea9f",
      },
      cellDeps: [{ type_id: { code_hash: TYPE_ID_CODE_HASH, hash_type: "type", args: "0x9105ea69838511ca609518d27855c53fed1b5ffaff4cfb334f58b40627d211c4" } }],
    },
    usdPegged: true,
    source: "Bought or bridged on mainnet.",
  },
};

export function isAssetId(v: unknown): v is AssetId {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(ASSETS, v);
}

export function assetInfo(id: AssetId): AssetInfo {
  return ASSETS[id];
}

/**
 * The stablecoin a deployment offers, from its configuration (VOWD_STABLECOIN), or null when none
 * is enabled. An asset of another network is refused; nothing is on by default.
 */
export function resolveStablecoin(network: Network, configured: string | undefined): AssetInfo | null {
  const v = (configured ?? "").trim().toLowerCase();
  if (!v || v === "off" || v === "none") return null;
  if (!isAssetId(v) || v === "ckb") throw new Error(`Unknown stablecoin "${configured}" (known: rusd, vusd, usdi)`);
  const a = ASSETS[v];
  if (!a.networks.includes(network)) throw new Error(`${a.symbol} does not exist on ${network}`);
  return a;
}

// ---- amounts ----

/** Parses "12.5" into base units with the asset's decimals; refuses more precision than it has. */
export function parseAmount(asset: AssetInfo, value: number | string): bigint {
  const s = typeof value === "number" ? numberToPlain(value) : value.trim();
  const m = /^(\d+)(?:\.(\d*))?$/.exec(s);
  if (!m) throw new Error(`Invalid ${asset.symbol} amount: ${value}`);
  const frac = m[2] ?? "";
  if (frac.length > asset.decimals) throw new Error(`${asset.symbol} has at most ${asset.decimals} decimals`);
  return BigInt(m[1]!) * 10n ** BigInt(asset.decimals) + BigInt(frac.padEnd(asset.decimals, "0") || "0");
}

function numberToPlain(n: number): string {
  if (!Number.isFinite(n) || n < 0) return String(n);
  // Avoid exponent notation for small or large numbers.
  return n.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 20 });
}

/** "1,234.5" (no symbol); trailing zeros dropped, grouping on the whole part. */
export function amountString(asset: AssetInfo, base: bigint | string): string {
  const v = BigInt(base);
  const sign = v < 0n ? "-" : "";
  const abs = v < 0n ? -v : v;
  const unit = 10n ** BigInt(asset.decimals);
  const whole = abs / unit;
  const frac = asset.decimals ? (abs % unit).toString().padStart(asset.decimals, "0").replace(/0+$/, "") : "";
  return `${sign}${whole.toLocaleString("en-US")}${frac ? "." + frac : ""}`;
}

/** "12.5 RUSD", "100 CKB". */
export function formatAmount(asset: AssetInfo, base: bigint | string): string {
  return `${amountString(asset, base)} ${asset.symbol}`;
}

/** Base units as a plain number in whole tokens (for inputs and charts; not for money maths). */
export function amountNumber(asset: AssetInfo, base: bigint | string): number {
  return Number(amountString(asset, base).replace(/,/g, ""));
}

// ---- scripts ----

export function toRpcScript(s: ScriptRef): RpcScript {
  return { code_hash: s.codeHash.toLowerCase(), hash_type: s.hashType, args: s.args.toLowerCase() };
}

/** The asset's type script for Fiber RPC (open_channel, new_invoice), or null for CKB. */
export function udtTypeScript(asset: AssetInfo): RpcScript | null {
  return asset.udt ? toRpcScript(asset.udt.script) : null;
}

function readScript(v: unknown): RpcScript | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const code = r.code_hash ?? r.codeHash;
  const type = r.hash_type ?? r.hashType;
  const args = r.args;
  if (typeof code !== "string" || typeof type !== "string" || typeof args !== "string") return null;
  return { code_hash: code.toLowerCase(), hash_type: type.toLowerCase(), args: args.toLowerCase() };
}

export function sameScript(a: unknown, b: unknown): boolean {
  const x = readScript(a);
  const y = readScript(b);
  return !!x && !!y && x.code_hash === y.code_hash && x.hash_type === y.hash_type && x.args === y.args;
}

/**
 * Which asset a channel or invoice carries, from its UDT type script (null or missing: CKB).
 * Returns null for a UDT Vowd does not know, so it is never mistaken for CKB.
 */
export function assetOfUdtScript(script: unknown): AssetId | null {
  if (script === null || script === undefined) return "ckb";
  for (const a of Object.values(ASSETS)) {
    if (a.udt && sameScript(toRpcScript(a.udt.script), script)) return a.id;
  }
  return null;
}

/** The asset's entry for fnn's ckb.udt_whitelist (also appended to the browser node's config). */
export function fnnWhitelistEntry(asset: AssetInfo, autoAcceptAmount: bigint): Record<string, unknown> {
  if (!asset.udt) throw new Error("CKB is not a UDT");
  const s = toRpcScript(asset.udt.script);
  return {
    name: asset.id === "vusd" ? "VOWD_TEST_USD" : asset.symbol,
    // fnn matches args as a regular expression: anchor it so only this exact token matches.
    script: { code_hash: s.code_hash, hash_type: s.hash_type, args: `^${s.args}$` },
    cell_deps: asset.udt.cellDeps,
    auto_accept_amount: Number(autoAcceptAmount),
  };
}

/**
 * The same entry with every number as a string, for YAML documents parsed with the failsafe
 * schema (the browser node's config), which can only write strings.
 */
export function failsafeYamlValue(v: unknown): unknown {
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (Array.isArray(v)) return v.map(failsafeYamlValue);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, failsafeYamlValue(x)]));
  return v;
}

/** "5 vUSD" or "100 CKB": an amount in a bond's asset (absent: CKB, formatted exactly like formatCkb). */
export function formatBond(base: bigint | string, assetId?: AssetId | null): string {
  return formatAmount(ASSETS[assetId ?? "ckb"], base);
}

/** The line under a stablecoin bond saying what the token is on this network; null for CKB. */
export function stablecoinFootnote(assetId?: AssetId | null): string | null {
  if (!assetId || assetId === "ckb") return null;
  const a = ASSETS[assetId];
  if (a.standInFor) return `Testnet: ${a.symbol} is Vowd's test dollar, standing in for ${ASSETS[a.standInFor].symbol}.`;
  return a.networks.includes("mainnet") ? null : `Testnet: ${a.symbol} on testnet.`;
}

/**
 * "100 CKB (test CKB)" or "5 vUSD (Vowd's test dollar)": a bond with what it is paid in, for emails
 * and calendar text. `ckbWords` is the network's words for CKB (NetworkInfo.assetWords).
 */
export function bondPhrase(base: bigint | string, assetId: AssetId | null | undefined, ckbWords: string): string {
  const a = ASSETS[assetId ?? "ckb"];
  if (!a.udt) return `${formatAmount(a, base)} (${ckbWords})`;
  return `${formatAmount(a, base)} (${a.standInFor ? "Vowd's test dollar" : a.name})`;
}
