"use client";
// Building blocks shared by the host console, the door scanner, the public log and the admin view:
// page heads, hairline panels with mono titles, loading, error and empty states, a copyable field,
// a table that stacks into cards on phones, and the "needs attention" list. They are styled with
// utilities over the theme tokens only (never the console stylesheet), so the public pages that
// reuse them look the same.
import Link from "next/link";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Button, Notice, Spinner, cx } from "@/components/ui";
import type { ApiClientError } from "./api";

// ---------- page and panels ----------

/**
 * The head of a page: a mono eyebrow, an optional title, a lead paragraph and actions on the right.
 * In the console the top bar already carries the page's h1, so pages there pass a title only when
 * it says something the top bar does not, and it renders as an h2; `level` 1 is for pages outside
 * the console frame.
 */
export function PageHeader({ eyebrow, title, children, actions, level = 2 }: { eyebrow?: ReactNode; title?: ReactNode; children?: ReactNode; actions?: ReactNode; level?: 1 | 2 }) {
  const H = level === 1 ? "h1" : "h2";
  return (
    <div className="mb-[26px] flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div className="grid min-w-0 gap-2">
        {eyebrow && <p className="font-mono text-[10.5px] font-medium uppercase tracking-[0.12em] text-ink-3">{eyebrow}</p>}
        {title && <H className="break-words text-[24px] font-[580] leading-[1.15] tracking-[-0.03em] text-ink sm:text-[28px]">{title}</H>}
        {children && <div className="max-w-[760px] text-[15.5px] leading-[1.55] text-ink-2 sm:text-[16.5px]">{children}</div>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2.5">{actions}</div>}
    </div>
  );
}

const panel = "min-w-0 overflow-hidden rounded-[var(--ui-radius)] border border-line bg-surface shadow-[var(--ui-shadow-sm)]";
/** The mono uppercase title of a panel. */
export const panelTitle = "font-mono text-[11px] font-medium uppercase tracking-[0.12em] text-ink-2";

/**
 * A titled panel: a header row (title, optional description and actions) over a hairline, then the
 * body. `flush` drops the body padding for edge-to-edge tables and lists.
 */
export function SectionCard({
  title,
  description,
  children,
  actions,
  className,
  flush = false,
  id,
}: {
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
  flush?: boolean;
  id?: string;
}) {
  return (
    <section id={id} className={cx(panel, "scroll-mt-24", className)}>
      <div className="border-b border-line px-4 py-3.5 sm:px-[18px]">
        {/* Title and actions share a row and wrap only when the actions need the width. */}
        <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h2 className={cx("min-w-0", panelTitle)}>{title}</h2>
          {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
        </div>
        {description && <div className="mt-1.5 max-w-3xl text-[13px] leading-relaxed text-ink-3">{description}</div>}
      </div>
      <div className={flush ? undefined : "px-4 py-4 sm:px-[18px]"}>{children}</div>
    </section>
  );
}

// ---------- states ----------

export function LoadingBlock({ label = "Loading" }: { label?: string }) {
  return (
    <div role="status" aria-live="polite" className="flex items-center gap-2.5 py-[22px] text-[15px] text-ink-3">
      <Spinner className="h-[18px] w-[18px]" />
      <span>{label}...</span>
    </div>
  );
}

export function ErrorBlock({ error, title = "Could not load this", onRetry }: { error: ApiClientError | Error; title?: string; onRetry?: () => void }) {
  return (
    <Notice tone="error" title={title}>
      <p>{error.message}</p>
      {onRetry && (
        <Button variant="secondary" size="sm" className="mt-3" onClick={onRetry}>
          Try again
        </Button>
      )}
    </Notice>
  );
}

export function EmptyBlock({ title, children, action, className }: { title: string; children?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cx("grid justify-items-center gap-2 rounded-[var(--ui-radius)] border border-line bg-surface px-5 py-9 text-center shadow-[var(--ui-shadow-sm)]", className)}>
      <p className="text-[16px] font-[580] tracking-[-0.015em] text-ink">{title}</p>
      {children && <div className="max-w-[460px] text-[14.5px] leading-relaxed text-ink-3">{children}</div>}
      {action && <div className="mt-2 flex flex-wrap justify-center gap-2.5">{action}</div>}
    </div>
  );
}

/** A small coloured dot before a word, for health and status lines. */
export function StatusDot({ tone, children }: { tone: "ok" | "warn" | "bad" | "idle"; children: ReactNode }) {
  const dot = { ok: "bg-released", warn: "bg-held", bad: "bg-kept", idle: "bg-[var(--faint)]" }[tone];
  return (
    <span className="inline-flex items-center gap-[7px]">
      <span aria-hidden="true" className={cx("h-1.5 w-1.5 shrink-0 rounded-full", dot)} />
      {children}
    </span>
  );
}

// ---------- copy field ----------

/** A read-only value with a Copy button, for share links, snippets and keys. */
export function CopyField({ label, value, multiline = false, id, hint }: { label: string; value: string; multiline?: boolean; id: string; hint?: ReactNode }) {
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");
  const copy = () => {
    const done = (ok: boolean) => {
      setCopied(ok ? "copied" : "failed");
      setTimeout(() => setCopied("idle"), 1500);
    };
    if (!navigator.clipboard) return done(false);
    navigator.clipboard.writeText(value).then(
      () => done(true),
      () => done(false),
    );
  };
  const field =
    "w-full rounded-[9px] border border-line bg-sunken px-3 text-[14px] text-ink-2 focus:border-ink focus:shadow-[0_0_0_3px_color-mix(in_srgb,var(--ink)_12%,transparent)] focus:outline-none";
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <label htmlFor={id} className="text-[13.5px] font-[560] text-ink-2">
        {label}
      </label>
      <div className={cx("flex gap-2", multiline ? "flex-col sm:flex-row sm:items-start" : "items-center")}>
        {multiline ? (
          <AutoHeightTextarea id={id} value={value} className={cx(field, "min-h-[96px] resize-none overflow-hidden py-2 font-mono text-[13px] leading-relaxed")} />
        ) : (
          <input id={id} readOnly value={value} className={cx(field, "h-10 min-w-0 font-mono text-[13px]")} onFocus={(e) => e.currentTarget.select()} />
        )}
        <Button type="button" variant="secondary" size="sm" className={cx("shrink-0", multiline ? "self-start sm:h-10" : "h-10")} onClick={copy} aria-live="polite">
          {copied === "copied" ? "Copied" : copied === "failed" ? "Select and copy" : "Copy"}
        </Button>
      </div>
      {hint && <p className="text-[12.5px] text-ink-3">{hint}</p>}
    </div>
  );
}

// ---------- table ----------

export interface Column<Row> {
  key: string;
  header: ReactNode;
  cell: (row: Row) => ReactNode;
  /** Extra classes for the desktop cell. */
  className?: string;
  /** Hide this column's label in the stacked card (for a title-like first column). */
  primary?: boolean;
}

/**
 * A table on wide screens, a list of cards under 640 px. Only one is displayed at a time; the
 * hidden one is `display: none`, so screen readers read a single copy. `inset` pads the first and
 * last columns for a table placed edge to edge in a flush panel.
 */
export function ResponsiveTable<Row>({
  columns,
  rows,
  rowKey,
  caption,
  emptyText = "Nothing yet.",
  inset = false,
}: {
  columns: Column<Row>[];
  rows: Row[];
  rowKey: (row: Row) => string;
  caption?: string;
  emptyText?: string;
  inset?: boolean;
}) {
  if (rows.length === 0) return <p className="px-4 py-8 text-center text-[14px] text-ink-3">{emptyText}</p>;
  const primary = columns.find((c) => c.primary);
  const edge = inset ? "first:pl-[18px] last:pr-[18px]" : "first:pl-0 last:pr-0";
  return (
    <>
      <div className="hidden overflow-x-auto sm:block">
        <table className="tabular w-full border-collapse text-left text-[13.5px]">
          {caption && <caption className="sr-only">{caption}</caption>}
          <thead>
            <tr className="border-b border-line">
              {columns.map((c) => (
                <th
                  key={c.key}
                  scope="col"
                  className={cx("whitespace-nowrap px-3.5 py-2.5 font-mono text-[10.5px] font-medium uppercase tracking-[0.1em] text-ink-3", edge, c.className)}
                >
                  {c.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={rowKey(r)} className="border-t border-[var(--line-2)] align-top transition-colors first:border-t-0 hover:bg-[var(--panel-2)]">
                {columns.map((c) => (
                  <td key={c.key} className={cx("px-3.5 py-[11px]", edge, c.className)}>
                    {c.cell(r)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ul className={cx("flex flex-col gap-3 sm:hidden", inset && "p-3")} aria-label={caption}>
        {rows.map((r) => (
          <li key={rowKey(r)} className="rounded-[10px] border border-line bg-surface px-4 py-3">
            {primary && <div className="mb-2 text-[15px] font-medium text-ink">{primary.cell(r)}</div>}
            <dl className="grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-[14px]">
              {columns
                .filter((c) => !c.primary)
                .map((c) => (
                  <div key={c.key} className="contents">
                    <dt className="whitespace-nowrap pt-0.5 font-mono text-[10.5px] uppercase tracking-[0.08em] text-ink-3">{c.header}</dt>
                    <dd className="min-w-0 text-ink">{c.cell(r)}</dd>
                  </div>
                ))}
            </dl>
          </li>
        ))}
      </ul>
    </>
  );
}

// ---------- needs attention ----------

export interface AttentionEntry {
  key: string;
  kicker: string;
  title: string;
  body?: ReactNode;
  href?: string;
  action?: string;
  tone: "held" | "kept" | "accent" | "neutral";
}

/** The "needs attention" list: a mono kicker with a tone dot, a title, a line and one action each. */
export function AttentionList({ items, max = 6 }: { items: AttentionEntry[]; max?: number }) {
  const dot = { held: "bg-held", kept: "bg-kept", accent: "bg-ink", neutral: "bg-[var(--faint)]" };
  const shown = items.slice(0, max);
  return (
    <ul className="grid">
      {shown.map((i) => (
        <li key={i.key} className="grid gap-1.5 border-t border-[var(--line-2)] px-4 py-[15px] first:border-t-0 sm:px-[18px]">
          <p className="flex min-w-0 items-center gap-2 font-mono text-[10px] uppercase tracking-[0.12em] text-ink-3">
            <span aria-hidden="true" className={cx("h-1.5 w-1.5 shrink-0 rounded-full", dot[i.tone])} />
            <span className="truncate">{i.kicker}</span>
          </p>
          <p className="text-[16px] font-[580] leading-snug tracking-[-0.015em] text-ink">{i.title}</p>
          {i.body && <p className="text-[13px] leading-snug text-ink-3">{i.body}</p>}
          {i.href && i.action && (
            <div className="mt-1">
              <Link
                href={i.href}
                className="inline-flex items-center rounded-[8px] border border-line bg-surface px-2.5 py-1.5 text-[13px] font-[540] text-ink shadow-[var(--ui-shadow-sm)] transition-colors hover:border-line-strong"
              >
                {i.action}
              </Link>
            </div>
          )}
        </li>
      ))}
      {items.length > max && <li className="border-t border-[var(--line-2)] px-4 py-3 text-[13px] text-ink-3 sm:px-[18px]">And {items.length - max} more on the events list.</li>}
    </ul>
  );
}

// ---------- internals ----------

/** A read-only textarea that grows to show all of its text, at any width. */
function AutoHeightTextarea({ id, value, className }: { id: string; value: string; className: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight + 2}px`;
    };
    fit();
    // Re-measure only when the width changes (the height is ours), so resizing never loops.
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [value]);
  return <textarea ref={ref} id={id} readOnly value={value} rows={1} className={className} onFocus={(e) => e.currentTarget.select()} />;
}
