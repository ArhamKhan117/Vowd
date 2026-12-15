"use client";
// Vowd's look: dark unless the visitor picks light or asks to follow the device. The pick is saved
// in localStorage under "vowd-theme"; THEME_SCRIPT applies it before the first paint.
import { useEffect, useRef, useSyncExternalStore, type KeyboardEvent } from "react";
import { cx } from "@/components/ui";

type Look = "light" | "dark" | "device";
const STORAGE_KEY = "vowd-theme";
const DARK_QUERY = "(prefers-color-scheme: dark)";

/** Inline in <head>: sets data-theme on <html> from the saved pick. */
export const THEME_SCRIPT = `(function(){try{var p=localStorage.getItem("${STORAGE_KEY}");var d=p==="light"?false:p==="device"||p==="system"?matchMedia("${DARK_QUERY}").matches:true;document.documentElement.dataset.theme=d?"dark":"light";}catch(e){}})();`;

const subscribers = new Set<() => void>();
function watch(cb: () => void): () => void {
  subscribers.add(cb);
  return () => subscribers.delete(cb);
}

function savedLook(): Look {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (v === "light") return "light";
    // "system" was the stored name before the switch was renamed.
    if (v === "device" || v === "system") return "device";
  } catch {
    // Storage blocked: use the default.
  }
  return "dark";
}

function paint(look: Look): void {
  const dark = look === "device" ? matchMedia(DARK_QUERY).matches : look === "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}

const LOOKS: { value: Look; label: string }[] = [
  { value: "dark", label: "Dark" },
  { value: "light", label: "Light" },
  { value: "device", label: "Device" },
];

export function ThemeSwitch({ className }: { className?: string }) {
  const look = useSyncExternalStore(watch, savedLook, () => null);
  const buttons = useRef<(HTMLButtonElement | null)[]>([]);

  // Following the device: repaint when its setting changes.
  useEffect(() => {
    if (look !== "device") return;
    const mq = matchMedia(DARK_QUERY);
    const onChange = () => paint("device");
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, [look]);

  const choose = (next: Look) => {
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Not saved; it still applies to this page.
    }
    paint(next);
    subscribers.forEach((cb) => cb());
  };

  // A radio group moves with the arrow keys and is one tab stop.
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const at = LOOKS.findIndex((l) => l.value === (look ?? "dark"));
    const next = (at + step + LOOKS.length) % LOOKS.length;
    choose(LOOKS[next]!.value);
    buttons.current[next]?.focus();
  };

  return (
    <div role="radiogroup" aria-label="Theme" onKeyDown={onKey} className={cx("grid grid-cols-3 rounded-lg border border-line bg-sunken p-0.5 text-[12px]", className)}>
      {LOOKS.map((l, i) => {
        const on = (look ?? "dark") === l.value;
        return (
          <button
            key={l.value}
            ref={(el) => {
              buttons.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={on}
            tabIndex={on ? 0 : -1}
            onClick={() => choose(l.value)}
            className={cx("rounded-md px-2 py-1 font-medium transition-colors", on ? "bg-surface text-ink shadow-[var(--shadow-card)]" : "text-ink-3 hover:text-ink")}
          >
            {l.label}
          </button>
        );
      })}
    </div>
  );
}
