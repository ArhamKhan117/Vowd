// Typed wrapper over one fnn node's JSON-RPC (real or simulated transport).
import { fromHex, toHex } from "@/lib/shared/units";
import { FiberRpcError, type FiberTransport, type Priority } from "./rpc";
import type {
  Channel,
  HopHint,
  Htlc,
  InvoiceResult,
  InvoiceStatus,
  ListChannelsResult,
  NewInvoiceParams,
  NodeInfoResult,
  OutPoint,
  PaymentResult,
  SendPaymentParams,
  UdtScriptWire,
} from "./types";
import { assetOfUdtScript, type AssetId } from "@/lib/shared/assets";

export interface NewHoldInvoice {
  amount: bigint;
  paymentHash: string;
  description: string;
  expirySeconds: number;
  finalExpiryDeltaMs: number;
  /** Required: a node on mainnet refuses Fibt and the reverse (network.ts invoiceCurrency). */
  currency: "Fibt" | "Fibb";
  /**
   * fnn v0.10.1 only lets a payer use hop hints when the invoice allows trampoline routing,
   * so invoices on a host node behind Vowd's hub (reached through a private channel) set it.
   */
  allowTrampolineRouting?: boolean;
  /** A stablecoin hold: the UDT's type script (assets.ts udtTypeScript); absent for CKB. */
  udtTypeScript?: UdtScriptWire | null;
}

export class FiberNode {
  constructor(readonly transport: FiberTransport) {}

  get name(): string {
    return this.transport.name;
  }

  nodeInfo(): Promise<NodeInfoResult> {
    return this.transport.call<NodeInfoResult>("node_info", []);
  }

  /** A hold invoice: payment_hash only, no preimage, sha256, explicit expiry and final delta, no MPP. */
  async newHoldInvoice(p: NewHoldInvoice): Promise<{ invoiceAddress: string }> {
    const params: NewInvoiceParams = {
      amount: toHex(p.amount),
      currency: p.currency,
      description: p.description,
      payment_hash: p.paymentHash,
      hash_algorithm: "sha256",
      expiry: toHex(p.expirySeconds),
      final_expiry_delta: toHex(p.finalExpiryDeltaMs),
      ...(p.allowTrampolineRouting ? { allow_trampoline_routing: true } : {}),
      ...(p.udtTypeScript ? { udt_type_script: p.udtTypeScript } : {}),
    };
    const res = await this.transport.call<InvoiceResult>("new_invoice", [params]);
    return { invoiceAddress: res.invoice_address };
  }

  /** Returns null when the node has no invoice for this hash. */
  async getInvoiceStatus(paymentHash: string): Promise<InvoiceStatus | null> {
    try {
      const res = await this.transport.call<InvoiceResult>("get_invoice", [{ payment_hash: paymentHash }]);
      return res.status ?? null;
    } catch (err) {
      if (err instanceof FiberRpcError && /not\s*found/i.test(err.message)) return null;
      throw err;
    }
  }

  /** Door cancels pass a short timeout: the worker retries anything left in cancel_requested. */
  async cancelInvoice(paymentHash: string, priority: Priority = "normal", timeoutMs?: number): Promise<InvoiceStatus | null> {
    const res = await this.transport.call<InvoiceResult>("cancel_invoice", [{ payment_hash: paymentHash }], { priority, timeoutMs });
    return res?.status ?? null;
  }

  async settleInvoice(paymentHash: string, preimage: string): Promise<void> {
    await this.transport.call("settle_invoice", [{ payment_hash: paymentHash, payment_preimage: preimage }]);
  }

  /** Open channels, or with includeClosed also the ones that have closed (for tracing settlements). */
  async listChannels(pubkey?: string, opts: { includeClosed?: boolean } = {}): Promise<Channel[]> {
    const params: Record<string, unknown> = pubkey ? { pubkey } : {};
    if (opts.includeClosed) params.include_closed = true;
    const res = await this.transport.call<ListChannelsResult>("list_channels", [params]);
    return res.channels;
  }

  /** Peers connected right now (their node pubkeys, as fnn reports them: hex without 0x). */
  async listPeers(): Promise<string[]> {
    const res = await this.transport.call<{ peers: { pubkey: string }[] }>("list_peers", []);
    return res.peers.map((p) => p.pubkey.toLowerCase());
  }

  /**
   * Closes a channel on chain from this node's latest state. Used only for a guest channel whose
   * browser state is gone, so its money can come back to the guest (wallet recovery).
   */
  async forceCloseChannel(channelId: string): Promise<void> {
    await this.transport.call("shutdown_channel", [{ channel_id: channelId, force: true }]);
  }

  sendPayment(params: SendPaymentParams): Promise<PaymentResult> {
    return this.transport.call<PaymentResult>("send_payment", [params]);
  }

  async getPayment(paymentHash: string): Promise<PaymentResult | null> {
    try {
      return await this.transport.call<PaymentResult>("get_payment", [{ payment_hash: paymentHash }]);
    } catch (err) {
      if (err instanceof FiberRpcError && /not\s*found/i.test(err.message)) return null;
      throw err;
    }
  }

  async listPayments(p: { limit?: number; after?: string | null } = {}): Promise<{ payments: PaymentResult[]; last_cursor: string | null }> {
    return this.transport.call("list_payments", [
      { ...(p.limit ? { limit: toHex(p.limit) } : {}), ...(p.after ? { after: p.after } : {}) },
    ]);
  }

  /** Note: fnn refuses update_channel on private channels; set fee and delta at open_channel. */
  async updateChannel(channelId: string, p: { tlcExpiryDeltaMs?: number; feeProportionalMillionths?: number }): Promise<void> {
    await this.transport.call("update_channel", [
      {
        channel_id: channelId,
        ...(p.tlcExpiryDeltaMs !== undefined ? { tlc_expiry_delta: toHex(p.tlcExpiryDeltaMs) } : {}),
        ...(p.feeProportionalMillionths !== undefined
          ? { tlc_fee_proportional_millionths: toHex(p.feeProportionalMillionths) }
          : {}),
      },
    ]);
  }
}

/** A TLC that is still live (not removed and acknowledged, which fnn keeps listing for a while). */
export function isLiveTlc(status: Htlc["status"]): boolean {
  const s = typeof status === "string" ? status : JSON.stringify(status);
  return !/Remove/i.test(s);
}

/** Finds the live pending TLC for a payment hash in a set of channels; returns its expiry (ms). */
export function findPendingTlc(
  channels: Channel[],
  paymentHash: string,
): { channel: Channel; expiry: number; amount: bigint } | null {
  for (const channel of channels) {
    for (const tlc of channel.pending_tlcs ?? []) {
      if (tlc.payment_hash.toLowerCase() === paymentHash.toLowerCase() && isLiveTlc(tlc.status)) {
        return { channel, expiry: Number(fromHex(tlc.expiry)), amount: fromHex(tlc.amount) };
      }
    }
  }
  return null;
}

/** Live pending TLC count on a set of channels (for the 125-per-direction cap). */
export function liveTlcCount(channels: Channel[]): number {
  return channels.reduce((n, c) => n + (c.pending_tlcs ?? []).filter((t) => isLiveTlc(t.status)).length, 0);
}

/** Stable string form of a channel outpoint for storage; parse back with parseOutpoint. */
export function outpointString(op: OutPoint | string | null | undefined): string | null {
  if (!op) return null;
  return typeof op === "string" ? op : JSON.stringify({ tx_hash: op.tx_hash, index: op.index });
}

/** Returns the outpoint in the same wire form fnn reported it in. */
export function parseOutpoint(stored: string): OutPoint | string {
  return stored.startsWith("{") ? (JSON.parse(stored) as OutPoint) : stored;
}

/** Last-hop hint so a guest's browser node can route to a private hub-to-host channel. */
export function hopHint(args: { hubPubkey: string; outpoint: string; tlcExpiryDeltaMs: number }): HopHint {
  return {
    pubkey: args.hubPubkey,
    channel_outpoint: parseOutpoint(args.outpoint),
    fee_rate: "0x0",
    tlc_expiry_delta: toHex(args.tlcExpiryDeltaMs),
  };
}

/** The asset a channel carries: "ckb", a registered stablecoin, or null for a UDT Vowd does not know. */
export function channelAsset(c: Pick<Channel, "funding_udt_type_script">): AssetId | null {
  return assetOfUdtScript(c.funding_udt_type_script ?? null);
}
