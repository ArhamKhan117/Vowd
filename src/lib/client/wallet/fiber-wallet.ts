// The guest's real wallet: a fiber-js 0.10.1 node running in this page (WASM in web workers,
// state in IndexedDB), with keys derived from a passkey (WebAuthn PRF) by @fiber-pay/sdk.
// fiber-js is about 16 MB, so it and the other wallet libraries load only when a wallet starts.
// The CKB secret key never leaves this browser: it funds the channel inside the node and is used
// here only to compute the address Vowd's treasury sends test CKB to.
import type { Fiber } from "@nervosnetwork/fiber-js";
import type { LockPlanDto } from "@/lib/shared/api";
import { isInvoiceOn, networkInfo, networkOf, type FiberMode } from "@/lib/shared/network";
import { ckbToShannons, toHex } from "@/lib/shared/units";
import { ASSETS, failsafeYamlValue, fnnWhitelistEntry, parseAmount, sameScript, toRpcScript, udtTypeScript, type AssetInfo } from "@/lib/shared/assets";
import { fundsCoverChannel, isNotFoundError, parseChannels, parsePaymentStatus, pickChannel, type PaymentStatus } from "../channels";
import { bytesToHex } from "../encoding";
import { startWithRetry } from "../fiber-start";
import { watchtowerChannels, watchtowerRpcUrl } from "../watchtower";
import { sleep } from "../sleep";
import { acquireWalletLock, releaseWalletLock } from "./tab-lock";
import { WalletError, type ChannelInfo, type ChannelProgress, type GuestWallet, type WalletEventInfo, type WalletIdentity } from "./types";

/** A negotiation stuck this long is abandoned on the next attempt (Retry). */
const STUCK_NEGOTIATION_MS = 2 * 60_000;
/** How long the channel step waits for the treasury's gift (or a top-up) to be spendable. */
const FUNDS_WAIT_MS = 4 * 60_000;


export const PASSKEY_IDENTIFIER = "vowd-guest";
export const PASSWORD_IDENTIFIER = "vowd-guest-password";
const MODE_KEY = "vowd-wallet-credential";

/**
 * passkey: this browser's passkey wallet (a new one when there is none, or with `fresh`);
 * `restore`: rebuild a wallet from a passkey made in an earlier browser session (its salt is
 * backed up at Vowd); password: the password wallet.
 */
export type CredentialChoice = { kind: "passkey"; fresh?: boolean; restore?: boolean } | { kind: "password"; password: string };

/** Which credential this browser's wallet uses, if any. */
export function savedCredentialKind(): "passkey" | "password" | null {
  if (typeof localStorage === "undefined") return null;
  const mode = localStorage.getItem(MODE_KEY);
  if (mode === "password") return "password";
  if (mode === "passkey" || localStorage.getItem(`passkey_id_${PASSKEY_IDENTIFIER}`)) return "passkey";
  return null;
}

export interface PasskeySupport {
  /** Definitely usable, or worth trying (the browser does not report PRF support). */
  usable: boolean;
  reason: string;
}

/** Checks WebAuthn PRF support; only a definitive "no" blocks the passkey path. */
export async function passkeySupport(): Promise<PasskeySupport> {
  const { PasskeyCredentialProvider } = await import("@fiber-pay/sdk/browser");
  const s = await PasskeyCredentialProvider.getSupportStatus();
  if (s.supported) return { usable: true, reason: s.reason };
  return { usable: s.reason === "unknown", reason: s.reason };
}

/** Starts downloading the wallet libraries early (fiber-js is large) without running them. */
export function preloadWalletModules(): void {
  void import("@fiber-pay/sdk/browser").catch(() => undefined);
  void import("@nervosnetwork/fiber-js").catch(() => undefined);
  void import("yaml").catch(() => undefined);
  void import("@ckb-ccc/core").catch(() => undefined);
}

/** Browser features fiber-js needs: cross-origin isolation for SharedArrayBuffer, workers, IndexedDB. */
export function fiberRuntimeProblem(): string | null {
  if (typeof window === "undefined") return "no window";
  if (!window.crossOriginIsolated || typeof SharedArrayBuffer === "undefined") return "This page is not cross-origin isolated, so the wallet cannot start here.";
  if (typeof Worker === "undefined" || typeof indexedDB === "undefined") return "This browser cannot run the wallet (no workers or IndexedDB).";
  return null;
}

interface UnlockedKeys {
  fiberKey: Uint8Array;
  ckbKey: Uint8Array;
  credential: string;
  wipe(): Promise<void>;
}

function errName(err: unknown): string {
  return err instanceof DOMException ? err.name : err instanceof Error ? err.name : "";
}

async function unlockKeys(choice: CredentialChoice): Promise<UnlockedKeys> {
  const sdk = await import("@fiber-pay/sdk/browser");
  if (choice.kind === "password") {
    const p = new sdk.PasswordCredentialProvider(PASSWORD_IDENTIFIER);
    await p.unlock({ password: choice.password });
    const ckbKey = await p.getCkbSecretKey();
    if (!ckbKey) throw new WalletError("node_failed", "The password wallet did not produce a CKB key");
    localStorage.setItem(MODE_KEY, "password");
    return { fiberKey: await p.getFiberKeyPair(), ckbKey, credential: "password", wipe: () => p.lock() };
  }
  const p = new sdk.PasskeyCredentialProvider(PASSKEY_IDENTIFIER);
  if (choice.fresh) await p.discard();
  if (choice.restore) await restoreFromPasskey();
  const configured = p.isConfigured();
  try {
    if (configured) await p.unlock();
    else await p.register("Vowd guest wallet");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/PRF/i.test(msg)) throw new WalletError("unsupported_browser", "This browser or passkey does not support the PRF extension the wallet needs.");
    if (errName(err) === "NotAllowedError" || errName(err) === "AbortError") {
      // Chrome reports a cancelled prompt and a passkey that no longer exists the same way.
      throw new WalletError(configured ? "passkey_lost" : "passkey_cancelled", configured ? "The passkey prompt was cancelled, or this wallet's passkey is gone." : "The passkey prompt was cancelled.");
    }
    throw new WalletError(configured ? "passkey_lost" : "node_failed", msg);
  }
  const ckbKey = await p.getCkbSecretKey();
  if (!ckbKey) throw new WalletError("node_failed", "The passkey did not produce a CKB key");
  localStorage.setItem(MODE_KEY, "passkey");
  void backUpSalt();
  const credential = localStorage.getItem(`passkey_id_${PASSKEY_IDENTIFIER}`) ?? "passkey";
  return { fiberKey: await p.getFiberKeyPair(), ckbKey, credential, wipe: () => p.lock() };
}

const SALT_KEY = `passkey_salt_${PASSKEY_IDENTIFIER}`;
const ID_KEY = `passkey_id_${PASSKEY_IDENTIFIER}`;
const BACKED_UP_KEY = "vowd-wallet-salt-backed-up";

function bufferToBase64url(buf: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Backs up this wallet's passkey salt at Vowd (once per credential), so the same wallet can be
 * rebuilt from the passkey alone if this browser's data is cleared. The salt is not secret: the
 * keys also need the passkey, which never leaves the guest's device. Best effort.
 */
async function backUpSalt(): Promise<void> {
  const credentialId = localStorage.getItem(ID_KEY);
  const salt = localStorage.getItem(SALT_KEY);
  if (!credentialId || !salt || localStorage.getItem(BACKED_UP_KEY) === credentialId) return;
  try {
    const { api } = await import("../api");
    await api.saveWalletSalt({ credentialId, salt });
    localStorage.setItem(BACKED_UP_KEY, credentialId);
  } catch {
    // Retried at the next unlock.
  }
}

/**
 * Finds the guest's Vowd passkey (a discoverable credential, so no browser data is needed), fetches
 * its backed-up salt and puts both where the passkey provider expects them; the provider's normal
 * unlock then derives exactly the wallet that passkey made before.
 */
async function restoreFromPasskey(): Promise<void> {
  let credential: PublicKeyCredential | null;
  try {
    credential = (await navigator.credentials.get({
      publicKey: { challenge: crypto.getRandomValues(new Uint8Array(32)), rpId: window.location.hostname, userVerification: "required" },
    })) as PublicKeyCredential | null;
  } catch (err) {
    throw new WalletError("passkey_cancelled", errName(err) === "NotAllowedError" ? "The passkey prompt was cancelled, or this browser has no Vowd passkey." : String(err));
  }
  if (!credential) throw new WalletError("passkey_cancelled", "No passkey was chosen.");
  const credentialId = bufferToBase64url(credential.rawId);
  const { api, ApiClientError } = await import("../api");
  let salt: string;
  try {
    ({ salt } = await api.getWalletSalt(credentialId));
  } catch (err) {
    if (err instanceof ApiClientError && err.status === 404) throw new WalletError("no_backup", "Vowd has no backup for that passkey's wallet. You can start a new wallet instead.");
    throw err;
  }
  localStorage.setItem(ID_KEY, credentialId);
  localStorage.setItem(SALT_KEY, salt);
  localStorage.setItem(BACKED_UP_KEY, credentialId);
}

/** secp256k1-blake160 address of the node's CKB key on the event's network, computed locally. */
async function addressFromKey(ckbKey: Uint8Array, ckbRpcUrl: string, mode: FiberMode): Promise<{ address: string; lockArgs: string }> {
  const { ccc } = await import("@ckb-ccc/core");
  const client = networkOf(mode) === "mainnet" ? new ccc.ClientPublicMainnet({ url: ckbRpcUrl }) : new ccc.ClientPublicTestnet({ url: ckbRpcUrl });
  const signer = new ccc.SignerCkbPrivateKey(client, bytesToHex(ckbKey));
  const addr = await signer.getAddressObjSecp256k1();
  return { address: addr.toString(), lockArgs: addr.script.args.toLowerCase() };
}

/**
 * IndexedDB prefix per credential and network, so a new wallet never reads an old wallet's channel
 * state and a mainnet node never opens a testnet node's store (testnet keeps its original names).
 */
export function databasePrefix(credential: string, mode: FiberMode = "testnet"): string {
  const net = networkOf(mode) === "mainnet" ? "-mainnet" : "";
  if (credential === "password") return `/vowd-password${net}`;
  return `/vowd-${credential.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 24)}${net}`;
}

export class FiberWallet implements GuestWallet {
  readonly kind = "fiber" as const;
  private fiber: Fiber | null = null;
  private identity: WalletIdentity | null = null;
  private starting: Promise<WalletIdentity> | null = null;
  private onNetwork = false;
  /** The watchtower this node reports to, and its last answer about which channels it holds. */
  private tower: { base: string; token: string; checkedAt: number; channels: string[] } | null = null;

  constructor(
    private event: WalletEventInfo,
    private readonly choice: CredentialChoice = { kind: "passkey" },
  ) {}

  start(): Promise<WalletIdentity> {
    if (this.identity) return Promise.resolve(this.identity);
    if (!this.starting) {
      this.starting = this.doStart().catch((err: unknown) => {
        this.starting = null;
        throw err;
      });
    }
    return this.starting;
  }

  private async doStart(): Promise<WalletIdentity> {
    const problem = fiberRuntimeProblem();
    if (problem) throw new WalletError("unsupported_browser", problem);
    if (!(await acquireWalletLock())) throw new WalletError("other_tab", "Vowd is open in another tab");
    let keys: UnlockedKeys | null = null;
    try {
      keys = await unlockKeys(this.choice);
      const [{ Fiber }, { parseDocument }, addr] = await Promise.all([
        import("@nervosnetwork/fiber-js"),
        import("yaml"),
        addressFromKey(keys.ckbKey, this.event.ckbRpcUrl, this.event.fiberMode),
      ]);
      // Failsafe schema keeps 0x-hex values as strings; booleans must be written as strings too.
      const doc = parseDocument(new Fiber().getDefaultConfig(networkOf(this.event.fiberMode), this.event.ckbRpcUrl), { schema: "failsafe" });
      // Browser nodes cannot listen; the address only has to parse.
      doc.setIn(["fiber", "listening_addr"], "/ip4/127.0.0.1/tcp/8228");
      doc.setIn(["fiber", "bootnode_addrs"], [this.event.hubMultiaddr]);
      doc.setIn(["fiber", "announce_listening_addr"], "false");
      addStablecoinWhitelist(doc, this.event.fiberMode);
      // Vowd's watchtower keeps the channel watched after this page closes. The built-in one stays
      // on too (it watches while the page is open).
      const tower = await watchtowerRpcUrl(this.event.watchtowerUrl, keys.fiberKey);
      if (tower) doc.setIn(["fiber", "standalone_watchtower_rpc_url"], tower.url);
      const unlocked = keys;
      const startNode = () =>
        startWithRetry(
          () => new Fiber(),
          (node) => node.start(doc.toString({ lineWidth: 0 }), unlocked.fiberKey, unlocked.ckbKey, undefined, "info", databasePrefix(unlocked.credential, this.event.fiberMode)),
        );
      let fiber: Fiber;
      let watched = !!tower;
      try {
        try {
          fiber = await startNode();
        } catch (err) {
          // The watchtower went away between the check and the start: start without it.
          if (!tower || !/watchtower/i.test(err instanceof Error ? err.message : String(err))) throw err;
          doc.deleteIn(["fiber", "standalone_watchtower_rpc_url"]);
          watched = false;
          fiber = await startNode();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/already in use/i.test(msg)) throw new WalletError("other_tab", "Vowd is open in another tab");
        throw new WalletError("node_failed", `The wallet could not start: ${msg}`);
      }
      this.fiber = fiber;
      const info = await fiber.nodeInfo();
      const net = networkInfo(this.event.fiberMode);
      this.onNetwork = info.chain_hash?.toLowerCase() === net.genesisHash;
      // Checked at start, so a wallet on another chain never gets a gift or a channel.
      if (!this.onNetwork) throw new WalletError("wrong_network", `This wallet is not on ${net.label.toLowerCase()}`);
      const fundingArgs = (info.default_funding_lock_script?.args ?? "").toLowerCase();
      if (fundingArgs && fundingArgs !== addr.lockArgs) {
        // Never point the treasury at an address the node cannot spend from.
        throw new WalletError("node_failed", "The wallet's funding address does not match its key.");
      }
      this.tower = watched && tower && this.event.watchtowerUrl ? { base: this.event.watchtowerUrl, token: tower.token, checkedAt: 0, channels: [] } : null;
      this.identity = { nodePubkey: info.pubkey, ckbAddress: addr.address, credential: keys.credential, watched };
      return this.identity;
    } catch (err) {
      await this.fiber?.stop().catch(() => undefined);
      this.fiber = null;
      releaseWalletLock();
      throw err;
    } finally {
      // The node has its own copies (structured clone into the worker); drop ours.
      keys?.fiberKey.fill(0);
      keys?.ckbKey.fill(0);
      await keys?.wipe().catch(() => undefined);
    }
  }

  private node(): Fiber {
    if (!this.fiber) throw new WalletError("node_failed", "Wallet not started");
    return this.fiber;
  }

  private async rpc(method: string, params: unknown[] = []): Promise<unknown> {
    return (await this.node().invokeCommand(method, params)) as unknown;
  }

  private async hubConnected(): Promise<boolean> {
    const res = (await this.rpc("list_peers")) as { peers?: { pubkey?: string }[] } | null;
    return (res?.peers ?? []).some((p) => p.pubkey === this.event.hubPubkey);
  }

  private async connectHub(signal?: AbortSignal): Promise<void> {
    if (await this.hubConnected()) return;
    try {
      await this.rpc("connect_peer", [{ address: this.event.hubMultiaddr }]);
    } catch (err) {
      if (!/already|connected/i.test(err instanceof Error ? err.message : String(err))) throw err;
    }
    for (let i = 0; i < 30; i++) {
      if (await this.hubConnected()) return;
      await sleep(1000, signal);
    }
    throw new WalletError("channel_failed", "Could not reach Vowd's hub. Check your connection.");
  }

  /** What this event's bond is paid in; the wallet keeps one channel to the hub per asset. */
  private asset(): AssetInfo {
    return ASSETS[this.event.bondAsset ?? "ckb"];
  }

  /** A running wallet serves the next ticket opened in this tab: take that event's bond asset. */
  useEvent(event: WalletEventInfo): void {
    this.event = { ...this.event, bondAsset: event.bondAsset, guestChannelStablecoin: event.guestChannelStablecoin };
  }

  private async hubChannel() {
    const res = await this.rpc("list_channels", [{ pubkey: this.event.hubPubkey }]);
    return pickChannel(parseChannels(res), this.event.hubPubkey, this.asset().id);
  }

  /** The channel amount for this event's asset: CKB shannons, or the stablecoin's base units. */
  private channelAmount(): bigint {
    const asset = this.asset();
    if (!asset.udt) return ckbToShannons(this.event.guestChannelCkb);
    if (!this.event.guestChannelStablecoin) throw new WalletError("channel_failed", `No ${asset.symbol} channel size for this event`);
    return BigInt(this.event.guestChannelStablecoin);
  }

  /**
   * Waits until the wallet's on-chain funds can open the channel (the treasury's gift or top-up
   * may still be confirming). fnn accepts open_channel before it builds the funding transaction,
   * so a short wallet would otherwise sit in NegotiatingFunding.
   */
  private async waitForFunds(amount: bigint, onProgress: (p: ChannelProgress) => void, signal?: AbortSignal): Promise<void> {
    const asset = this.asset();
    const address = this.identity?.ckbAddress;
    if (!address) return;
    const { ccc } = await import("@ckb-ccc/core");
    const client = networkOf(this.event.fiberMode) === "mainnet" ? new ccc.ClientPublicMainnet({ url: this.event.ckbRpcUrl }) : new ccc.ClientPublicTestnet({ url: this.event.ckbRpcUrl });
    const { script: lock } = await ccc.Address.fromString(address, client);
    const deadline = Date.now() + FUNDS_WAIT_MS;
    for (let first = true; ; first = false) {
      let plainCkb = 0n;
      let udtBalance = 0n;
      let udtCapacity = 0n;
      try {
        plainCkb = BigInt(await client.getBalanceSingle(lock));
        if (asset.udt) {
          const type = ccc.Script.from({ codeHash: asset.udt.script.codeHash, hashType: asset.udt.script.hashType, args: asset.udt.script.args });
          for await (const cell of client.findCells({ script: lock, scriptType: "lock", scriptSearchMode: "exact", filter: { script: type } })) {
            udtBalance += ccc.udtBalanceFrom(cell.outputData);
            udtCapacity += cell.cellOutput.capacity;
          }
        }
      } catch {
        // The public CKB RPC hiccuped: try open_channel anyway, it reports a real shortfall.
        return;
      }
      if (fundsCoverChannel({ asset: asset.id, amount, plainCkb, udtBalance, udtCapacity })) return;
      if (first) onProgress({ state: "WaitingForFunds", channelId: null });
      if (Date.now() > deadline) throw new WalletError("channel_failed", `Your wallet's ${asset.udt ? asset.symbol : "CKB"} has not arrived yet. Try again in a minute.`);
      await sleep(5000, signal);
    }
  }

  async ensureChannel(onProgress: (p: ChannelProgress) => void, signal?: AbortSignal): Promise<{ channelId: string; outpoint: string | null }> {
    let ch = await this.hubChannel();
    if (ch?.state === "ChannelReady") {
      onProgress({ state: ch.state, channelId: ch.channelId });
      return { channelId: ch.channelId, outpoint: ch.outpoint };
    }
    await this.connectHub(signal);
    if (ch && ch.state === "NegotiatingFunding") {
      // A negotiation left over from an earlier attempt never completes; clear it and start again.
      // Later states (funding tx built or signed) finish on their own once the node is back.
      await this.rpc("abandon_channel", [{ channel_id: ch.channelId }]).catch(() => undefined);
      ch = null;
    }
    if (!ch) {
      const funding = this.channelAmount();
      await this.waitForFunds(funding, onProgress, signal);
      const amount = toHex(funding);
      const udt = udtTypeScript(this.asset());
      // The treasury's transfer may still be reaching the CKB indexer: retry a few times.
      for (let attempt = 1; ; attempt++) {
        try {
          const res = (await this.rpc("open_channel", [{ pubkey: this.event.hubPubkey, funding_amount: amount, public: false, ...(udt ? { funding_udt_type_script: udt } : {}) }])) as {
            temporary_channel_id?: string;
          } | null;
          onProgress({ state: "NegotiatingFunding", channelId: res?.temporary_channel_id ?? null });
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (attempt >= 6 || !/balance|capacity|insufficient|cell/i.test(msg)) throw new WalletError("channel_failed", msg);
          onProgress({ state: "WaitingForFunds", channelId: null });
          await sleep(5000, signal);
        }
      }
    }
    let lastState = "";
    let since = Date.now();
    for (;;) {
      await sleep(1500, signal);
      ch = await this.hubChannel();
      if (ch) onProgress({ state: ch.state, channelId: ch.channelId });
      // Compare exactly: "AwaitingChannelReady" contains "ChannelReady".
      if (ch?.state === "ChannelReady") return { channelId: ch.channelId, outpoint: ch.outpoint };
      const state = ch?.state ?? "";
      if (state !== lastState) {
        lastState = state;
        since = Date.now();
      } else if (state === "NegotiatingFunding" && ch && Date.now() - since > STUCK_NEGOTIATION_MS) {
        throw new WalletError("channel_failed", "The hub did not answer the channel request. Retry to try again.");
      }
    }
  }

  async channelInfo(): Promise<ChannelInfo> {
    const ch = await this.hubChannel();
    const hashes = (ch?.pendingTlcs ?? []).map((t) => t.paymentHash).filter((h): h is string => !!h);
    // fnn's local_balance still includes outgoing holds until they settle (a release leaves it
    // unchanged), so what can be spent is local_balance minus offered_tlc_balance.
    const local = ch?.localBalance ?? 0n;
    const offered = ch?.offeredTlcBalance ?? 0n;
    return {
      channelId: ch?.channelId ?? null,
      state: ch?.state ?? "None",
      localBalance: local > offered ? local - offered : 0n,
      offeredTlcBalance: offered,
      pendingTlcs: ch?.pendingTlcs ? ch.pendingTlcs.length : null,
      pendingHashes: hashes,
      watchedByTower: await this.towerHolds(ch?.channelId ?? null),
    };
  }

  /** Asks the watchtower at most once a minute (every 15 s until it holds the channel). */
  private async towerHolds(channelId: string | null): Promise<boolean | undefined> {
    const t = this.tower;
    if (!t || !channelId) return undefined;
    const id = channelId.toLowerCase();
    const held = t.channels.includes(id);
    if (Date.now() - t.checkedAt > (held ? 60_000 : 15_000)) {
      t.checkedAt = Date.now();
      const list = await watchtowerChannels(t.base, t.token);
      if (list) t.channels = list;
    }
    return t.channels.includes(id);
  }

  async dryRun(plan: LockPlanDto): Promise<void> {
    if (!isInvoiceOn(this.event.fiberMode, plan.invoice)) throw new WalletError("wrong_network", `This wallet is not on ${networkInfo(this.event.fiberMode).label.toLowerCase()}`);
    let res: { status?: string; failed_error?: string } | null;
    try {
      res = (await this.rpc("send_payment", [{ ...plan.sendPayment, dry_run: true }])) as { status?: string; failed_error?: string } | null;
    } catch (err) {
      throw new WalletError("route_not_ready", err instanceof Error ? err.message : String(err));
    }
    // A payable route comes back as status "Created"; anything failed means not yet.
    if (res?.status === "Failed") throw new WalletError("route_not_ready", res.failed_error ?? "No route yet");
  }

  async pay(plan: LockPlanDto): Promise<{ paymentHash: string }> {
    // Exactly the server's parameters: tlc_expiry_limit is pinned so the hold window is known.
    const res = (await this.rpc("send_payment", [{ ...plan.sendPayment }])) as { payment_hash?: string; status?: string } | null;
    if (res?.status === "Failed") throw new WalletError("payment_failed", "The payment failed before it reached the host");
    return { paymentHash: res?.payment_hash ?? plan.paymentHash };
  }

  async paymentStatus(paymentHash: string): Promise<PaymentStatus | null> {
    try {
      return parsePaymentStatus(await this.rpc("get_payment", [{ payment_hash: paymentHash }]));
    } catch (err) {
      if (isNotFoundError(err)) return null;
      throw err;
    }
  }

  async onExpectedNetwork(): Promise<boolean> {
    return this.onNetwork;
  }

  acceptsInvoice(invoice: string): boolean {
    return isInvoiceOn(this.event.fiberMode, invoice);
  }

  async stop(): Promise<void> {
    const f = this.fiber;
    this.fiber = null;
    this.identity = null;
    this.starting = null;
    try {
      await f?.stop();
    } finally {
      releaseWalletLock();
    }
  }
}

/**
 * Adds the registered stablecoins of this network that fiber-js does not whitelist itself (Vowd's
 * testnet stand-in), so the node can open and keep channels in them. RUSD and USDI ship with it.
 */
function addStablecoinWhitelist(doc: import("yaml").Document, mode: FiberMode): void {
  const net = networkOf(mode);
  const present = (doc.getIn(["ckb", "udt_whitelist"]) as import("yaml").YAMLSeq | undefined)?.toJSON() as { script?: unknown }[] | undefined;
  for (const asset of Object.values(ASSETS)) {
    if (!asset.udt || !asset.networks.includes(net)) continue;
    const want = toRpcScript(asset.udt.script);
    const listed = (present ?? []).some((e) => {
      const sc = e.script as { args?: string } | undefined;
      return !!sc && sameScript({ ...sc, args: String(sc.args ?? "").replace(/^\^/, "").replace(/\$$/, "") }, want);
    });
    if (!listed) doc.addIn(["ckb", "udt_whitelist"], doc.createNode(failsafeYamlValue(fnnWhitelistEntry(asset, parseAmount(asset, 1)))));
  }
}
