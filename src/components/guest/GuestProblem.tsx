"use client";
// Error states a guest can hit (unsupported browser, passkey, other tab, no wallet, wrong network,
// setup timeout, busy), each with one clear next step.
import { useState, type FormEvent, type ReactNode } from "react";
import { Button, Chip, Field } from "@/components/ui";
import type { FlowErrorCode } from "@/lib/client/hold-flow";
import { SITE_NETWORK, assetWords, isMainnetSite } from "@/lib/client/network";
import { formatDayTimeZone, viewerTimeZone } from "@/lib/client/time";

export interface ProblemCopy {
  title: string;
  body: string;
}

/**
 * `opensAt` (when holds open, the value the server returns with outside_lock_window) replaces the
 * server's shorter message for that code.
 */
export function problemCopy(code: FlowErrorCode | "no_wallet_for_ticket" | "no_ticket_here", message?: string, opensAt?: number): ProblemCopy {
  switch (code) {
    case "unsupported_browser":
      return {
        title: "This browser can't run the wallet",
        body: "Vowd's wallet needs a passkey that supports the PRF extension, and runs best in desktop Chrome. Open this page in desktop Chrome, or use a password instead.",
      };
    case "passkey_cancelled":
      return { title: "The passkey prompt was closed", body: "Your seat is still reserved for a few minutes. Try again and confirm the prompt." };
    case "wrong_password":
      return { title: "That password does not unlock this wallet", body: "Check the password and try again. A different password makes a different, empty wallet." };
    case "passkey_lost":
      return {
        title: "This wallet can't be unlocked",
        body: `The prompt was cancelled, or the passkey for this wallet is gone. Try again, or start a new wallet${isMainnetSite ? "" : " (test CKB only)"}.`,
      };
    case "wallet_restored":
      return { title: "Your wallet is back", body: message ?? "Its old channel is closing on chain, and its money returns to this wallet in a few hours." };
    case "recovery_waiting":
      return { title: "Your wallet's money is on its way back", body: message ?? "Its old channel is closing on chain; the money returns to this wallet in a few hours." };
    case "no_backup":
      return { title: "No wallet to restore for that passkey", body: "Vowd has no backup for that passkey's wallet. Start a new wallet instead; your seat is still reserved for a few minutes." };
    case "other_tab":
      return { title: "Vowd is open in another tab", body: "Your wallet runs in one tab at a time. Close the other Vowd tab, then try again here." };
    case "wrong_network":
      return {
        title: `This wallet is not on ${SITE_NETWORK.label.toLowerCase()}`,
        body: `This Vowd site runs on the Fiber ${SITE_NETWORK.label.toLowerCase()}, so this hold was not taken. Nothing moved.`,
      };
    case "setup_timeout":
      return { title: "Setup took too long", body: "Nothing was held. Retry picks up where it stopped." };
    case "setup_busy":
      return { title: "Setup is busy, try again in a few minutes", body: `Vowd is sending ${assetWords} to many new wallets right now. Your seat stays reserved for a few minutes.` };
    case "funding_failed":
      return { title: `Vowd could not send ${assetWords}`, body: message ?? "Retry in a moment." };
    case "channel_failed":
      return { title: "Your channel did not open", body: message ? `The node said: ${message}` : "Retry to open it again." };
    case "route_not_ready":
      return { title: "Your channel is open but cannot pay yet", body: "Channels need a moment after opening. Retry in a minute." };
    case "payment_failed":
      return { title: "The hold did not go through", body: message ?? "Nothing was held. Try again for a fresh attempt." };
    case "outside_lock_window":
      return {
        title: "It is too early to hold this seat",
        body:
          opensAt !== undefined
            ? `Holds open ${formatDayTimeZone(opensAt, viewerTimeZone())}, 72 hours before the start. Your seat stays reserved; come back to your ticket then to hold it.`
            : "Holds open 72 hours before the start. Your seat stays reserved; come back to your ticket then to hold it.",
      };
    case "refused":
      return { title: "Vowd could not set up your wallet", body: message ?? "Please try again." };
    case "lock_refused":
      return { title: "Vowd could not take the hold", body: message ?? "Please try again." };
    case "no_ticket_key":
    case "no_wallet_for_ticket":
      return {
        title: "This browser has no wallet for this ticket",
        body: "The hold was made from another browser, or this site's data was cleared. Your hold still resolves on its own: released at check-in, kept only if you miss the event, otherwise returned automatically.",
      };
    case "no_ticket_here":
      return { title: "This browser has no ticket for this link", body: "Open the ticket link from your confirmation email, in the browser you reserved with." };
    case "network":
      return { title: "You are offline", body: "Check your connection, then retry. A retry never holds twice." };
    case "node_failed":
      return { title: "The wallet could not start", body: message ?? "Retry, or reload the page." };
    default:
      return { title: "Something went wrong", body: message ?? "Please try again." };
  }
}

export function ProblemCard({
  code,
  message,
  onRetry,
  onFreshWallet,
  onPassword,
  extra,
  opensAt,
  pageHeading = false,
}: {
  code: FlowErrorCode | "no_wallet_for_ticket" | "no_ticket_here";
  message?: string;
  onRetry?: () => void;
  onFreshWallet?: () => void;
  onPassword?: (password: string) => void;
  extra?: ReactNode;
  /** When holds open (outside_lock_window). */
  opensAt?: number;
  /** The card is the whole page: its title is the page's h1. */
  pageHeading?: boolean;
}) {
  const copy = problemCopy(code, message, opensAt);
  const [showPw, setShowPw] = useState(false);
  // Retrying cannot open the lock window early.
  const retry = code === "outside_lock_window" ? undefined : onRetry;
  const Title = pageHeading ? "h1" : "p";
  return (
    <div role="alert" className="rounded-lg border border-kept/30 border-l-2 border-l-kept bg-kept-bg px-4 py-4 text-[14px] text-ink-2">
      <Title className={pageHeading ? "text-[17px] font-semibold leading-snug text-kept" : "font-semibold text-kept"}>{copy.title}</Title>
      <p className="mt-1 leading-relaxed">{copy.body}</p>
      {extra}
      {((retry && code !== "wrong_network") || (onFreshWallet && (code === "passkey_lost" || code === "no_backup")) || (onPassword && code === "unsupported_browser")) && (
        <div className="mt-3 flex flex-wrap gap-2">
          {retry && code !== "unsupported_browser" && (
            <Button size="sm" onClick={retry}>
              {code === "payment_failed" || code === "lock_refused" ? "Try again" : "Retry"}
            </Button>
          )}
          {onFreshWallet && (code === "passkey_lost" || code === "no_backup") && (
            <Button size="sm" variant="secondary" onClick={onFreshWallet}>
              Start a new wallet
            </Button>
          )}
          {onPassword && code === "unsupported_browser" && !showPw && (
            <Button size="sm" variant="secondary" onClick={() => setShowPw(true)}>
              Use a password instead
            </Button>
          )}
        </div>
      )}
      {onPassword && showPw && <PasswordForm mode="create" onSubmit={onPassword} />}
    </div>
  );
}

/** Password wallet (fallback when passkeys with PRF are not available): create or unlock. */
export function PasswordForm({ mode, onSubmit, busy = false }: { mode: "create" | "unlock"; onSubmit: (password: string) => void; busy?: boolean }) {
  const [pw, setPw] = useState("");
  const min = mode === "create" ? 10 : 1;
  const tooShort = mode === "create" && pw.length > 0 && pw.length < min;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (pw.length >= min) onSubmit(pw);
  };
  return (
    <form onSubmit={submit} className="mt-3 flex flex-col gap-2 rounded-lg border border-line-strong bg-surface p-3">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-[13px] font-medium text-ink">Password wallet</p>
        <Chip tone="neutral">For browsers without passkeys</Chip>
      </div>
      <p className="text-[13px] text-ink-3">
        {mode === "create"
          ? "The wallet key is derived from this password in this browser. Use it again to unlock this wallet; Vowd never sees it."
          : "Enter the password you chose for the wallet in this browser."}
      </p>
      <Field
        id={`wallet-password-${mode}`}
        label="Wallet password"
        type="password"
        autoComplete={mode === "create" ? "new-password" : "current-password"}
        value={pw}
        onChange={(e) => setPw(e.target.value)}
        error={tooShort ? "Use at least 10 characters" : null}
      />
      <div>
        <Button size="sm" type="submit" disabled={pw.length < min} loading={busy}>
          {mode === "create" ? "Create wallet with password" : "Unlock wallet"}
        </Button>
      </div>
    </form>
  );
}
