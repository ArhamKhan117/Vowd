// One wallet per tab, kept at module level (not in a React effect) so it survives soft
// navigation from setup to the ticket and React's development double-mount. A hard reload starts
// fresh: the next start() asks for the passkey again.
import type { FiberMode } from "@/lib/shared/network";
import { guestStorage, type WalletRecord } from "../ticket-store";
import { FiberWallet, savedCredentialKind, type CredentialChoice } from "./fiber-wallet";
import { SimWallet } from "./sim-wallet";
import { WalletError, type GuestWallet, type WalletEventInfo, type WalletIdentity } from "./types";

export { passkeySupport, preloadWalletModules, savedCredentialKind, type CredentialChoice } from "./fiber-wallet";
export type { ChannelInfo, GuestWallet, WalletEventInfo, WalletIdentity } from "./types";
export { WalletError } from "./types";

let current: GuestWallet | null = null;
let started: WalletIdentity | null = null;
/** Cached so React's useSyncExternalStore sees a stable snapshot between changes. */
let snapshot: { wallet: GuestWallet; identity: WalletIdentity } | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  snapshot = current && started ? { wallet: current, identity: started } : null;
  for (const l of listeners) l();
}

export function onWalletChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function walletInfoFromEvent(e: WalletEventInfo): WalletEventInfo {
  return {
    hubPubkey: e.hubPubkey,
    hubMultiaddr: e.hubMultiaddr,
    ckbRpcUrl: e.ckbRpcUrl,
    watchtowerUrl: e.watchtowerUrl ?? null,
    guestChannelCkb: e.guestChannelCkb,
    fiberMode: e.fiberMode,
    ...(e.bondAsset && e.bondAsset !== "ckb" ? { bondAsset: e.bondAsset, guestChannelStablecoin: e.guestChannelStablecoin } : {}),
  };
}

/** The wallet for this tab, created on first use. A different credential choice replaces it. */
export function getWallet(event: WalletEventInfo, choice?: CredentialChoice): GuestWallet {
  const wantKind = event.fiberMode === "sim" ? "sim" : "fiber";
  // A running wallet is kept; an idle one is replaced when the guest picks another credential.
  if (current && current.kind === wantKind && (started || !choice)) {
    current.useEvent?.(event);
    return current;
  }
  current = wantKind === "sim" ? new SimWallet(event) : new FiberWallet(event, choice ?? { kind: "passkey" });
  return current;
}

let preferred: CredentialChoice | undefined;

/** The guest picked a password wallet or a fresh passkey; used by the next start. */
export function setPreferredCredential(choice: CredentialChoice | undefined): void {
  preferred = choice;
}

/** Starts the tab's wallet and remembers its identity for the rest of the session. */
export async function startWallet(event: WalletEventInfo, choice?: CredentialChoice): Promise<{ wallet: GuestWallet; identity: WalletIdentity }> {
  const wanted = choice ?? preferred;
  const wallet = getWallet(event, wanted);
  const identity = await wallet.start();
  if (wanted?.kind === "password") {
    // A typo derives a different (empty) wallet; never let it replace this browser's wallet.
    const rec = await loadWalletRecord("fiber").catch(() => null);
    if (rec && rec.credential === "password" && rec.nodePubkey !== identity.nodePubkey) {
      await wallet.stop().catch(() => undefined);
      current = null;
      throw new WalletError("wrong_password", "That password does not unlock this browser's wallet.");
    }
  }
  // A fresh-passkey request is one-off: later starts unlock the wallet just made.
  preferred = undefined;
  started = identity;
  notify();
  return { wallet, identity };
}

/** The wallet if it is already running in this tab (no prompt needed). */
export function runningWallet(): { wallet: GuestWallet; identity: WalletIdentity } | null {
  return snapshot;
}

export async function stopWallet(): Promise<void> {
  const w = current;
  current = null;
  started = null;
  await w?.stop();
  notify();
}

/** Whether this browser has a wallet of the event's kind (it may still need unlocking). */
export function browserHasWallet(fiberMode: FiberMode): boolean {
  if (typeof localStorage === "undefined") return false;
  if (fiberMode === "sim") return !!localStorage.getItem("vowd-sim-payer");
  return savedCredentialKind() !== null;
}

export async function loadWalletRecord(kind: "fiber" | "sim"): Promise<WalletRecord | null> {
  return (await guestStorage().wallets.get(kind)) ?? null;
}

export async function saveWalletRecord(rec: WalletRecord): Promise<void> {
  await guestStorage().wallets.put(rec);
}

if (typeof window !== "undefined") {
  // Stop the node cleanly when the tab goes away so IndexedDB writes are flushed.
  window.addEventListener("pagehide", (e) => {
    if (!e.persisted && current?.kind === "fiber") void current.stop().catch(() => undefined);
  });
}
