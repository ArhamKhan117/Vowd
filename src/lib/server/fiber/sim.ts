// In-memory simulation of the Fiber behaviour Vowd depends on, for tests and offline UI work.
// It models one hub, any number of receiving nodes (host nodes) and browser payers, with an
// injectable clock. Behaviour follows fnn v0.10.1 as read from source:
// - hold invoice: payment_hash only; Open -> Received when the TLC arrives; settle needs Received
//   and the matching sha256 preimage; cancel works on Open, Expired and Received (no preimage).
// - payer adds R = 4 h when tlc_expiry_limit is pinned (else a random multiple of 4 h).
// - each hop adds the hub's tlc_expiry_delta to the upstream TLC.
// - the receiver fails a held TLC back at expiry - 161 min.
// - a TLC change reaches an offline payer only when it comes back online.
// - stablecoin (UDT) channels: with udtScripts, every payer and receiver also has one channel per
//   UDT next to its CKB channel; an invoice with udt_type_script moves only that asset.
// It is NOT a Fiber implementation; anything labelled SIM in the UI runs on this.
import { createHash, randomBytes } from "node:crypto";
import { ASSETS, toRpcScript, type RpcScript } from "@/lib/shared/assets";
import { fromHex, toHex } from "@/lib/shared/units";
import { FiberRpcError, type FiberTransport } from "./rpc";
import type { Channel, Htlc, InvoiceStatus, PaymentStatus } from "./types";

const HOUR = 3_600_000;
const FAILBACK_MS = 161 * 60_000;

/** "" for CKB, else the UDT type script in a stable form. */
function udtKey(script: unknown): string {
  if (!script || typeof script !== "object") return "";
  const r = script as Record<string, unknown>;
  return `${String(r.code_hash ?? "").toLowerCase()}|${String(r.hash_type ?? "").toLowerCase()}|${String(r.args ?? "").toLowerCase()}`;
}

/** The testnet stablecoins a simulator can carry (pass them as udtScripts; none by default). */
export const TESTNET_SIM_UDTS: RpcScript[] = [ASSETS.vusd, ASSETS.rusd].map((a) => toRpcScript(a.udt!.script));
const SIM_UDT_UNIT = 100_000_000n;

interface SimInvoice {
  /** "" for CKB. */
  udt: string;
  receiver: string;
  paymentHash: string;
  amount: bigint;
  createdAt: number;
  expirySeconds: number | null;
  finalExpiryDeltaMs: number;
  status: InvoiceStatus;
  preimage?: string;
  address: string;
}

interface SimTlc {
  udt: string;
  paymentHash: string;
  amount: bigint;
  payer: string; // payer pubkey
  receiver: string; // receiving node name
  finalExpiry: number; // X, on the receiving hop
  upstreamExpiry: number; // on the payer -> hub channel
  /** Resolution already applied on the receiver side but not yet delivered to an offline payer. */
  pendingResolution?: "fulfill" | "fail";
  resolved?: "fulfill" | "fail";
  failBackByReceiver?: boolean;
}

interface SimPayer {
  pubkey: string;
  online: boolean;
  channelId: string;
  balance: bigint; // payer local balance on its hub channel
  /** Local balance on the payer's UDT channel to the hub, per UDT. */
  udt: Map<string, { channelId: string; balance: bigint }>;
  payments: Map<string, { status: PaymentStatus; preimage?: string; createdAt: number; updatedAt: number; error?: string }>;
}

export interface SimFault {
  unreachable?: boolean;
  http429Count?: number;
}

export class SimFiberNetwork {
  readonly hubPubkey = "02" + "ab".repeat(32);
  readonly hubTlcExpiryDeltaMs: number;
  private readonly receivers = new Map<string, { pubkey: string; channelId: string; balance: bigint; hubBalance: bigint; udt: Map<string, { channelId: string; balance: bigint; hubBalance: bigint }> }>();
  /** UDTs this network carries (fnn's udt_whitelist): one channel each next to the CKB one. */
  readonly udtScripts: RpcScript[];
  private readonly invoices = new Map<string, SimInvoice>();
  private readonly tlcs = new Map<string, SimTlc>();
  private readonly payers = new Map<string, SimPayer>();
  private readonly hubKeysends = new Map<string, { status: PaymentStatus; target: string; amount: bigint; at: number; records: Record<string, string> | null }>();
  readonly faults = new Map<string, SimFault>();
  readonly calls: { node: string; method: string; at: number }[] = [];

  constructor(private readonly now: () => number = Date.now, opts: { hubTlcExpiryDeltaMs?: number; udtScripts?: RpcScript[] } = {}) {
    this.hubTlcExpiryDeltaMs = opts.hubTlcExpiryDeltaMs ?? 4 * HOUR;
    this.udtScripts = opts.udtScripts ?? [];
    this.addReceiver("hub");
  }

  addReceiver(name: string, hubFunding = 3000n * 100_000_000n): string {
    const pubkey = name === "hub" ? this.hubPubkey : "03" + createHash("sha256").update(name).digest("hex");
    const udt = new Map(this.udtScripts.map((sc) => [udtKey(sc), { channelId: rand32(), balance: 0n, hubBalance: 1000n * SIM_UDT_UNIT }] as const));
    this.receivers.set(name, { pubkey, channelId: rand32(), balance: 100n * 100_000_000n, hubBalance: hubFunding, udt });
    return pubkey;
  }

  addPayer(opts: { online?: boolean; balance?: bigint } = {}): string {
    const pubkey = "02" + randomBytes(32).toString("hex");
    this.payers.set(pubkey, {
      pubkey,
      online: opts.online ?? true,
      channelId: rand32(),
      balance: opts.balance ?? 400n * 100_000_000n,
      udt: new Map(this.udtScripts.map((sc) => [udtKey(sc), { channelId: rand32(), balance: 20n * SIM_UDT_UNIT }] as const)),
      payments: new Map(),
    });
    return pubkey;
  }

  setPayerOnline(pubkey: string, online: boolean): void {
    const p = this.mustPayer(pubkey);
    p.online = online;
    if (online) this.deliverToPayer(p);
  }

  /** What the guest's browser node does: send_payment(invoice, tlc_expiry_limit). */
  pay(payerPubkey: string, invoiceAddress: string, tlcExpiryLimitMs?: number): { status: PaymentStatus; paymentHash: string } {
    const payer = this.mustPayer(payerPubkey);
    const inv = [...this.invoices.values()].find((i) => i.address === invoiceAddress);
    if (!inv) throw new Error("invoice not found");
    if (!payer.online) throw new Error("payer offline");
    this.refreshExpiry(inv);
    if (inv.status !== "Open") throw new Error(`invoice is ${inv.status}`);
    const payerUdt = inv.udt ? payer.udt.get(inv.udt) : null;
    if (inv.udt && !payerUdt) throw new Error("Failed to build route, PathFind error: no path found");
    if ((payerUdt ? payerUdt.balance : payer.balance) < inv.amount) throw new Error("insufficient balance");
    const hop = inv.receiver === "hub" ? 0 : this.hubTlcExpiryDeltaMs;
    let reserve = 4 * HOUR;
    if (tlcExpiryLimitMs === undefined) {
      // Default limit is 14 days: R is a random multiple of 4 h.
      const slots = Math.floor((14 * 24 * HOUR - hop - inv.finalExpiryDeltaMs) / (4 * HOUR));
      reserve = 4 * HOUR * (1 + Math.floor(Math.random() * Math.max(1, slots)));
    } else if (tlcExpiryLimitMs < inv.finalExpiryDeltaMs + 4 * HOUR + hop) {
      throw new Error("tlc_expiry_limit too small for this route");
    }
    const t = this.now();
    const finalExpiry = t + inv.finalExpiryDeltaMs + reserve;
    if (payerUdt) payerUdt.balance -= inv.amount;
    else payer.balance -= inv.amount;
    this.tlcs.set(inv.paymentHash, {
      udt: inv.udt,
      paymentHash: inv.paymentHash,
      amount: inv.amount,
      payer: payerPubkey,
      receiver: inv.receiver,
      finalExpiry,
      upstreamExpiry: finalExpiry + hop,
    });
    inv.status = "Received";
    payer.payments.set(inv.paymentHash, { status: "Inflight", createdAt: t, updatedAt: t });
    return { status: "Inflight", paymentHash: inv.paymentHash };
  }

  payerPayment(payerPubkey: string, paymentHash: string) {
    return this.mustPayer(payerPubkey).payments.get(paymentHash) ?? null;
  }

  /** The payer's local balance on its CKB channel, or on its channel for `udt` (a type script). */
  payerBalance(payerPubkey: string, udt?: RpcScript): bigint {
    const p = this.mustPayer(payerPubkey);
    return udt ? (p.udt.get(udtKey(udt))?.balance ?? 0n) : p.balance;
  }

  /** What a receiving node holds on its channel from the hub, in CKB or in `udt`. */
  receiverBalance(name: string, udt?: RpcScript): bigint {
    const r = this.receivers.get(name);
    return udt ? (r?.udt.get(udtKey(udt))?.balance ?? 0n) : (r?.balance ?? 0n);
  }

  /** Advance background behaviour: receiver fail-back near expiry. Call after moving the clock. */
  tick(): void {
    const t = this.now();
    for (const tlc of this.tlcs.values()) {
      if (tlc.resolved || tlc.pendingResolution) continue;
      if (tlc.finalExpiry - FAILBACK_MS <= t) {
        const inv = this.invoices.get(tlc.paymentHash);
        if (inv && !inv.preimage) {
          inv.status = "Cancelled";
          tlc.failBackByReceiver = true;
          this.resolve(tlc, "fail");
        }
      }
    }
  }

  transport(nodeName: string): FiberTransport {
    return {
      name: `sim:${nodeName}`,
      call: async <T>(method: string, params: unknown[] = []): Promise<T> => {
        this.calls.push({ node: nodeName, method, at: this.now() });
        const fault = this.faults.get(nodeName);
        if (fault?.unreachable) throw new FiberRpcError(method, "unreachable (sim)");
        if (fault?.http429Count && fault.http429Count > 0) {
          fault.http429Count--;
          throw new FiberRpcError(method, "HTTP 429", undefined, 429);
        }
        this.tick();
        return this.handle(nodeName, method, (params[0] ?? {}) as Record<string, unknown>) as T;
      },
    };
  }

  private handle(node: string, method: string, p: Record<string, unknown>): unknown {
    const recv = this.receivers.get(node);
    if (!recv) throw new FiberRpcError(method, `unknown sim node ${node}`, -1);
    switch (method) {
      case "node_info":
        return {
          version: "0.10.1-sim",
          pubkey: recv.pubkey,
          addresses: [],
          chain_hash: "0x" + "00".repeat(32),
          tlc_expiry_delta: toHex(this.hubTlcExpiryDeltaMs),
          tlc_fee_proportional_millionths: "0x0",
          peers_count: toHex(this.payers.size + this.receivers.size - 1),
          channel_count: toHex(node === "hub" ? this.payers.size + this.receivers.size - 1 : 1),
          udt_cfg_infos: this.udtScripts.map((sc) => ({ name: "SIM_UDT", script: sc, auto_accept_amount: "0x0", cell_deps: [] })),
        };
      case "new_invoice": {
        const hash = String(p.payment_hash ?? "");
        if (!/^0x[0-9a-f]{64}$/.test(hash)) throw new FiberRpcError(method, "payment_hash required (hold invoice)", -32602);
        if (p.payment_preimage) throw new FiberRpcError(method, "preimage and hash are exclusive", -32602);
        if (this.invoices.has(hash)) throw new FiberRpcError(method, "Duplicated invoice found", -32602);
        const fed = Number(fromHex(String(p.final_expiry_delta ?? toHex(160 * 60_000))));
        if (fed < 160 * 60_000 || fed > 14 * 24 * HOUR) throw new FiberRpcError(method, "invalid final_expiry_delta", -32602);
        const udt = udtKey(p.udt_type_script);
        if (udt && !this.udtScripts.some((sc) => udtKey(sc) === udt)) throw new FiberRpcError(method, "UDT not in whitelist", -32602);
        const address = `fibt${randomBytes(20).toString("hex")}sim`;
        this.invoices.set(hash, {
          udt,
          receiver: node,
          paymentHash: hash,
          amount: fromHex(String(p.amount)),
          createdAt: this.now(),
          expirySeconds: p.expiry ? Number(fromHex(String(p.expiry))) : null,
          finalExpiryDeltaMs: fed,
          status: "Open",
          address,
        });
        return { invoice_address: address, invoice: { data: { payment_hash: hash } } };
      }
      case "get_invoice": {
        const inv = this.mustInvoice(method, node, String(p.payment_hash));
        this.refreshExpiry(inv);
        return { invoice_address: inv.address, invoice: {}, status: inv.status };
      }
      case "cancel_invoice": {
        const inv = this.mustInvoice(method, node, String(p.payment_hash));
        this.refreshExpiry(inv);
        // Exact fnn v0.10.1 messages (invoice/store.rs CancelInvoiceError).
        if (inv.status === "Paid") throw new FiberRpcError(method, "invoice can not be canceled, current status: Paid", -32602);
        if (inv.preimage) throw new FiberRpcError(method, "invoice can not be canceled because payment preimage already exists", -32602);
        if (inv.status === "Cancelled") throw new FiberRpcError(method, "invoice can not be canceled, current status: Cancelled", -32602);
        inv.status = "Cancelled";
        const tlc = this.tlcs.get(inv.paymentHash);
        if (tlc && !tlc.resolved && !tlc.pendingResolution) this.resolve(tlc, "fail");
        return { invoice_address: inv.address, invoice: {}, status: inv.status };
      }
      case "settle_invoice": {
        const inv = this.mustInvoice(method, node, String(p.payment_hash));
        const pre = String(p.payment_preimage ?? "");
        // Exact fnn v0.10.1 messages (SettleInvoiceError).
        const settleRefusal: Partial<Record<InvoiceStatus, string>> = {
          Open: "Invoice is still open",
          Cancelled: "Invoice is already cancelled",
          Expired: "Invoice is already expired",
          Paid: "Invoice is already paid",
        };
        if (inv.status !== "Received") throw new FiberRpcError(method, settleRefusal[inv.status] ?? "Invoice not found", -32602);
        const h = "0x" + createHash("sha256").update(Buffer.from(pre.slice(2), "hex")).digest("hex");
        if (h !== inv.paymentHash) throw new FiberRpcError(method, "Hash mismatch", -32602);
        inv.preimage = pre;
        const tlc = this.tlcs.get(inv.paymentHash);
        // Observed on testnet: when the hub itself receives and the payer is offline, the invoice
        // stays Received until the payer reconnects; a host node behind the hub is paid at once
        // because the hub fronts the amount.
        const payerOffline = tlc ? !this.mustPayer(tlc.payer).online : false;
        inv.status = node === "hub" && payerOffline ? "Received" : "Paid";
        if (tlc) this.resolve(tlc, "fulfill");
        return null;
      }
      case "list_channels":
        return { channels: this.channelsFor(node, p.pubkey ? String(p.pubkey) : undefined) };
      case "update_channel":
        return null;
      case "send_payment": {
        if (node !== "hub" || !p.keysend) throw new FiberRpcError(method, "sim supports hub keysend only", -32602);
        // Same rule as fnn v0.10.1 payment.rs.
        if (p.payment_hash) throw new FiberRpcError(method, "keysend payment should not have payment_hash", -32602);
        const target = [...this.receivers.entries()].find(([, r]) => r.pubkey === p.target_pubkey);
        if (!target) throw new FiberRpcError(method, "no route", -32602);
        const amount = fromHex(String(p.amount));
        const hash = "0x" + randomBytes(32).toString("hex");
        const records = (p.custom_records ?? null) as Record<string, string> | null;
        if (target[1].hubBalance < amount) {
          this.hubKeysends.set(hash, { status: "Failed", target: target[0], amount, at: this.now(), records });
          return { payment_hash: hash, status: "Failed", created_at: toHex(this.now()), last_updated_at: toHex(this.now()), fee: "0x0", failed_error: "insufficient balance" };
        }
        target[1].hubBalance -= amount;
        target[1].balance += amount;
        this.hubKeysends.set(hash, { status: "Success", target: target[0], amount, at: this.now(), records });
        return { payment_hash: hash, status: "Success", created_at: toHex(this.now()), last_updated_at: toHex(this.now()), fee: "0x0" };
      }
      case "get_payment": {
        const k = this.hubKeysends.get(String(p.payment_hash));
        if (!k) throw new FiberRpcError(method, "payment not found", -32602);
        return { payment_hash: p.payment_hash, status: k.status, created_at: toHex(k.at), last_updated_at: toHex(k.at), fee: "0x0", custom_records: k.records };
      }
      case "list_payments": {
        if (node !== "hub") throw new FiberRpcError(method, "sim lists hub payments only", -32602);
        const payments = [...this.hubKeysends.entries()].map(([hash, k]) => ({
          payment_hash: hash,
          status: k.status,
          created_at: toHex(k.at),
          last_updated_at: toHex(k.at),
          fee: "0x0",
          custom_records: k.records,
        }));
        return { payments, last_cursor: payments.at(-1)?.payment_hash ?? null };
      }
      default:
        throw new FiberRpcError(method, `method not supported by sim`, -32601);
    }
  }

  private channelsFor(node: string, pubkey?: string): Channel[] {
    const out: Channel[] = [];
    const mk = (id: string, peer: string, local: bigint, remote: bigint, tlcs: Htlc[], udt = ""): Channel => ({
      channel_id: id,
      funding_udt_type_script: udt ? (this.udtScripts.find((sc) => udtKey(sc) === udt) ?? null) : null,
      is_public: false,
      channel_outpoint: { tx_hash: id, index: "0x0" },
      pubkey: peer,
      state: { state_name: "ChannelReady" },
      local_balance: toHex(local),
      offered_tlc_balance: "0x0",
      remote_balance: toHex(remote),
      received_tlc_balance: "0x0",
      pending_tlcs: tlcs,
      created_at: toHex(0),
      enabled: true,
      tlc_expiry_delta: toHex(this.hubTlcExpiryDeltaMs),
      tlc_fee_proportional_millionths: "0x0",
    });
    const live = [...this.tlcs.values()].filter((t) => !t.resolved);
    if (node === "hub") {
      for (const payer of this.payers.values()) {
        const tlcs = (udt: string) =>
          live.filter((t) => t.payer === payer.pubkey && t.udt === udt).map((t, i) => htlc(i, t.amount, t.paymentHash, t.upstreamExpiry, "Inbound"));
        out.push(mk(payer.channelId, payer.pubkey, 100n * 100_000_000n, payer.balance, tlcs("")));
        for (const [k, c] of payer.udt) out.push(mk(c.channelId, payer.pubkey, 0n, c.balance, tlcs(k), k));
      }
      for (const [name, r] of this.receivers) {
        if (name === "hub") continue;
        const tlcs = (udt: string) =>
          live.filter((t) => t.receiver === name && t.udt === udt && !t.pendingResolution).map((t, i) => htlc(i, t.amount, t.paymentHash, t.finalExpiry, "Outbound"));
        out.push(mk(r.channelId, r.pubkey, r.hubBalance, r.balance, tlcs("")));
        for (const [k, c] of r.udt) out.push(mk(c.channelId, r.pubkey, c.hubBalance, c.balance, tlcs(k), k));
      }
    } else {
      const r = this.receivers.get(node)!;
      const tlcs = (udt: string) =>
        live.filter((t) => t.receiver === node && t.udt === udt && !t.pendingResolution).map((t, i) => htlc(i, t.amount, t.paymentHash, t.finalExpiry, "Inbound"));
      out.push(mk(r.channelId, this.hubPubkey, r.balance, r.hubBalance, tlcs("")));
      for (const [k, c] of r.udt) out.push(mk(c.channelId, this.hubPubkey, c.balance, c.hubBalance, tlcs(k), k));
    }
    return pubkey ? out.filter((c) => c.pubkey === pubkey) : out;
  }

  private resolve(tlc: SimTlc, how: "fulfill" | "fail"): void {
    const payer = this.mustPayer(tlc.payer);
    if (how === "fulfill") {
      const r = this.receivers.get(tlc.receiver);
      const ru = tlc.udt ? r?.udt.get(tlc.udt) : null;
      if (ru) ru.balance += tlc.amount;
      else if (r && !tlc.udt) r.balance += tlc.amount;
    }
    if (payer.online) this.finish(tlc, payer, how);
    else tlc.pendingResolution = how;
  }

  private deliverToPayer(payer: SimPayer): void {
    for (const tlc of this.tlcs.values()) {
      if (tlc.payer === payer.pubkey && tlc.pendingResolution && !tlc.resolved) this.finish(tlc, payer, tlc.pendingResolution);
    }
  }

  private finish(tlc: SimTlc, payer: SimPayer, how: "fulfill" | "fail"): void {
    tlc.resolved = how;
    tlc.pendingResolution = undefined;
    const pay = payer.payments.get(tlc.paymentHash);
    const t = this.now();
    if (how === "fail") {
      const pu = tlc.udt ? payer.udt.get(tlc.udt) : null;
      if (pu) pu.balance += tlc.amount;
      else payer.balance += tlc.amount;
    }
    const inv = this.invoices.get(tlc.paymentHash);
    if (how === "fulfill" && inv && inv.status === "Received") inv.status = "Paid";
    if (pay) {
      pay.status = how === "fulfill" ? "Success" : "Failed";
      pay.updatedAt = t;
      if (how === "fulfill") pay.preimage = this.invoices.get(tlc.paymentHash)?.preimage;
      else pay.error = "IncorrectOrUnknownPaymentDetails";
    }
  }

  private refreshExpiry(inv: SimInvoice): void {
    if (inv.status === "Open" && inv.expirySeconds !== null && this.now() > inv.createdAt + inv.expirySeconds * 1000) {
      inv.status = "Expired";
    }
  }

  private mustInvoice(method: string, node: string, hash: string): SimInvoice {
    const inv = this.invoices.get(hash);
    if (!inv || inv.receiver !== node) throw new FiberRpcError(method, method === "settle_invoice" ? "Invoice not found" : "invoice not found", -32602);
    return inv;
  }

  private mustPayer(pubkey: string): SimPayer {
    const p = this.payers.get(pubkey);
    if (!p) throw new Error("unknown payer");
    return p;
  }

  /** Exposed for tests: the TLC expiry the receiver sees for a hash. */
  tlcExpiry(paymentHash: string): number | null {
    return this.tlcs.get(paymentHash)?.finalExpiry ?? null;
  }
}

function htlc(i: number, amount: bigint, hash: string, expiry: number, dir: "Inbound" | "Outbound"): Htlc {
  return {
    id: toHex(i),
    amount: toHex(amount),
    payment_hash: hash,
    expiry: toHex(expiry),
    status: dir === "Inbound" ? { Inbound: "Committed" } : { Outbound: "Committed" },
  };
}

function rand32(): string {
  return "0x" + randomBytes(32).toString("hex");
}
