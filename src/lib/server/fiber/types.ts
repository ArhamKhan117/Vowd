// Subset of the fnn v0.10.1 JSON-RPC types Vowd uses (crates/fiber-lib/src/rpc/README.md).
// Integers are 0x-hex strings on the wire; amounts are shannons; expiries are ms timestamps.

export type Hex = string;

export interface NodeInfoResult {
  version: string;
  commit_hash?: string;
  pubkey: string;
  node_name?: string | null;
  addresses: string[];
  chain_hash: Hex;
  open_channel_auto_accept_min_ckb_funding_amount?: Hex;
  auto_accept_channel_ckb_funding_amount?: Hex;
  tlc_expiry_delta?: Hex;
  tlc_fee_proportional_millionths?: Hex;
  channel_count?: Hex;
  pending_channel_count?: Hex;
  peers_count?: Hex;
  /** The UDTs (stablecoins) this node's ckb.udt_whitelist allows in channels. */
  udt_cfg_infos?: { name?: string; script?: UdtScriptWire; auto_accept_amount?: Hex | null }[];
}

export interface OutPoint {
  tx_hash: Hex;
  index: Hex;
}

export interface Htlc {
  id: Hex;
  amount: Hex;
  payment_hash: Hex;
  expiry: Hex;
  forwarding_channel_id?: Hex | null;
  forwarding_tlc_id?: Hex | null;
  status: { Outbound?: string } | { Inbound?: string } | string;
}

/** fnn serialises ChannelState adjacently tagged; tolerate a bare string too. */
export type ChannelStateWire = string | { state_name: string; state_flags?: unknown };

export interface Channel {
  channel_id: Hex;
  is_public: boolean;
  is_acceptor?: boolean;
  channel_outpoint?: OutPoint | string | null;
  pubkey: string;
  state: ChannelStateWire;
  local_balance: Hex;
  offered_tlc_balance: Hex;
  remote_balance: Hex;
  received_tlc_balance: Hex;
  pending_tlcs: Htlc[];
  created_at: Hex;
  enabled: boolean;
  tlc_expiry_delta: Hex;
  tlc_fee_proportional_millionths: Hex;
  failure_detail?: string | null;
  /** The UDT (stablecoin) this channel carries; null or absent for a CKB channel. */
  funding_udt_type_script?: UdtScriptWire | null;
}

export interface UdtScriptWire {
  code_hash: Hex;
  hash_type: string;
  args: Hex;
}

export interface ListChannelsResult {
  channels: Channel[];
}

export type InvoiceStatus = "Open" | "Cancelled" | "Expired" | "Received" | "Paid";

export interface InvoiceResult {
  invoice_address: string;
  invoice: unknown;
  status?: InvoiceStatus;
}

export interface NewInvoiceParams {
  amount: Hex;
  description?: string;
  currency: "Fibb" | "Fibt" | "Fibd";
  payment_hash?: Hex;
  payment_preimage?: Hex;
  expiry?: Hex;
  final_expiry_delta?: Hex;
  hash_algorithm?: "ckb_hash" | "sha256";
  allow_mpp?: boolean;
  allow_trampoline_routing?: boolean;
  /** A stablecoin invoice: the UDT the payment is made in (absent: CKB). */
  udt_type_script?: UdtScriptWire;
}

export type PaymentStatus = "Created" | "Inflight" | "Success" | "Failed";

export interface PaymentResult {
  payment_hash: Hex;
  custom_records?: Record<string, Hex> | null;
  payment_preimage?: Hex | null;
  status: PaymentStatus;
  created_at: Hex;
  last_updated_at: Hex;
  failed_error?: string | null;
  fee: Hex;
}

export interface SendPaymentParams {
  target_pubkey?: string;
  amount?: Hex;
  payment_hash?: Hex;
  invoice?: string;
  tlc_expiry_limit?: Hex;
  max_fee_amount?: Hex;
  keysend?: boolean;
  custom_records?: Record<string, Hex>;
  hop_hints?: HopHint[];
  dry_run?: boolean;
}

export interface HopHint {
  pubkey: string;
  channel_outpoint: OutPoint | string;
  fee_rate: Hex;
  tlc_expiry_delta: Hex;
}

export function channelStateName(state: ChannelStateWire): string {
  return typeof state === "string" ? state : state.state_name;
}

export function tlcDirection(h: Htlc): "inbound" | "outbound" | "unknown" {
  if (typeof h.status === "string") return h.status.toLowerCase().includes("inbound") ? "inbound" : "outbound";
  if ("Inbound" in h.status) return "inbound";
  if ("Outbound" in h.status) return "outbound";
  return "unknown";
}
