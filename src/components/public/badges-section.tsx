"use client";
// Attendance badges on the public log: each badge Vowd minted for this event, with its Spore id
// and transaction on the CKB explorer. Badge ids only; wallets are not listed here.
import { useEffect } from "react";
import { Chip, Hash, MockLabel } from "@/components/ui";
import type { PublicBadgesDto } from "@/lib/shared/api";
import { EmptyBlock, ResponsiveTable, SectionCard, type Column } from "@/components/host/blocks";
import { formatDayTimeZone } from "@/lib/client/time";

type Item = PublicBadgesDto["items"][number];

export function BadgesSection({ badges, tz }: { badges: PublicBadgesDto; tz: string }) {
  // The log loads after the page, so the browser could not jump to #badges (the ticket's link) itself.
  useEffect(() => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    if (id === "badges" || id.startsWith("badge-")) document.getElementById(id)?.scrollIntoView({ block: "start" });
  }, []);
  const columns: Column<Item>[] = [
    {
      key: "badge",
      header: "Badge",
      primary: true,
      cell: (b) => (
        <span id={`badge-${b.sporeId}`} className="whitespace-nowrap">
          <Hash value={b.sporeId} chars={6} />
        </span>
      ),
    },
    { key: "time", header: "Minted", className: "whitespace-nowrap", cell: (b) => <span className="tabular">{formatDayTimeZone(b.mintedAt, tz)}</span> },
    {
      key: "links",
      header: "On chain",
      cell: (b) =>
        b.explorerUrl || b.txUrl ? (
          <span className="flex flex-wrap gap-x-3 gap-y-1">
            {b.explorerUrl && (
              <a href={b.explorerUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-accent underline underline-offset-2">
                Badge
              </a>
            )}
            {b.txUrl && (
              <a href={b.txUrl} target="_blank" rel="noopener noreferrer" className="font-medium text-accent underline underline-offset-2">
                Transaction
              </a>
            )}
          </span>
        ) : (
          <span className="text-ink-3">Simulated</span>
        ),
    },
  ];
  const chain = badges.simulated ? "the simulated network" : badges.network === "mainnet" ? "CKB" : "CKB testnet";
  return (
    <section id="badges" className="scroll-mt-6">
      <SectionCard
        title="Attendance badges"
        description={`Checked-in guests can collect a badge for this event: a Spore on ${chain} in their own wallet, which links that wallet to this log in public. Only guests who asked for one have one.`}
        actions={
          badges.collectionUrl ? (
            <a
              href={badges.collectionUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex h-9 items-center justify-center rounded-lg border border-line-strong bg-surface px-3 text-[13.5px] font-medium text-ink hover:border-ink-3 hover:bg-sunken"
            >
              Collection on explorer
            </a>
          ) : undefined
        }
      >
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {badges.simulated ? <Chip tone="sim">SIMULATED: nothing minted on chain</Chip> : badges.network === "testnet" ? <MockLabel>badges minted on CKB testnet</MockLabel> : null}
          <span className="font-mono text-[12.5px] text-ink-3">
            {badges.items.length} {badges.items.length === 1 ? "badge" : "badges"} minted
          </span>
        </div>
        {badges.items.length === 0 ? (
          <EmptyBlock title="No badges yet">Badges appear here once checked-in guests collect them.</EmptyBlock>
        ) : (
          <ResponsiveTable caption="Attendance badges" columns={columns} rows={badges.items} rowKey={(b) => b.sporeId} />
        )}
      </SectionCard>
    </section>
  );
}
