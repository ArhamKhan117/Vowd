"use client";
// Form controls that match the ui Field primitive: textarea, select and a radio-card group. Same
// hairline inputs, label above, hint or error below, so a form mixes them freely.
import type { ReactNode, SelectHTMLAttributes, TextareaHTMLAttributes } from "react";
import { cx } from "@/components/ui";

const control =
  "w-full rounded-[9px] border bg-surface px-3 font-sans text-[14.5px] text-ink transition-[border-color,box-shadow] placeholder:text-ink-3 focus:border-ink focus:shadow-[0_0_0_3px_color-mix(in_srgb,var(--color-ink)_12%,transparent)] focus:outline-none disabled:cursor-not-allowed disabled:bg-sunken disabled:text-ink-3";

function Help({ id, error, hint }: { id: string; error?: string | null; hint?: ReactNode }) {
  if (!error && !hint) return null;
  return (
    <p id={`${id}-hint`} className={cx("text-[12.5px]", error ? "font-[550] text-kept" : "text-ink-3")}>
      {error ?? hint}
    </p>
  );
}

export function TextAreaField({ id, label, hint, error, className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement> & { id: string; label: string; hint?: ReactNode; error?: string | null }) {
  return (
    <div className={cx("flex flex-col gap-1.5", className)}>
      <label htmlFor={id} className="text-[13.5px] font-[560] text-ink-2">
        {label}
      </label>
      <textarea
        id={id}
        className={cx(control, "min-h-[96px] resize-y py-[9px] leading-relaxed", error ? "border-kept" : "border-line")}
        aria-invalid={!!error}
        aria-describedby={hint || error ? `${id}-hint` : undefined}
        {...rest}
      />
      <Help id={id} error={error} hint={hint} />
    </div>
  );
}

export function SelectField({
  id,
  label,
  hint,
  error,
  className,
  children,
  ...rest
}: SelectHTMLAttributes<HTMLSelectElement> & { id: string; label: string; hint?: ReactNode; error?: string | null }) {
  return (
    <div className={cx("flex flex-col gap-1.5", className)}>
      <label htmlFor={id} className="text-[13.5px] font-[560] text-ink-2">
        {label}
      </label>
      <select
        id={id}
        className={cx(control, "min-h-10 min-w-0 py-[9px]", error ? "border-kept" : "border-line")}
        aria-invalid={!!error}
        aria-describedby={hint || error ? `${id}-hint` : undefined}
        {...rest}
      >
        {children}
      </select>
      <Help id={id} error={error} hint={hint} />
    </div>
  );
}

export interface RadioOption<V extends string> {
  value: V;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
  badge?: ReactNode;
}

/** A fieldset of radio cards; arrow keys move between options as with native radios. */
export function RadioCards<V extends string>({
  name,
  legend,
  value,
  options,
  onChange,
  error,
  columns = 2,
  disabled = false,
  hint,
}: {
  name: string;
  legend: string;
  value: V;
  options: RadioOption<V>[];
  onChange: (v: V) => void;
  error?: string | null;
  columns?: 1 | 2 | 3;
  disabled?: boolean;
  hint?: ReactNode;
}) {
  const grid = columns === 3 ? "sm:grid-cols-3" : columns === 2 ? "sm:grid-cols-2" : "";
  return (
    <fieldset className="flex flex-col gap-1.5" disabled={disabled} aria-describedby={hint || error ? `${name}-hint` : undefined}>
      <legend className="mb-1.5 p-0 text-[13.5px] font-[560] text-ink-2">{legend}</legend>
      <div className={cx("grid gap-2", grid)}>
        {options.map((o) => {
          const checked = o.value === value;
          const off = disabled || o.disabled;
          return (
            <label
              key={o.value}
              className={cx(
                "relative flex cursor-pointer gap-3 rounded-[10px] border px-3.5 py-3 transition-[border-color,box-shadow,background-color] has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ink",
                checked ? "border-ink bg-surface shadow-[0_0_0_1px_var(--color-ink)]" : "border-line bg-surface hover:border-line-strong",
                off && "cursor-not-allowed opacity-60 hover:border-line",
              )}
            >
              <input type="radio" name={name} value={o.value} checked={checked} disabled={off} onChange={() => onChange(o.value)} className="mt-[3px] h-4 w-4 shrink-0 accent-[var(--color-ink)] focus-visible:outline-none" />
              <span className="min-w-0">
                <span className="flex flex-wrap items-center gap-2 text-[14.5px] font-[560] text-ink">
                  {o.label}
                  {o.badge}
                </span>
                {o.description && <span className="mt-0.5 block text-[12.5px] leading-snug text-ink-3">{o.description}</span>}
              </span>
            </label>
          );
        })}
      </div>
      <Help id={name} error={error} hint={hint} />
    </fieldset>
  );
}
