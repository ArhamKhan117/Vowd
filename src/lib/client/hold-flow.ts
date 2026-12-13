// Setup and lock for one RSVP, as a small state machine the screens subscribe to:
//   wallet (passkey + node start) -> funding (treasury gift) -> channel -> locking -> securing -> held
// Every step is driven by a real result (node, server or simulator) and is idempotent, so Retry
// and a reload resume where things stand. The pay-once rule lives here: a "sent" marker is
// written before send_payment, and a marked invoice is never paid again.
import type { GuestNodeDto, LockPlanDto, TicketDto } from "@/lib/shared/api";
import { WAIVED_QR_HASH, waiverProofMessage } from "@/lib/shared/bond";
import { ticketTokenMessage } from "@/lib/shared/signing";
import { ApiClientError, type api as apiType } from "./api";
import type { GuestStorage, WalletRecord } from "./ticket-store";
import { WalletError, type GuestWallet, type WalletIdentity } from "./wallet/types";
import { assetWords } from "./network";

export const SETUP_TIMEOUT_MS = 5 * 60_000;
const FAILED_ATTEMPT_MESSAGE = "That attempt did not reach the host, so nothing is held. Vowd clears it in about two minutes; then Try again for a fresh one.";
export const STILL_SECURING_MS = 60_000;
export const TRY_AGAIN_MS = 120_000;
const FUNDING_POLL_MS = 2_000;
const DRY_RUN_WINDOW_MS = 90_000;
const DRY_RUN_RETRY_MS = 3_000;

export type FlowPhase = "idle" | "wallet" | "funding" | "channel" | "locking" | "securing" | "held" | "waived" | "error";

export type FlowErrorCode =
  | WalletError["code"]
  | "setup_timeout"
  | "setup_busy"
  | "funding_failed"
  | "wallet_restored"
  | "recovery_waiting"
  | "outside_lock_window"
  | "lock_refused"
  | "no_ticket_key"
  | "refused"
  | "network"
  | "unknown";

export interface FlowError {
  code: FlowErrorCode;
  message: string;
  /** The step that failed, so the screen can mark it. */
  phase: FlowPhase;
}

export interface HoldFlowState {
  phase: FlowPhase;
  /** Local ms when setup started (drives the visible timer). */
  startedAt: number | null;
  /** The wallet was already ready in this browser: no funding or channel step. */
  reusedWallet: boolean;
  nodePubkey: string | null;
  ckbAddress: string | null;
  guestNode: GuestNodeDto | null;
  channelState: string | null;
  channelId: string | null;
  paymentHash: string | null;
  holdId: string | null;
  amountShannons: string | null;
  /** Local ms when the payment was handed to the node (drives the 60 s and 120 s messages). */
  sentAt: number | null;
  invoiceStatus: string | null;
  error: FlowError | null;
}

export const initialFlowState: HoldFlowState = {
  phase: "idle",
  startedAt: null,
  reusedWallet: false,
  nodePubkey: null,
  ckbAddress: null,
  guestNode: null,
  channelState: null,
  channelId: null,
  paymentHash: null,
  holdId: null,
  amountShannons: null,
  sentAt: null,
  invoiceStatus: null,
  error: null,
};

export interface HoldFlowContext {
  rsvpId: string;
  rsvpSecret: string;
  eventId: string;
  ticketId: string;
  walletKind: "fiber" | "sim";
  /** The event skips the bond for guests with a good record: try that before funding and locking. */
  trustedWaiver?: boolean;
}

export interface HoldFlowDeps {
  api: Pick<typeof apiType, "registerGuestNode" | "getGuestNode" | "reportChannel" | "lock" | "lockSent"> & Partial<Pick<typeof apiType, "waiveBond">>;
  storage: GuestStorage;
  startWallet: () => Promise<{ wallet: GuestWallet; identity: WalletIdentity }>;
  /** Signs with this RSVP's ticket key; throws when this browser has none. */
  sign: (message: string) => Promise<string>;
  /** Signs with an earlier ticket's key (the waiver proof); absent where no such keys exist. */
  signWith?: (key: CryptoKeyPair, message: string) => Promise<string>;
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  onFunnel?: (kind: "setup_done" | "lock_done", durationMs: number) => void;
}

export function toFlowError(err: unknown, phase: FlowPhase): FlowError {
  if (err instanceof FlowAbort) return { code: err.code, message: err.message, phase };
  if (err instanceof WalletError) return { code: err.code, message: err.message, phase };
  if (err instanceof ApiClientError) {
    if (err.isNetwork) return { code: "network", message: err.message, phase };
    if (err.status === 503 || err.code === "setup_busy") return { code: "setup_busy", message: "Setup is busy, try again in a few minutes.", phase };
    if (err.code === "outside_lock_window") return { code: "outside_lock_window", message: err.message, phase };
    if (err.code === "stale_payment") return { code: "payment_failed", message: "That attempt expired before it reached the host. Try again for a fresh one.", phase };
    if (phase === "locking") return { code: "lock_refused", message: err.message, phase };
    if (err.status >= 400 && err.status < 500) return { code: "refused", message: err.message, phase };
    return { code: "unknown", message: err.message, phase };
  }
  if (err instanceof DOMException && err.name === "AbortError") return { code: "setup_timeout", message: "Setup took too long.", phase };
  return { code: "unknown", message: err instanceof Error ? err.message : String(err), phase };
}

/** What a guest sees while a restored wallet's old channel brings its money back. */
export const RECOVERY_MESSAGE =
  "Your wallet is back. Its old channel is closing on chain, and the money in it returns to this wallet in about four to five hours; after that you can hold seats again. Your seat stays reserved for a few minutes now.";

class FlowAbort extends Error {
  constructor(
    readonly code: FlowErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export class HoldFlow {
  state: HoldFlowState = initialFlowState;
  private listeners = new Set<(s: HoldFlowState) => void>();
  private running: Promise<void> | null = null;
  private wallet: GuestWallet | null = null;
  private lockStartedAt: number | null = null;
  private abandonNext: string | null = null;
  private relockAttempts = 0;

  constructor(
    readonly ctx: HoldFlowContext,
    private readonly deps: HoldFlowDeps,
  ) {}

  subscribe(fn: (s: HoldFlowState) => void): () => void {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }

  private set(patch: Partial<HoldFlowState>): void {
    this.state = { ...this.state, ...patch };
    for (const l of this.listeners) l(this.state);
  }

  get isRunning(): boolean {
    return this.running !== null;
  }

  /** Runs setup then lock. Safe to call again: a running flow is joined, a failed one restarts. */
  start(): Promise<void> {
    if (this.running) return this.running;
    if (this.state.phase === "held" || this.state.phase === "securing" || this.state.phase === "waived") return Promise.resolve();
    this.running = this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** "Try again" while securing: asks the server again; it re-issues a fresh hash for a stuck attempt. */
  retryLock(): Promise<void> {
    if (this.running) return this.running;
    if (!this.wallet) {
      // The page was reloaded: start the wallet again (each step resumes, nothing is paid twice).
      this.state = { ...this.state, phase: "idle" };
      return this.start();
    }
    this.running = (async () => {
      try {
        await this.lockOnce();
      } catch (err) {
        this.set({ phase: "error", error: toFlowError(err, "locking") });
      }
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Ticket updates (SSE) move securing to held and carry the receiver's invoice status. */
  onTicket(t: TicketDto): void {
    const hold = t.hold;
    if (hold && (!this.state.paymentHash || hold.paymentHash === this.state.paymentHash)) {
      this.set({ invoiceStatus: hold.invoiceStatus, paymentHash: hold.paymentHash, amountShannons: hold.amountShannons });
    }
    // A request's bond is locked when the ticket reads "requested" (the host is reviewing it).
    if ((t.status === "held" || (t.status === "requested" && !t.bondWaived)) && this.state.phase !== "held") {
      this.set({ phase: "held", error: null });
      if (this.lockStartedAt !== null) this.deps.onFunnel?.("lock_done", this.deps.now() - this.lockStartedAt);
    }
  }

  private async run(): Promise<void> {
    const startedAt = this.deps.now();
    this.set({ ...initialFlowState, phase: "wallet", startedAt });
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(new DOMException("Setup took too long", "AbortError")), SETUP_TIMEOUT_MS);
    let phase: FlowPhase = "wallet";
    try {
      const { wallet, identity } = await this.deps.startWallet();
      this.wallet = wallet;
      this.set({ nodePubkey: identity.nodePubkey, ckbAddress: identity.ckbAddress });

      phase = "funding";
      this.set({ phase });
      // An earlier ticket held by this same wallet proves the wallet is ours, even when this RSVP
      // was booked with a different email.
      const prior = (await this.deps.storage.tickets.all()).find(
        (t) => t.nodePubkey === identity.nodePubkey && t.rsvpId !== this.ctx.rsvpId && !!t.rsvpSecret,
      );
      let node = await this.deps.api.registerGuestNode(
        {
          rsvpId: this.ctx.rsvpId,
          nodePubkey: identity.nodePubkey,
          ckbAddress: identity.ckbAddress,
          ...(prior ? { proof: { rsvpId: prior.rsvpId, rsvpSecret: prior.rsvpSecret } } : {}),
        },
        this.ctx.rsvpSecret,
      );
      // A wallet rebuilt from its passkey after this browser's data was cleared: Vowd remembers its
      // channel but this node does not. The hub closes that channel so its money comes back here.
      if (node.state === "ready" && node.channelId !== null && (await wallet.channelInfo()).channelId === null) {
        // The hub must see this node connected first (it dials the hub as it starts).
        for (let attempt = 1; ; attempt++) {
          try {
            node = (await this.deps.api.reportChannel(node.id, { state: "lost" }, this.ctx.rsvpSecret)) ?? node;
            break;
          } catch (err) {
            if (!(err instanceof ApiClientError) || err.code !== "not_connected" || attempt >= 6) throw err;
            await this.deps.sleep(3000, timeout.signal);
          }
        }
        this.set({ guestNode: node });
        throw new FlowAbort("wallet_restored", RECOVERY_MESSAGE);
      }
      if (node.state === "closed" && node.recoveringSince) throw new FlowAbort("recovery_waiting", RECOVERY_MESSAGE);
      // A wallet that already reported a ready channel (an earlier RSVP) skips funding and channel.
      const reused = node.state === "ready" && node.channelId !== null;
      this.set({ guestNode: node, reusedWallet: reused });
      await this.saveWallet(identity, node);
      // A wallet with a good record skips the bond entirely (no funding, channel or hold).
      if (this.ctx.trustedWaiver && (await this.tryWaiver(identity.nodePubkey))) {
        this.set({ phase: "waived", error: null });
        return;
      }
      while (node.state === "new" || node.state === "funding") {
        await this.deps.sleep(FUNDING_POLL_MS, timeout.signal);
        node = await this.deps.api.getGuestNode(node.id, this.ctx.rsvpSecret);
        this.set({ guestNode: node });
      }
      if (node.state === "failed" || node.state === "closed") {
        throw new FlowAbort("funding_failed", node.state === "closed" ? "Your channel closed. A new one is needed." : `Vowd could not send ${assetWords} to your wallet.`);
      }

      phase = "channel";
      this.set({ phase });
      if (!reused) await this.reportChannel(node.id, { state: "opening" });
      const ch = await wallet.ensureChannel((p) => this.set({ channelState: p.state, channelId: p.channelId ?? this.state.channelId }), timeout.signal);
      this.set({ channelState: "ChannelReady", channelId: ch.channelId });
      if (!reused) {
        await this.reportChannel(node.id, { state: "ready", channelId: ch.channelId, channelOutpoint: ch.outpoint ?? undefined });
      }
      await this.saveWallet(identity, { ...node, channelId: ch.channelId }, ch.outpoint);
      if (!reused) this.deps.onFunnel?.("setup_done", this.deps.now() - startedAt);
      clearTimeout(timer);

      phase = "locking";
      await this.lockOnce();
    } catch (err) {
      const e = toFlowError(err, phase);
      if (phase === "channel" && this.state.guestNode && e.code !== "other_tab") {
        await this.reportChannel(this.state.guestNode.id, { state: "failed", detail: e.message.slice(0, 200) }).catch(() => undefined);
      }
      this.set({ phase: "error", error: e });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Asks the server to waive the bond, proving with the ticket that first registered this wallet
   * (its browser-held key signs this RSVP's id). Any refusal means the normal bond flow, unchanged.
   */
  private async tryWaiver(nodePubkey: string): Promise<boolean> {
    const { waiveBond } = this.deps.api;
    const signWith = this.deps.signWith;
    if (!waiveBond || !signWith) return false;
    // Only the ticket that first registered this wallet is accepted as proof: oldest first.
    const priors = (await this.deps.storage.tickets.all())
      .filter((t) => t.nodePubkey === nodePubkey && t.rsvpId !== this.ctx.rsvpId && t.ticketKey)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, 5);
    if (priors.length === 0) return false;
    let ticketSignature: string;
    try {
      ticketSignature = await this.deps.sign(ticketTokenMessage({ eventId: this.ctx.eventId, ticketId: this.ctx.ticketId, paymentHash: WAIVED_QR_HASH }));
    } catch {
      return false;
    }
    for (const prior of priors) {
      try {
        const signature = await signWith(prior.ticketKey!, waiverProofMessage({ rsvpId: this.ctx.rsvpId, priorRsvpId: prior.rsvpId }));
        const t = await waiveBond(this.ctx.rsvpId, { proof: { rsvpId: prior.rsvpId, signature }, ticketSignature }, this.ctx.rsvpSecret);
        if (t.bondWaived) return true;
      } catch (err) {
        // Not qualified, or this ticket is not linked to the wallet on the server: try the next one.
        if (!(err instanceof ApiClientError) || err.code !== "not_trusted") return false;
      }
    }
    return false;
  }

  private async reportChannel(nodeId: string, body: Parameters<HoldFlowDeps["api"]["reportChannel"]>[1]): Promise<void> {
    await this.deps.api.reportChannel(nodeId, body, this.ctx.rsvpSecret);
  }

  private async saveWallet(identity: WalletIdentity, node: GuestNodeDto, outpoint?: string | null): Promise<void> {
    const prev = await this.deps.storage.wallets.get(this.ctx.walletKind);
    const rec: WalletRecord = {
      id: this.ctx.walletKind,
      guestNodeId: node.id,
      nodePubkey: identity.nodePubkey,
      ckbAddress: identity.ckbAddress,
      channelId: node.channelId ?? prev?.channelId ?? null,
      channelOutpoint: outpoint ?? prev?.channelOutpoint ?? null,
      credential: identity.credential,
      createdAt: prev?.createdAt ?? this.deps.now(),
    };
    await this.deps.storage.wallets.put(rec);
    // Remember which wallet holds this ticket, to spot "no wallet for this ticket" later.
    const t = await this.deps.storage.tickets.get(this.ctx.rsvpId);
    if (t && t.nodePubkey !== identity.nodePubkey) await this.deps.storage.tickets.put({ ...t, nodePubkey: identity.nodePubkey });
  }

  /** One lock attempt. Never pays an invoice this browser already marked as sent. */
  private async lockOnce(): Promise<void> {
    const wallet = this.wallet;
    if (!wallet) throw new FlowAbort("unknown", "Wallet not started");
    this.lockStartedAt ??= this.deps.now();
    this.set({ phase: "locking", error: null });
    if (!(await wallet.onExpectedNetwork())) throw new FlowAbort("wrong_network", "This wallet is on a different network from this event.");

    const abandon = this.abandonNext ?? undefined;
    this.abandonNext = null;
    const res = await this.deps.api.lock(this.ctx.rsvpId, this.ctx.rsvpSecret, abandon);
    if (res.status === "awaiting") {
      this.set({ phase: "securing", paymentHash: res.paymentHash, holdId: res.holdId, sentAt: this.state.sentAt ?? this.deps.now() });
      return;
    }
    const plan = res.plan;
    this.set({ paymentHash: plan.paymentHash, holdId: plan.holdId, amountShannons: plan.amountShannons, invoiceStatus: "Open" });
    if (!wallet.acceptsInvoice(plan.invoice)) throw new FlowAbort("wrong_network", "This wallet is on a different network from this event.");

    const marked = await this.deps.storage.payments.get(plan.paymentHash);
    if (marked) {
      const st = await wallet.paymentStatus(plan.paymentHash);
      if (st === "Failed") {
        // Nothing is held: ask the server to cancel this attempt and issue a fresh hash at once.
        // This invoice is never paid again.
        return this.relockAfterFailure(plan.paymentHash);
      }
      if (st !== null) {
        // Sent before (the page died before telling the server): report it, never pay again.
        await this.reportSent(plan, marked.sentAt);
        if (hasNextPart(plan)) return this.lockOnce();
        return;
      }
      // This node has no record of the payment, so it never left the browser; paying is safe.
      await this.deps.storage.payments.delete(plan.paymentHash);
    }

    await this.dryRunUntilPayable(wallet, plan);

    await this.deps.storage.payments.put({
      paymentHash: plan.paymentHash,
      rsvpId: this.ctx.rsvpId,
      holdId: plan.holdId,
      amountShannons: plan.amountShannons,
      nodePubkey: this.state.nodePubkey ?? "",
      sentAt: this.deps.now(),
    });
    const sentAt = this.deps.now();
    try {
      await wallet.pay(plan);
    } catch (err) {
      const st = await wallet.paymentStatus(plan.paymentHash).catch(() => "unknown" as const);
      if (st === null) {
        // The node never recorded it: nothing left the browser, so a retry may pay this invoice.
        await this.deps.storage.payments.delete(plan.paymentHash);
      } else if (st === "Failed") {
        return this.relockAfterFailure(plan.paymentHash);
      }
      throw err instanceof WalletError ? err : new WalletError("payment_failed", err instanceof Error ? err.message : String(err));
    }
    await this.reportSent(plan, sentAt);
    // A partial-forfeit bond is two holds: the server hands out the next part once this one is sent.
    if (hasNextPart(plan)) return this.lockOnce();
  }

  /** Replaces a definitively failed attempt with a fresh one, at most twice per flow. */
  private async relockAfterFailure(paymentHash: string): Promise<void> {
    this.relockAttempts++;
    if (this.relockAttempts > 2) throw new FlowAbort("payment_failed", FAILED_ATTEMPT_MESSAGE);
    this.abandonNext = paymentHash;
    return this.lockOnce();
  }

  /** "Channel Ready is not Payment Ready": wait until a dry run finds a route. */
  private async dryRunUntilPayable(wallet: GuestWallet, plan: LockPlanDto): Promise<void> {
    const until = this.deps.now() + DRY_RUN_WINDOW_MS;
    for (;;) {
      try {
        await wallet.dryRun(plan);
        return;
      } catch (err) {
        if (!(err instanceof WalletError) || err.code !== "route_not_ready" || this.deps.now() >= until) throw err;
        await this.deps.sleep(DRY_RUN_RETRY_MS);
      }
    }
  }

  private async reportSent(plan: LockPlanDto, sentAt: number): Promise<void> {
    this.set({ phase: "securing", paymentHash: plan.paymentHash, holdId: plan.holdId, sentAt });
    let signature: string;
    try {
      signature = await this.deps.sign(ticketTokenMessage({ eventId: this.ctx.eventId, ticketId: this.ctx.ticketId, paymentHash: plan.paymentHash }));
    } catch {
      throw new FlowAbort("no_ticket_key", "This browser has no ticket key for this RSVP.");
    }
    // lock-sent is idempotent on the server: retry through brief network loss.
    for (let attempt = 1; ; attempt++) {
      try {
        const ticket = await this.deps.api.lockSent(this.ctx.rsvpId, { paymentHash: plan.paymentHash, ticketSignature: signature }, this.ctx.rsvpSecret);
        // The server observes the receiver right away, so this is often already "held".
        if (ticket) this.onTicket(ticket);
        return;
      } catch (err) {
        if (!(err instanceof ApiClientError) || !err.isNetwork || attempt >= 5) throw err;
        await this.deps.sleep(1000 * attempt);
      }
    }
  }
}

/** True when the plan is a part of a two-part bond with a part still to pay after it. */
function hasNextPart(plan: LockPlanDto): boolean {
  return (plan.partIndex ?? 0) + 1 < (plan.partCount ?? 1);
}

const flows = new Map<string, HoldFlow>();

/** One flow per RSVP per tab, so a re-mounted screen joins the running flow. */
export function holdFlowFor(ctx: HoldFlowContext, deps: () => HoldFlowDeps): HoldFlow {
  let f = flows.get(ctx.rsvpId);
  if (!f) {
    f = new HoldFlow(ctx, deps());
    flows.set(ctx.rsvpId, f);
  }
  return f;
}

/** Messages while securing, from local elapsed time since the payment was handed over. */
export function securingStage(sentAt: number | null, now: number): "sending" | "still" | "try_again" {
  if (sentAt === null) return "sending";
  const d = now - sentAt;
  if (d >= TRY_AGAIN_MS) return "try_again";
  if (d >= STILL_SECURING_MS) return "still";
  return "sending";
}
