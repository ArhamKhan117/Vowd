"use client";
// Base UI primitives shared by every Vowd screen: the console, the door scanner and the guest
// pages. Hairline cards, pill chips, toned notices and ink buttons, styled only with utilities
// over the theme tokens in globals.css, so they look the same with or without the console
// stylesheet. Keep this file small and generic; screens compose these rather than restyling raw
// elements.
import Link from "next/link";
import { useEffect, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode } from "react";

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary:
    "border-transparent bg-accent text-on-accent shadow-[inset_0_1px_0_rgb(255_255_255/0.08),0_6px_14px_-10px_rgb(0_0_0/0.6)] hover:enabled:bg-accent-hover [a&]:hover:bg-accent-hover",
  secondary: "border-line bg-surface text-ink shadow-[var(--ui-shadow-sm)] hover:enabled:border-line-strong [a&]:hover:border-line-strong",
  ghost: "border-transparent text-ink-2 hover:enabled:bg-sunken hover:enabled:text-ink [a&]:hover:bg-sunken [a&]:hover:text-ink",
  danger: "border-[var(--bad-line)] bg-surface text-kept shadow-[var(--ui-shadow-sm)] hover:enabled:bg-kept-bg [a&]:hover:bg-kept-bg",
};

// Heights are kept as minimums so buttons line up with inputs and stay easy to tap.
const BUTTON_SIZES = {
  sm: "min-h-8 rounded-[8px] px-2.5 py-1.5 text-[13px]",
  md: "min-h-[38px] rounded-[9px] px-[15px] py-[9px] text-[14px]",
  lg: "min-h-11 rounded-[9px] px-[19px] py-3 text-[15px]",
};
const BUTTON_BASE = "inline-flex items-center justify-center gap-2 whitespace-nowrap border font-[540] leading-[1.2] transition-colors select-none";

export function Button({
  variant = "primary",
  size = "md",
  loading = false,
  className,
  children,
  disabled,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: keyof typeof BUTTON_SIZES; loading?: boolean }) {
  return (
    <button className={cx(BUTTON_BASE, "disabled:cursor-default disabled:opacity-45", BUTTON_SIZES[size], BUTTON_VARIANTS[variant], className)} disabled={disabled || loading} {...rest}>
      {loading && <Spinner className="h-4 w-4" />}
      {children}
    </button>
  );
}

export function ButtonLink({
  href,
  variant = "primary",
  size = "md",
  className,
  children,
}: {
  href: string;
  variant?: ButtonVariant;
  size?: keyof typeof BUTTON_SIZES;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Link href={href} className={cx(BUTTON_BASE, BUTTON_SIZES[size], BUTTON_VARIANTS[variant], className)}>
      {children}
    </Link>
  );
}

export function Card({ className, children, as: As = "section" }: { className?: string; children: ReactNode; as?: "section" | "div" | "article" }) {
  return <As className={cx("min-w-0 rounded-[var(--ui-radius)] border border-line bg-surface p-4 shadow-[var(--ui-shadow-sm)] sm:px-[22px] sm:py-5", className)}>{children}</As>;
}

/** A mono label in square brackets, e.g. [ YOUR HOLD ]. The brackets are decoration only. */
export function Bracketed({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span className={cx("label-mono inline-flex items-center gap-1.5", className)}>
      <span aria-hidden="true" className="opacity-60">
        [
      </span>
      <span>{children}</span>
      <span aria-hidden="true" className="opacity-60">
        ]
      </span>
    </span>
  );
}

/**
 * A card with a mono header bar: bracketed title on the left, optional status or actions on the
 * right, body below a hairline. The title is a heading (h2 unless `level` says otherwise).
 */
export function Panel({
  title,
  aside,
  children,
  className,
  bodyClassName,
  id,
  level = 2,
  flush = false,
  as: As = "section",
}: {
  title: ReactNode;
  aside?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  id?: string;
  level?: 2 | 3;
  /** No body padding: for lists and tables that run edge to edge. */
  flush?: boolean;
  as?: "section" | "div" | "article" | "aside";
}) {
  const H = level === 2 ? "h2" : "h3";
  return (
    <As aria-labelledby={id} className={cx("min-w-0 overflow-hidden rounded-[var(--ui-radius)] border border-line bg-surface shadow-[var(--ui-shadow-sm)]", className)}>
      <div className="flex min-h-12 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-line px-4 py-2.5 sm:px-[18px]">
        <H id={id} className="font-mono text-[11px] font-medium uppercase tracking-[0.12em] text-ink-2">
          {title}
        </H>
        {aside && <div className="flex flex-wrap items-center gap-2">{aside}</div>}
      </div>
      <div className={cx(!flush && "p-4 sm:px-[18px] sm:py-4", bodyClassName)}>{children}</div>
    </As>
  );
}

/** Label and value rows with mono labels: the facts of a hold, a wallet or a ticket. */
export function DataList({ items, cols = 2, className }: { items: { label: ReactNode; value: ReactNode; wide?: boolean }[]; cols?: 1 | 2; className?: string }) {
  return (
    <dl className={cx("grid grid-cols-1 gap-x-6 gap-y-3", cols === 2 && "sm:grid-cols-2", className)}>
      {items.map((it, i) => (
        <div key={i} className={cx("min-w-0", it.wide && "sm:col-span-2")}>
          <dt className="font-mono text-[10.5px] uppercase tracking-[0.1em] text-ink-3">{it.label}</dt>
          <dd className="mt-1 text-[14px] text-ink [overflow-wrap:anywhere]">{it.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <svg className={cx("animate-spin", className ?? "h-5 w-5")} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export type ChipTone = "held" | "released" | "kept" | "returned" | "neutral" | "accent" | "sim";

export function Chip({ tone = "neutral", children, className }: { tone?: ChipTone; children: ReactNode; className?: string }) {
  const tones: Record<ChipTone, string> = {
    held: "border-[var(--warn-line)] bg-held-bg text-held",
    released: "border-[var(--ok-line)] bg-released-bg text-released",
    kept: "border-[var(--bad-line)] bg-kept-bg text-kept",
    returned: "border-[var(--info-line)] bg-returned-bg text-returned",
    neutral: "border-line bg-sunken text-ink-3",
    // Outlined, not filled: in the dark theme the accent and "held" share a hue, so the shape tells them apart.
    accent: "border-ink-3 bg-transparent text-ink",
    sim: "border-sim/30 bg-sim-bg text-sim",
  };
  return (
    <span className={cx("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-[9px] py-[5px] text-[12px] font-[540] leading-none", tones[tone], className)}>
      {children}
    </span>
  );
}

/** Labels a testnet stand-in where it appears, e.g. "Testnet: test CKB from Vowd's treasury". */
export function MockLabel({ children, prefix = "Testnet" }: { children: ReactNode; prefix?: string }) {
  return (
    <Link
      href="/how-it-runs"
      className="inline-flex items-center gap-1 rounded-[5px] border border-dashed border-line-strong bg-sunken px-1.5 py-0.5 font-mono text-[11px] leading-snug text-ink-2 underline-offset-2 hover:text-ink hover:underline"
    >
      {prefix}: {children}
    </Link>
  );
}

export function TestnetBanner({ sim = false, mainnet = false }: { sim?: boolean; mainnet?: boolean }) {
  return (
    <div className={cx("border-b font-mono text-[11.5px] tracking-[0.04em]", mainnet ? "border-accent/25 bg-accent-soft text-accent" : "border-banner-ink/15 bg-banner text-banner-ink")}>
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-center gap-x-2 gap-y-1 px-4 py-1.5 text-center">
        <span aria-hidden="true" className="inline-block h-1.5 w-1.5 rounded-full bg-current" />
        {mainnet ? (
          <>
            <span className="font-semibold">MAINNET DEMO.</span>
            <span>Real CKB, invite-only events, sponsored bonds.</span>
          </>
        ) : (
          <>
            <span className="font-semibold">TESTNET.</span>
            <span>Test CKB only.</span>
          </>
        )}
        <Link href="/how-it-runs" className="underline underline-offset-2 hover:no-underline">
          {mainnet ? "How Vowd runs on mainnet." : "How Vowd runs on testnet."}
        </Link>
        {sim && <Chip tone="sim">SIMULATED FIBER (no real nodes)</Chip>}
      </div>
    </div>
  );
}

export function Hash({ value, label, chars = 8, className }: { value: string; label?: string; chars?: number; className?: string }) {
  const [copied, setCopied] = useState(false);
  const short = value.length > chars * 2 + 5 ? `${value.slice(0, chars + 2)}...${value.slice(-chars)}` : value;
  return (
    <span className={cx("inline-flex max-w-full flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[12.5px] text-ink-2", className)}>
      {label && <span className="font-sans text-[13px] text-ink-3">{label}</span>}
      <span title={value} className="break-all">
        {short}
      </span>
      <button
        type="button"
        className={cx("shrink-0 rounded-md border border-line bg-surface px-1.5 py-px font-mono text-[10.5px] uppercase tracking-[0.06em] hover:border-line-strong hover:text-ink", copied ? "text-released" : "text-ink-3")}
        onClick={() => {
          void navigator.clipboard?.writeText(value).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          });
        }}
        aria-label={`Copy ${label ?? "value"}`}
      >
        {copied ? "Copied" : "Copy"}
      </button>
      {/* Always mounted, so screen readers announce the change when the copy lands. */}
      <span role="status" className="sr-only">
        {copied ? `${label ?? "Value"} copied` : ""}
      </span>
    </span>
  );
}

export function Field({
  label,
  hint,
  error,
  id,
  className,
  ...input
}: InputHTMLAttributes<HTMLInputElement> & { label: string; hint?: ReactNode; error?: string | null; id: string }) {
  return (
    <div className={cx("flex flex-col gap-1.5", className)}>
      <label htmlFor={id} className="text-[13.5px] font-[560] text-ink-2">
        {label}
      </label>
      <input
        id={id}
        className={cx(
          "min-h-10 w-full min-w-0 rounded-[9px] border bg-surface px-3 py-[9px] text-[14.5px] text-ink transition-[border-color,box-shadow] placeholder:text-ink-3 focus:border-ink focus:shadow-[0_0_0_3px_color-mix(in_srgb,var(--ink)_12%,transparent)] focus:outline-none",
          error ? "border-kept" : "border-line",
        )}
        aria-invalid={!!error}
        aria-describedby={hint || error ? `${id}-hint` : undefined}
        {...input}
      />
      {(error || hint) && (
        <p id={`${id}-hint`} className={cx("text-[12.5px]", error ? "font-[550] text-kept" : "text-ink-3")}>
          {error ?? hint}
        </p>
      )}
    </div>
  );
}

/** A labelled checkbox with an optional hint under the label. */
export function Checkbox({
  id,
  label,
  hint,
  checked,
  onChange,
  disabled,
  className,
}: {
  id: string;
  label: ReactNode;
  hint?: ReactNode;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div className={cx("flex items-start gap-3", className)}>
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        aria-describedby={hint ? `${id}-hint` : undefined}
        className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-line-strong accent-accent disabled:cursor-not-allowed"
      />
      <div className="min-w-0">
        <label htmlFor={id} className={cx("block text-[14px] leading-snug", disabled ? "cursor-not-allowed text-ink-3" : "cursor-pointer text-ink")}>
          {label}
        </label>
        {hint && (
          <p id={`${id}-hint`} className="mt-0.5 text-[12.5px] leading-snug text-ink-3">
            {hint}
          </p>
        )}
      </div>
    </div>
  );
}

export type StepState = "pending" | "active" | "done" | "error";

export function Steps({ steps }: { steps: { label: string; state: StepState; detail?: ReactNode }[] }) {
  return (
    <ol className="flex flex-col">
      {steps.map((s, i) => (
        <li key={i} className="relative flex gap-3 pb-4 last:pb-0">
          {i < steps.length - 1 && <span aria-hidden="true" className={cx("absolute bottom-0 left-3 top-7 w-px", s.state === "done" ? "bg-released/50" : "bg-line-strong")} />}
          <span
            className={cx(
              "relative mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-[7px] border font-mono text-[11.5px] font-semibold",
              s.state === "done" && "border-released bg-released text-on-fill",
              s.state === "active" && "border-accent bg-accent text-on-accent",
              s.state === "pending" && "border-line bg-sunken text-ink-3",
              s.state === "error" && "border-kept bg-kept text-on-fill",
            )}
            aria-hidden="true"
          >
            {s.state === "done" ? "✓" : s.state === "active" ? <Spinner className="h-3.5 w-3.5" /> : s.state === "error" ? "!" : String(i + 1).padStart(2, "0")}
          </span>
          <div className="min-w-0 pt-0.5">
            <p className={cx("text-[15px] leading-snug", s.state === "pending" ? "text-ink-3" : "text-ink", s.state === "active" && "font-medium")}>{s.label}</p>
            {s.detail && <div className="mt-1 text-[13px] text-ink-3 [overflow-wrap:anywhere]">{s.detail}</div>}
          </div>
        </li>
      ))}
    </ol>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="min-w-0 rounded-[10px] border border-line bg-surface px-4 py-3.5">
      <p className="tabular text-[22px] font-[580] leading-tight tracking-[-0.025em] text-ink">{value}</p>
      <p className="mt-1 font-mono text-[10.5px] uppercase tracking-[0.08em] text-ink-3">{label}</p>
      {hint && <p className="mt-0.5 text-[12px] text-ink-3">{hint}</p>}
    </div>
  );
}

const NOTICE_GLYPH = {
  info: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v6M12 7.5v.3",
  warn: "M12 4l9 16H3zM12 10v4M12 17.2v.3",
  error: "M12 4l9 16H3zM12 10v4M12 17.2v.3",
  success: "M5 12.5l4.2 4.2L19 7",
};

/** A toned box with an icon: info (neutral), warn, error or success. */
export function Notice({ tone = "info", title, children }: { tone?: "info" | "warn" | "error" | "success"; title?: ReactNode; children?: ReactNode }) {
  const tones = {
    info: "border-line bg-sunken text-ink-2",
    warn: "border-[var(--warn-line)] bg-held-bg text-ink",
    error: "border-[var(--bad-line)] bg-kept-bg text-ink",
    success: "border-[var(--ok-line)] bg-released-bg text-ink",
  };
  const glyph = { info: "text-ink-3", warn: "text-held", error: "text-kept", success: "text-released" };
  return (
    <div role={tone === "error" ? "alert" : "status"} className={cx("flex items-start gap-3 rounded-[10px] border px-[15px] py-[13px] text-[14px] leading-normal", tones[tone])}>
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cx("mt-px shrink-0", glyph[tone])}>
        <path d={NOTICE_GLYPH[tone]} />
      </svg>
      <div className="grid min-w-0 flex-1 gap-1">
        {title && <p className="font-semibold text-ink">{title}</p>}
        {children && <div>{children}</div>}
      </div>
    </div>
  );
}

/** Ticking elapsed or remaining time, e.g. a setup timer or a claim countdown. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return now;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${m}:${String(sec).padStart(2, "0")}`;
}
