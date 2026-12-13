// The guest's wallet as the screens see it: a Fiber node in this browser (FiberWallet) or the
// labelled simulator (SimWallet). Amounts are bigint shannons.
import type { LockPlanDto, PublicEventDto } from "@/lib/shared/api";
import type { PaymentStatus } from "../channels";

export type WalletKind = "fiber" | "sim";

export interface WalletEventInfo {
  hubPubkey: string;
  hubMultiaddr: string;
  ckbRpcUrl: string;
  /** Vowd's watchtower gateway; absent or null: the wallet runs only fiber-js's built-in one. */
  watchtowerUrl?: string | null;
  guestChannelCkb: number;
  fiberMode: PublicEventDto["fiberMode"];
  /** What this event's bond is paid in (absent: CKB). */
  bondAsset?: PublicEventDto["bondAsset"];
  /** Base units of the guest's stablecoin channel, for a stablecoin event. */
  guestChannelStablecoin?: string;
}

export interface ChannelProgress {
  /** Raw Fiber state, e.g. "AwaitingChannelReady". */
  state: string;
  channelId: string | null;
}

export interface ChannelInfo {
  channelId: string | null;
  state: string;
  /** Spendable on the guest's side of the channel (holds already taken out). */
  localBalance: bigint;
  /** Locked in outgoing holds that are still pending. */
  offeredTlcBalance: bigint;
  /** Pending outgoing holds; null when the node does not list them. */
  pendingTlcs: number | null;
  pendingHashes: string[];
  /**
   * Whether Vowd's watchtower holds this channel (it guards it while the page is closed); undefined
   * when the wallet runs without the watchtower or has no channel yet.
   */
  watchedByTower?: boolean;
}

export interface WalletIdentity {
  nodePubkey: string;
  ckbAddress: string;
  /** Passkey credential id, "password", or "sim". */
  credential: string;
  /** True when the node reports its channel states to Vowd's watchtower (watched while closed). */
  watched?: boolean;
}

export interface GuestWallet {
  readonly kind: WalletKind;
  /** Unlocks keys and starts the node (prompts for the passkey on first call in this tab). */
  start(): Promise<WalletIdentity>;
  /** A wallet already running in this tab serves another event: switch to that event's bond asset. */
  useEvent?(event: WalletEventInfo): void;
  /** Opens (or finds) the private channel to Vowd's hub; resolves once it is ChannelReady. */
  ensureChannel(onProgress: (p: ChannelProgress) => void, signal?: AbortSignal): Promise<{ channelId: string; outpoint: string | null }>;
  channelInfo(): Promise<ChannelInfo>;
  /** send_payment with dry_run: true; throws when the route is not payable yet. */
  dryRun(plan: LockPlanDto): Promise<void>;
  /** send_payment with the server's pinned parameters, exactly. */
  pay(plan: LockPlanDto): Promise<{ paymentHash: string }>;
  /** get_payment; null when this node never saw the payment. */
  paymentStatus(paymentHash: string): Promise<PaymentStatus | null>;
  /** Network check: true when the node runs on the event's network (testnet or mainnet). */
  onExpectedNetwork(): Promise<boolean>;
  /** True when an invoice belongs to the event's network (fibt on testnet, fibb on mainnet). */
  acceptsInvoice(invoice: string): boolean;
  stop(): Promise<void>;
}

export class WalletError extends Error {
  constructor(
    readonly code: WalletErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WalletError";
  }
}

export type WalletErrorCode =
  | "unsupported_browser" // no WebAuthn PRF, not cross-origin isolated, no SharedArrayBuffer
  | "passkey_cancelled"
  | "passkey_lost" // credential exists locally but cannot be unlocked
  | "wrong_password" // the password derives a different wallet than this browser's
  | "other_tab"
  | "wrong_network"
  | "node_failed"
  | "channel_failed"
  | "route_not_ready"
  | "payment_failed"
  | "no_backup"; // restore: this passkey has no wallet backup at Vowd
