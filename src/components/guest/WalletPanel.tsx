"use client";
// G7: the wallet in this browser. Node key, channel balance, holds pending on the channel and how
// many more holds fit. Collapsible so the ticket stays the focus.
import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Chip, Hash, Spinner, cx } from "@/components/ui";
import { holdsThatFit } from "@/lib/client/capacity";
import { channelHeldBackCkb } from "@/lib/client/channels";
import type { ChannelInfo, GuestWallet, WalletIdentity } from "@/lib/client/wallet";
import { formatBond, type AssetId } from "@/lib/shared/assets";
import { PasswordForm } from "./GuestProblem";
import { ChevronIcon, WalletIcon } from "./icons";

export interface ChannelSnapshot {
  info: ChannelInfo;
  at: number;
}

/** Polls the channel while the wallet runs; the latest snapshot is the "before" of a release. */
export function useChannelInfo(wallet: GuestWallet | null, active: boolean): { snap: ChannelSnapshot | null; error: string | null; refresh: () => Promise<ChannelSnapshot | null>; latest: React.RefObject<ChannelSnapshot | null> } {
  const [snap, setSnap] = useState<ChannelSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef<ChannelSnapshot | null>(null);
  const refresh = useCallback(async () => {
    if (!wallet) return null;
    try {
      const info = await wallet.channelInfo();
      const s = { info, at: Date.now() };
      latest.current = s;
      setSnap(s);
      setError(null);
      return s;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    }
  }, [wallet]);
  useEffect(() => {
    if (!wallet || !active) return;
    let stop = false;
    let t: ReturnType<typeof setTimeout>;
    const loop = async () => {
      await refresh();
      if (!stop) t = setTimeout(loop, 15_000);
    };
    void loop();
    return () => {
      stop = true;
      clearTimeout(t);
    };
  }, [wallet, active, refresh]);
  return { snap, error, refresh, latest };
}

export function WalletPanel({
  kind,
  identity,
  snap,
  error,
  bondShannons,
  bondAsset,
  canUnlock,
  unlocking,
  onUnlock,
  defaultOpen = false,
  passwordWallet = false,
}: {
  kind: "fiber" | "sim";
  identity: WalletIdentity | null;
  snap: ChannelSnapshot | null;
  error: string | null;
  bondShannons: string;
  /** The channel shown is the one for this asset (absent: CKB). */
  bondAsset?: AssetId;
  canUnlock: boolean;
  unlocking: boolean;
  onUnlock: (password?: string) => void;
  defaultOpen?: boolean;
  /** This browser's wallet is the password fallback: unlock with the password, not a passkey. */
  passwordWallet?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const bond = BigInt(bondShannons);
  const fit = snap ? holdsThatFit({ localBalance: snap.info.localBalance, bond }) : null;
  const pendingCount = snap?.info.pendingTlcs ?? null;
  return (
    <section className="overflow-hidden rounded-[var(--radius-card)] border border-line bg-surface shadow-[var(--shadow-card)]">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-controls="wallet-panel-body"
        className="flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors outline-offset-[-2px] hover:bg-sunken/60 sm:px-5"
      >
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-line bg-sunken text-ink-2">
          <WalletIcon />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[15px] font-semibold text-ink">Your wallet</span>
          <span className="block truncate font-mono text-[12.5px] text-ink-3">
            {identity
              ? snap
                ? `${formatBond(snap.info.localBalance, bondAsset)} available`
                : "Reading your channel..."
              : canUnlock
                ? "Locked in this tab"
                : "No wallet in this browser"}
          </span>
        </span>
        {kind === "sim" && <Chip tone="sim">SIMULATED</Chip>}
        <ChevronIcon className={cx("h-4 w-4 shrink-0 text-ink-3 transition-transform", open && "rotate-90")} />
      </button>
      {open && (
        <div id="wallet-panel-body" className="border-t border-line px-4 py-4 sm:px-5">
          {!identity ? (
            <div className="flex flex-col items-start gap-3">
              <p className="text-[14px] text-ink-2">
                {canUnlock
                  ? "Unlock your wallet to see its channel and watch your hold be released live at the door."
                  : "This browser has no Vowd wallet. Holds made elsewhere still resolve on their own."}
              </p>
              {canUnlock &&
                (passwordWallet ? (
                  <PasswordForm mode="unlock" busy={unlocking} onSubmit={(pw) => onUnlock(pw)} />
                ) : (
                  <Button size="sm" onClick={() => onUnlock()} loading={unlocking}>
                    {kind === "sim" ? "Start the simulated wallet" : "Unlock with passkey"}
                  </Button>
                ))}
            </div>
          ) : (
            <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-[14px] sm:grid-cols-2">
              <div className="sm:col-span-2">
                <dt className="label-mono text-ink-3">Node public key</dt>
                <dd className="mt-1">
                  <Hash value={identity.nodePubkey} chars={10} />
                </dd>
              </div>
              <div>
                <dt className="label-mono text-ink-3">Channel balance</dt>
                <dd className="tabular mt-1 text-ink">
                  {snap ? (
                    <>
                      {formatBond(snap.info.localBalance, bondAsset)} available
                      <span className="block text-[13px] text-ink-3">
                        {formatBond(channelHeldBackCkb(bondAsset), "ckb")} set aside by the channel, returned when it closes
                      </span>
                    </>
                  ) : (
                    <Spinner className="h-4 w-4 text-ink-3" />
                  )}
                </dd>
              </div>
              <div>
                <dt className="label-mono text-ink-3">Holds pending</dt>
                <dd className="tabular mt-1 text-ink">
                  {snap ? (
                    <>
                      {pendingCount ?? (snap.info.offeredTlcBalance > 0n ? "1 or more" : 0)}
                      {snap.info.offeredTlcBalance > 0n && <span className="text-ink-3"> ({formatBond(snap.info.offeredTlcBalance, bondAsset)} held)</span>}
                    </>
                  ) : (
                    <Spinner className="h-4 w-4 text-ink-3" />
                  )}
                </dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="label-mono text-ink-3">Room for more</dt>
                <dd className="mt-1 text-ink">
                  {fit === null ? (
                    <Spinner className="h-4 w-4 text-ink-3" />
                  ) : (
                    <span className="tabular">
                      {fit} more {formatBond(bondShannons, bondAsset)} {fit === 1 ? "hold fits" : "holds fit"}
                    </span>
                  )}
                </dd>
              </div>
              {snap?.info.channelId && (
                <div className="sm:col-span-2">
                  <dt className="label-mono text-ink-3">Channel</dt>
                  <dd className="mt-1 flex flex-wrap items-center gap-2">
                    <Hash value={snap.info.channelId} chars={8} />
                    <span className="font-mono text-[12px] text-ink-3">{snap.info.state}</span>
                  </dd>
                </div>
              )}
              {identity.watched !== undefined && (
                <div className="sm:col-span-2">
                  <dt className="label-mono text-ink-3">Watchtower</dt>
                  <dd className="mt-1 text-ink">
                    {!identity.watched
                      ? "Off: Vowd's watchtower could not be reached, so the channel is watched only while this page is open."
                      : snap?.info.watchedByTower === undefined
                        ? "On: the channel is reported to Vowd's watchtower once it opens."
                        : snap.info.watchedByTower
                          ? "On: Vowd's watchtower guards this channel while the page is closed."
                          : "Not watched: this channel opened while Vowd's watchtower was off, so it is watched only while this page is open."}
                  </dd>
                </div>
              )}
              <div className="sm:col-span-2">
                <dt className="label-mono text-ink-3">CKB address</dt>
                <dd className="mt-1">
                  <Hash value={identity.ckbAddress} chars={10} />
                </dd>
              </div>
              {error && <p className="text-[13px] text-kept sm:col-span-2">Could not read the channel: {error}</p>}
            </dl>
          )}
        </div>
      )}
    </section>
  );
}
