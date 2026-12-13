// SIMULATED wallet (FIBER_MODE=sim): the same steps as the browser Fiber node, backed by Vowd's
// in-memory Fiber simulator through /api/dev/sim/*. No passkey, no real CKB; every screen that
// uses it says so. The simulated payer is remembered per browser so a second RSVP reuses it.
import type { LockPlanDto } from "@/lib/shared/api";
import { ApiClientError, api } from "../api";
import { parsePaymentStatus, type PaymentStatus } from "../channels";
import { guestStorage } from "../ticket-store";
import { acquireWalletLock, releaseWalletLock } from "./tab-lock";
import { WalletError, type ChannelInfo, type ChannelProgress, type GuestWallet, type WalletEventInfo, type WalletIdentity } from "./types";

const PAYER_KEY = "vowd-sim-payer";

/** The simulator opens each payer with a ready channel; its id is derived from the payer key. */
async function simChannelId(payer: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("vowd-sim-channel:" + payer)));
  return "0x" + Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

export class SimWallet implements GuestWallet {
  readonly kind = "sim" as const;
  private payer: string | null = null;
  private identity: WalletIdentity | null = null;
  private onHide = () => {
    if (this.payer) void api.sim.online(this.payer, false, true).catch(() => undefined);
  };
  private onShow = () => {
    if (this.payer && document.visibilityState !== "hidden") void api.sim.online(this.payer, true).catch(() => undefined);
  };

  constructor(private event: WalletEventInfo) {}

  /** A running wallet serves the next ticket opened in this tab: take that event's bond asset. */
  useEvent(event: WalletEventInfo): void {
    this.event = { ...this.event, bondAsset: event.bondAsset, guestChannelStablecoin: event.guestChannelStablecoin };
  }

  async start(): Promise<WalletIdentity> {
    if (this.identity) return this.identity;
    if (!(await acquireWalletLock())) throw new WalletError("other_tab", "Vowd is open in another tab");
    let payer = localStorage.getItem(PAYER_KEY);
    if (payer) {
      try {
        await api.sim.online(payer, true);
      } catch {
        // The simulator restarted and forgot this payer: make a fresh one.
        payer = null;
      }
    }
    if (!payer) {
      payer = (await api.sim.createPayer()).pubkey;
      localStorage.setItem(PAYER_KEY, payer);
      await api.sim.online(payer, true);
    }
    this.payer = payer;
    // The simulated payer goes offline with the tab, like a real browser node would.
    window.addEventListener("pagehide", this.onHide);
    window.addEventListener("pageshow", this.onShow);
    this.identity = { nodePubkey: payer, ckbAddress: await simAddress(payer), credential: "sim" };
    return this.identity;
  }

  async ensureChannel(onProgress: (p: ChannelProgress) => void): Promise<{ channelId: string; outpoint: string | null }> {
    const channelId = await simChannelId(this.mustPayer());
    onProgress({ state: "ChannelReady", channelId });
    return { channelId, outpoint: null };
  }

  async channelInfo(): Promise<ChannelInfo> {
    const payer = this.mustPayer();
    let local = 0n;
    try {
      // The simulator gives each payer a channel per asset; read the one this event's bond uses.
      local = BigInt((await api.sim.balance(payer, this.event.bondAsset)).shannons);
    } catch {
      local = -1n;
    }
    // The simulator has no payer-side channel listing; holds this browser sent and that are
    // still in flight are what is offered on the channel.
    const sent = (await guestStorage().payments.all()).filter((p) => p.nodePubkey === payer);
    let offered = 0n;
    const pending: string[] = [];
    for (const p of sent) {
      if ((await this.paymentStatus(p.paymentHash)) === "Inflight") {
        offered += BigInt(p.amountShannons);
        pending.push(p.paymentHash);
      }
    }
    return {
      channelId: await simChannelId(payer),
      state: "ChannelReady",
      localBalance: local < 0n ? 0n : local,
      offeredTlcBalance: offered,
      pendingTlcs: pending.length,
      pendingHashes: pending,
    };
  }

  async dryRun(plan: LockPlanDto): Promise<void> {
    if (!this.acceptsInvoice(plan.invoice)) throw new WalletError("wrong_network", "This wallet is not on testnet");
  }

  async pay(plan: LockPlanDto): Promise<{ paymentHash: string }> {
    const payer = this.mustPayer();
    try {
      const res = await api.sim.pay(payer, plan.sendPayment.invoice, plan.tlcExpiryLimitMs);
      return { paymentHash: res.paymentHash || plan.paymentHash };
    } catch (err) {
      throw new WalletError("payment_failed", err instanceof ApiClientError ? err.message : String(err));
    }
  }

  async paymentStatus(paymentHash: string): Promise<PaymentStatus | null> {
    const payer = this.mustPayer();
    return parsePaymentStatus(await api.sim.payment(payer, paymentHash));
  }

  async onExpectedNetwork(): Promise<boolean> {
    return true;
  }

  /** The simulator issues testnet-format invoices. */
  acceptsInvoice(invoice: string): boolean {
    return invoice.startsWith("fibt");
  }

  async stop(): Promise<void> {
    window.removeEventListener("pagehide", this.onHide);
    window.removeEventListener("pageshow", this.onShow);
    if (this.payer) await api.sim.online(this.payer, false).catch(() => undefined);
    this.payer = null;
    this.identity = null;
    releaseWalletLock();
  }

  private mustPayer(): string {
    if (!this.payer) throw new WalletError("node_failed", "Wallet not started");
    return this.payer;
  }
}

/** A real-format testnet address for the simulated node (derived from its id, holds nothing). */
async function simAddress(payer: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("vowd-sim:" + payer)));
  const { ccc } = await import("@ckb-ccc/core");
  const client = new ccc.ClientPublicTestnet();
  const signer = new ccc.SignerCkbPrivateKey(client, digest);
  return signer.getRecommendedAddress();
}
