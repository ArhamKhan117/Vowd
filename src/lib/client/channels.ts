// Tolerant readers for Fiber RPC results seen by the guest's browser node. The fiber-js type
// declarations lag the node (no pending_tlcs, outpoint typed as a string), and the simulator uses
// object outpoints, so everything is parsed from `unknown`.
import { assetOfUdtScript, type AssetId } from "@/lib/shared/assets";
import { SITE_NETWORK, assetWords } from "./network";

export interface ParsedTlc {
  paymentHash: string | null;
  amount: bigint;
  expiry: number | null;
  /** e.g. "Committed" or "RemoveAckConfirmed" (from { Outbound: ... } or { Inbound: ... }). */
  status: string;
}

export interface ParsedChannel {
  channelId: string;
  peer: string;
  /** e.g. "ChannelReady", "AwaitingChannelReady", "NegotiatingFunding". */
  state: string;
  outpoint: string | null;
  localBalance: bigint;
  offeredTlcBalance: bigint;
  remoteBalance: bigint;
  /** null when the node does not report pending TLCs. */
  pendingTlcs: ParsedTlc[] | null;
  createdAt: number;
  /** What the channel carries: "ckb", a registered stablecoin, or null for a UDT Vowd does not know. */
  asset: AssetId | null;
}

function rec(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function hexToBigint(v: unknown): bigint {
  if (typeof v === "bigint") return v;
  if (typeof v === "number" && Number.isFinite(v)) return BigInt(Math.trunc(v));
  if (typeof v === "string" && /^0x[0-9a-fA-F]+$/.test(v)) return BigInt(v);
  if (typeof v === "string" && /^\d+$/.test(v)) return BigInt(v);
  return 0n;
}

/** State may be a string or { state_name, state_flags }. */
export function channelStateName(state: unknown): string {
  if (typeof state === "string") return state;
  const r = rec(state);
  if (r && typeof r.state_name === "string") return r.state_name;
  return "Unknown";
}

/** Outpoints come as 0x-hex (tx hash + LE u32 index) from fnn or { tx_hash, index } from the sim. */
export function normalizeOutpoint(v: unknown): string | null {
  if (typeof v === "string" && v) return v;
  const r = rec(v);
  if (r && typeof r.tx_hash === "string") {
    const idx = Number(hexToBigint(r.index));
    const le = new Uint8Array(4);
    new DataView(le.buffer).setUint32(0, idx, true);
    return r.tx_hash + Array.from(le, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return null;
}

function parseTlc(v: unknown): ParsedTlc | null {
  const r = rec(v);
  if (!r) return null;
  const exp = r.expiry === undefined ? null : Number(hexToBigint(r.expiry));
  const st = rec(r.status);
  const status = typeof r.status === "string" ? r.status : st ? String(Object.values(st)[0] ?? "") : "";
  return {
    paymentHash: typeof r.payment_hash === "string" ? r.payment_hash : null,
    amount: hexToBigint(r.amount),
    expiry: exp,
    status,
  };
}

/** Resolved TLCs linger in pending_tlcs as Remove* for a while; only the rest still hold funds. */
export function isLiveTlc(t: ParsedTlc): boolean {
  return !t.status.includes("Remove");
}

export function parseChannel(v: unknown): ParsedChannel | null {
  const r = rec(v);
  if (!r || typeof r.channel_id !== "string") return null;
  const tlcs = Array.isArray(r.pending_tlcs)
    ? r.pending_tlcs.map(parseTlc).filter((t): t is ParsedTlc => t !== null && isLiveTlc(t))
    : null;
  return {
    channelId: r.channel_id,
    peer: typeof r.pubkey === "string" ? r.pubkey : typeof r.peer_id === "string" ? r.peer_id : "",
    state: channelStateName(r.state),
    outpoint: normalizeOutpoint(r.channel_outpoint),
    localBalance: hexToBigint(r.local_balance),
    offeredTlcBalance: hexToBigint(r.offered_tlc_balance),
    remoteBalance: hexToBigint(r.remote_balance),
    pendingTlcs: tlcs,
    createdAt: Number(hexToBigint(r.created_at)),
    asset: assetOfUdtScript(r.funding_udt_type_script ?? null),
  };
}

export function parseChannels(result: unknown): ParsedChannel[] {
  const r = rec(result);
  const list = r && Array.isArray(r.channels) ? r.channels : Array.isArray(result) ? result : [];
  return list.map(parseChannel).filter((c): c is ParsedChannel => c !== null);
}

const CLOSED_STATES = new Set(["Closed", "ShuttingDown"]);

/**
 * The channel to use with a peer for an asset (CKB by default): a ready one if any (largest local
 * balance), else the newest channel of that asset still being opened, else null. A channel of
 * another asset is never picked: its balance is in other units and it cannot carry this bond.
 */
export function pickChannel(channels: ParsedChannel[], peer?: string, asset: AssetId = "ckb"): ParsedChannel | null {
  const mine = channels.filter((c) => (peer ? c.peer === peer || c.peer === "" : true) && !CLOSED_STATES.has(c.state) && c.asset === asset);
  const ready = mine.filter((c) => c.state === "ChannelReady").sort((a, b) => (b.localBalance > a.localBalance ? 1 : -1));
  if (ready[0]) return ready[0];
  const opening = mine.sort((a, b) => b.createdAt - a.createdAt);
  return opening[0] ?? null;
}

/** Plain words for the channel state shown during setup (the raw state is shown beside it). */
export function channelStateLabel(state: string): string {
  switch (state) {
    case "NegotiatingFunding":
      return "Agreeing terms with Vowd's hub";
    case "CollaboratingFundingTx":
      return "Building the funding transaction";
    case "SigningCommitment":
    case "AwaitingTxSignatures":
      return "Signing the channel";
    case "AwaitingChannelReady":
      return `Waiting for CKB ${SITE_NETWORK.label.toLowerCase()} to confirm the channel`;
    case "WaitingForFunds":
      return `Waiting for the ${assetWords} to confirm on chain`;
    case "ChannelReady":
      return "Channel ready";
    case "ShuttingDown":
    case "Closed":
      return "Channel closed";
    default:
      return "Opening";
  }
}

/** Fiber payment statuses, tolerant of unknown values. */
export type PaymentStatus = "Created" | "Inflight" | "Success" | "Failed";

export function parsePaymentStatus(v: unknown): PaymentStatus | null {
  const r = rec(v);
  const s = r ? r.status : v;
  return s === "Created" || s === "Inflight" || s === "Success" || s === "Failed" ? s : null;
}

/** fnn errors are plain strings; a missing payment reads as "not found". */
export function isNotFoundError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /not\s*found|no such|unknown payment/i.test(msg);
}

/** A stablecoin channel's own CKB: its reserve (181 CKB measured on testnet) plus a 61 CKB change cell. */
export const STABLECOIN_CHANNEL_CKB = 243n * 100_000_000n;

/**
 * CKB the guest's side of a channel keeps back and returns when the channel closes. fnn does not
 * report it; measured on chain: a CKB channel funded with 500 shows 400 spendable on testnet and
 * mainnet, and a stablecoin channel keeps 181 CKB of its own.
 */
export function channelHeldBackCkb(asset: AssetId = "ckb"): bigint {
  return (asset === "ckb" ? 100n : 181n) * 100_000_000n;
}
/** Room for a CKB channel's change cell and fee on top of the funding amount. */
export const CKB_CHANNEL_MARGIN = 62n * 100_000_000n;

/**
 * True when on-chain funds can open the channel: CKB needs the amount plus change; a stablecoin
 * needs the token amount and enough CKB in total (plain cells plus the token cells' own capacity).
 */
export function fundsCoverChannel(f: { asset: AssetId; amount: bigint; plainCkb: bigint; udtBalance: bigint; udtCapacity: bigint }): boolean {
  if (f.asset === "ckb") return f.plainCkb >= f.amount + CKB_CHANNEL_MARGIN;
  return f.udtBalance >= f.amount && f.plainCkb + f.udtCapacity >= STABLECOIN_CHANNEL_CKB;
}
