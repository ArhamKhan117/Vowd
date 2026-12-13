"use client";
// A modal on the native <dialog> element: the browser traps and restores focus, Escape closes it
// and screen readers announce it as a dialog. Styled like the console's dialog card (rounded panel,
// deep shadow, dimmed and blurred backdrop) with utilities, since the console's own dialog class
// would override the hidden state of a closed <dialog>.
import { useEffect, useId, useRef, type ReactNode } from "react";
import { Button } from "@/components/ui";

export function Dialog({ open, onClose, title, children, footer }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      onClose={onClose}
      className="m-auto w-[calc(100%-2rem)] max-w-[480px] rounded-[14px] border border-line bg-surface p-0 text-ink shadow-[var(--ui-shadow-lg)] backdrop:bg-[rgba(8,9,10,0.45)] backdrop:backdrop-blur-[3px] motion-safe:animate-[vc-rise-in_0.2s_cubic-bezier(0.2,0.7,0.2,1)]"
    >
      {open && (
        <div className="grid gap-4 p-[18px] sm:p-[22px]">
          <h2 id={titleId} className="text-[19px] font-[580] leading-snug tracking-[-0.02em] text-ink">
            {title}
          </h2>
          <div className="text-[14.5px] leading-relaxed text-ink-2">{children}</div>
          <div className="mt-1 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">{footer}</div>
        </div>
      )}
    </dialog>
  );
}

/** Yes/no confirmation for an action that changes holds. */
export function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  children,
  confirmLabel,
  danger = false,
  busy = false,
  error,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: ReactNode;
  children: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  busy?: boolean;
  error?: string | null;
}) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={title}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Keep as is
          </Button>
          <Button variant={danger ? "danger" : "primary"} onClick={onConfirm} loading={busy}>
            {confirmLabel}
          </Button>
        </>
      }
    >
      {children}
      {error && (
        <p role="alert" className="mt-3 text-[14px] text-kept">
          {error}
        </p>
      )}
    </Dialog>
  );
}
