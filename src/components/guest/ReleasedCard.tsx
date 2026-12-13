"use client";
// G5: the release as the guest sees it. "Released in N ms. Nothing moved. Fee 0." with the
// channel balance before and after (the total never changes: that is the point).
import { Hash, Spinner } from "@/components/ui";
import { totalOf, type BalanceSnapshot } from "@/lib/client/release-watch";
import { formatBond, type AssetId } from "@/lib/shared/assets";

export interface ReleaseView {
  mode: "live" | "after";
  phase: "watching" | "released" | "timeout" | "kept" | "waiting_wallet";
  latencyMs: number | null;
  before: BalanceSnapshot | null;
  after: BalanceSnapshot | null;
  paymentHash: string;
}

function Balance({ title, b, asset }: { title: string; b: BalanceSnapshot | null; asset?: AssetId }) {
  return (
    <div className="rounded-lg border border-released/25 bg-surface px-4 py-3">
      <p className="label-mono text-ink-3">{title}</p>
      {b ? (
        <>
          <p className="tabular mt-1.5 font-mono text-[20px] font-semibold text-ink">{formatBond(totalOf(b), asset)}</p>
          <p className="tabular text-[12px] text-ink-3">
            {formatBond(b.local, asset)} available + {formatBond(b.held, asset)} held
          </p>
        </>
      ) : (
        <p className="mt-1 text-[13px] text-ink-3">Not read</p>
      )}
    </div>
  );
}

export function ReleasedCard({ view, serverLatencyMs, asset }: { view: ReleaseView | null; serverLatencyMs: number | null; asset?: AssetId }) {
  // A live measurement from this tab, else the one this browser reported earlier (e.g. before a reload).
  const latency = view?.mode === "live" && view.latencyMs !== null ? view.latencyMs : serverLatencyMs;
  const watching = view?.phase === "watching";
  // "Away" only when no release was ever measured live in this browser.
  const away = view?.mode === "after" && serverLatencyMs === null && view.phase !== "kept";
  const headline = watching
    ? "Releasing your hold"
    : view?.phase === "kept"
      ? "Your wallet reports this hold as paid"
      : latency !== null
        ? `Released in ${latency.toLocaleString("en-US")} ms. Nothing moved. Fee 0.`
        : "Released. Nothing moved. Fee 0.";
  return (
    <section aria-live="polite" className="overflow-hidden rounded-[var(--radius-card)] border border-released/35 bg-released-bg">
      <div aria-hidden="true" className="flex items-center justify-between gap-3 border-b border-released/20 px-4 py-2 font-mono text-[11.5px] uppercase tracking-[0.08em] text-released sm:px-5">
        <span>[ Release ]</span>
        <span>{watching ? "watching" : view?.phase === "kept" ? "paid" : "fee 0"}</span>
      </div>
      <div className="flex items-start gap-3 p-4 sm:p-5">
        <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-released text-on-fill" aria-hidden="true">
          {watching ? <Spinner className="h-4 w-4" /> : "✓"}
        </span>
        <div className="min-w-0">
          <h2 className="text-[19px] font-semibold leading-snug tracking-tight text-released sm:text-[21px]">{headline}</h2>
          {away && <p className="mt-1 text-[14px] text-ink-2">You were checked in while this browser was away. Your money never moved in between.</p>}
          {watching && <p className="mt-1 text-[14px] text-ink-2">Checked in. Waiting for your wallet to see the hold fail back...</p>}
          {view?.phase === "waiting_wallet" && <p className="mt-1 text-[14px] text-ink-2">Unlock your wallet below to see it return to your channel.</p>}
          {view?.phase === "timeout" && (
            <p className="mt-1 text-[14px] text-ink-2">The receiving node released the hold. Your wallet has not caught up yet; it will when it next connects.</p>
          )}
        </div>
      </div>
      {view && view.mode === "live" && (view.before || view.after) && (
        <div className="grid grid-cols-1 gap-3 px-4 pb-4 sm:grid-cols-2 sm:px-5">
          <Balance title="Channel before" b={view.before} asset={asset} />
          <Balance title="Channel after" b={view.after} asset={asset} />
        </div>
      )}
      {view && view.mode === "after" && view.after && (
        // One reading after the fact: a single full-width tile, no empty second column.
        <div className="px-4 pb-4 sm:px-5">
          <Balance title="Your channel now" b={view.after} asset={asset} />
        </div>
      )}
      {view && (
        <div className="border-t border-released/20 px-4 py-3 sm:px-5">
          <Hash value={view.paymentHash} label="Payment hash" chars={8} />
        </div>
      )}
    </section>
  );
}
