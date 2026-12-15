"use client";
// Approval events: the guests' requests, each with its bond status, and Approve / Decline. A
// request locks the bond before the host decides; declining releases it (nothing moves).
// Also home of DataTable, the console table the event dashboard shares with this panel.
import { useMemo, useState, type ReactNode } from "react";
import { Button, Chip, cx } from "@/components/ui";
import type { DashboardHoldRow, HostEventDto } from "@/lib/shared/api";
import { formatBond } from "@/lib/shared/assets";
import { ApiClientError, hostApi } from "./api";
import { SectionCard, type Column } from "./blocks";
import { ConfirmDialog } from "./dialog";
import { useHostSession } from "./session";
import { formatInZone, formatRelative } from "./time";

type Action = { kind: "approve" | "decline"; row: DashboardHoldRow };

/** The bond behind a request, as the host may see it (never the guest's other events). */
function bondLine(r: DashboardHoldRow): { label: string; tone: "released" | "held" | "neutral"; ready: boolean } {
  if (r.bondWaived) return { label: "Bond waived (trusted)", tone: "released", ready: true };
  const parts = r.holdParts.length > 0 ? r.holdParts : r.hold ? [r.hold] : [];
  if (parts.length > 0 && parts.every((h) => h.state === "held")) return { label: "Bond held", tone: "held", ready: true };
  if (parts.some((h) => ["invoice_open", "invoice_pending", "unknown", "held"].includes(h.state))) return { label: "Bond on its way", tone: "neutral", ready: false };
  return { label: "No bond yet", tone: "neutral", ready: false };
}

export function RequestsPanel({ rows, event, now, onChanged }: { rows: DashboardHoldRow[]; event: HostEventDto; now: number; onChanged: () => void }) {
  const { csrf } = useHostSession();
  const [action, setAction] = useState<Action | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = useMemo(() => rows.filter((r) => r.rsvpState === "requested").sort((a, b) => a.createdAt - b.createdAt), [rows]);
  const answered = rows.filter((r) => r.approval !== null && r.approval.state !== "pending").length;
  const decideAt = event.approval?.decideAt ?? null;
  const seatsLeft = Math.max(0, event.capacity - event.seatsHeld);

  const run = () => {
    if (!action) return;
    setBusy(true);
    setError(null);
    const call = action.kind === "approve" ? hostApi.approveRequest(action.row.rsvpId, csrf) : hostApi.declineRequest(action.row.rsvpId, csrf);
    call.then(
      () => {
        setBusy(false);
        setAction(null);
        onChanged();
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof ApiClientError ? err.message : "That did not work. Try again.");
      },
    );
  };

  const columns: Column<DashboardHoldRow>[] = [
    {
      key: "guest",
      header: "Guest",
      primary: true,
      cell: (r) => (
        <div className="min-w-0">
          <p className="font-medium text-ink">{r.name}</p>
          <p className="break-all text-[12.5px] text-ink-3">{r.email}</p>
        </div>
      ),
    },
    {
      key: "bond",
      header: "Bond",
      cell: (r) => {
        const b = bondLine(r);
        return <Chip tone={b.tone}>{b.label}</Chip>;
      },
    },
    {
      key: "asked",
      header: "Asked",
      className: "whitespace-nowrap",
      cell: (r) => <span title={formatInZone(r.createdAt, event.timezone)}>{formatRelative(r.createdAt, now)}</span>,
    },
  ];

  const description = (
    <>
      Each request holds its bond until you answer. {seatsLeft === 1 ? "1 seat is" : `${seatsLeft} seats are`} left.
      {decideAt !== null && (
        <>
          {" "}
          Requests still open {formatRelative(decideAt, now)} ({formatInZone(decideAt, event.timezone)}) are declined and released for free.
        </>
      )}
    </>
  );

  return (
    <SectionCard title={`Requests${pending.length > 0 ? ` (${pending.length})` : ""}`} description={description} flush>
      <DataTable
        caption="Requests"
        columns={columns}
        rows={pending}
        rowKey={(r) => r.rsvpId}
        asideKey="bond"
        rowAction={(r) => {
          const b = bondLine(r);
          return (
            <div className="inline-flex flex-wrap gap-2">
              <Button size="sm" onClick={() => setAction({ kind: "approve", row: r })} disabled={!b.ready || seatsLeft === 0} title={!b.ready ? "Approve once the bond is held" : seatsLeft === 0 ? "Every seat is taken" : undefined}>
                Approve
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setAction({ kind: "decline", row: r })}>
                Decline
              </Button>
            </div>
          );
        }}
        emptyText={answered > 0 ? "Every request has an answer." : "No requests yet. Share the link to invite guests."}
      />
      <ConfirmDialog
        open={action !== null}
        onClose={() => {
          if (!busy) {
            setAction(null);
            setError(null);
          }
        }}
        onConfirm={run}
        title={action?.kind === "approve" ? `Approve ${action.row.name}?` : `Decline ${action?.row.name ?? "this guest"}?`}
        confirmLabel={action?.kind === "approve" ? "Approve" : "Decline and release the hold"}
        busy={busy}
        error={error}
      >
        {action?.kind === "approve" ? (
          <p>
            Their seat is confirmed and they get their ticket code.{" "}
            {action.row.bondWaived ? "No bond is held: their attendance record covers it." : `Their ${formatBond(event.bondShannons, event.bondAsset)} hold stays until they check in.`}
          </p>
        ) : (
          <p>Their hold is released at once: nothing moves and there is no fee. They get an email.</p>
        )}
      </ConfirmDialog>
    </SectionCard>
  );
}

/**
 * The console's data table (mono uppercase heads, hairline rows) from 640 px up, and a stacked
 * list of the same cells below it, so a wide table never scrolls sideways on a phone. Only one copy
 * is displayed at a time; the other is display: none, so screen readers and role queries see one.
 */
export function DataTable<Row>({
  columns,
  rows,
  rowKey,
  caption,
  emptyText,
  rowAction,
  asideKey,
}: {
  columns: Column<Row>[];
  rows: Row[];
  rowKey: (row: Row) => string;
  caption: string;
  emptyText: ReactNode;
  /** A control shown at the end of a row (a column on wide screens, under the card on phones). */
  rowAction?: (row: Row) => ReactNode;
  /** On phones, this column sits next to the primary one in the card's head instead of in its list. */
  asideKey?: string;
}) {
  if (rows.length === 0) return <p className="px-[18px] py-8 text-center text-[14px] text-ink-3">{emptyText}</p>;
  const primary = columns.find((c) => c.primary);
  const aside = columns.find((c) => c.key === asideKey);
  const rest = columns.filter((c) => !c.primary && c !== aside);
  return (
    <>
      <div className="table-wrap hidden rounded-none border-0 sm:block [&_th]:bg-transparent">
        <table className="data">
          <caption className="sr-only">{caption}</caption>
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key} scope="col" className="first:pl-[18px] last:pr-[18px]">
                  {c.header}
                </th>
              ))}
              {rowAction && (
                <th scope="col" className="pr-[18px]">
                  <span className="sr-only">Actions</span>
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={rowKey(r)}>
                {columns.map((c) => (
                  <td key={c.key} className={cx("align-top first:pl-[18px] last:pr-[18px]", c.className)}>
                    {c.cell(r)}
                  </td>
                ))}
                {rowAction && <td className="align-top pr-[18px] text-right">{rowAction(r)}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className="grid sm:hidden" aria-label={caption}>
        {rows.map((r) => {
          const action = rowAction?.(r);
          return (
            <li key={rowKey(r)} className="grid gap-2.5 border-t border-line/70 px-4 py-3.5 first:border-t-0">
              {(primary || aside) && (
                <div className="flex items-start justify-between gap-3">
                  {primary && <div className="min-w-0 text-[14.5px]">{primary.cell(r)}</div>}
                  {aside && <div className="shrink-0">{aside.cell(r)}</div>}
                </div>
              )}
              <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[13.5px]">
                {rest.map((c) => (
                  <div key={c.key} className="contents">
                    <dt className="whitespace-nowrap pt-0.5 font-mono text-[10.5px] uppercase tracking-[0.08em] text-ink-3">{c.header}</dt>
                    <dd className="min-w-0 text-ink">{c.cell(r)}</dd>
                  </div>
                ))}
              </dl>
              {action && <div className="flex flex-wrap gap-2">{action}</div>}
            </li>
          );
        })}
      </ul>
    </>
  );
}
