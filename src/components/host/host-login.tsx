"use client";
// H1: sign in by email link (plus a labelled demo account for judges where the server allows it).
import Link from "next/link";
import { useState, type FormEvent } from "react";
import "@/components/shell/console.css";
import { cx } from "@/components/ui";
import { ApiClientError, hostApi } from "./api";
import { DemoHostButton } from "./demo-login";
import { Icon } from "./icon";

const ERRORS: Record<string, { title: string; body: string }> = {
  expired: { title: "That sign-in link has expired", body: "Links work once and only for a short time. Enter your email and we will send a fresh one." },
  used: { title: "That sign-in link was already used", body: "Each link works once. Enter your email for a new one." },
  invalid: { title: "That sign-in link is not valid", body: "Enter your email and we will send a new link." },
};

type Sent = { email: string; devMailbox: string | null; emailOff: boolean };

export function HostLogin({ error }: { error: string | null }) {
  const [email, setEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [sent, setSent] = useState<Sent | null>(null);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const value = email.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
      setFormError("Enter a valid email address.");
      return;
    }
    setBusy(true);
    setFormError(null);
    hostApi.login(value).then(
      (res) => {
        const dm = res?.devMailbox;
        setSent({ email: value, devMailbox: typeof dm === "string" && dm ? dm : dm ? "/dev/mailbox" : null, emailOff: res?.emailOff === true });
        setBusy(false);
      },
      (err: unknown) => {
        setFormError(err instanceof ApiClientError ? err.message : "Could not send the link. Please try again.");
        setBusy(false);
      },
    );
  };

  const known = error ? (ERRORS[error] ?? ERRORS.invalid) : null;

  return (
    <div className="vc">
      <div className="mx-auto grid w-full max-w-[460px] gap-4 sm:pt-4">
        {known && !sent && (
          <div className="notice warn" role="status">
            <Icon name="alert" />
            <div className="notice-body">
              <span className="notice-title">{known.title}</span>
              <span>{known.body}</span>
            </div>
          </div>
        )}

        <section className="dialog" aria-labelledby="host-login-title">
          <div className="grid gap-2">
            <span className="eyebrow">Host console</span>
            <h1 id="host-login-title" className="text-[24px] font-[580] tracking-[-0.025em]">
              Host sign in
            </h1>
            <p className="small muted">We email you a one-time link. No password, no wallet app to download.</p>
          </div>

          {sent?.emailOff ? (
            <div className="grid gap-3" role="status" aria-live="polite">
              <div className="notice neutral">
                <Icon name="info" />
                <div className="notice-body">
                  <h2 className="notice-title text-[15px]">Email is off on this server</h2>
                  <span>
                    This server does not send email, so no sign-in link is on its way to <b className="text-[var(--ink)]">{sent.email}</b>.
                  </span>
                </div>
              </div>
              <button type="button" className="btn btn-ghost btn-sm justify-self-start" onClick={() => setSent(null)}>
                Back
              </button>
            </div>
          ) : sent ? (
            <div className="grid gap-3" role="status" aria-live="polite">
              <div className="notice ok">
                <Icon name="send" />
                <div className="notice-body">
                  <h2 className="notice-title text-[15px]">Check your email</h2>
                  <span>
                    We sent a sign-in link to <b className="text-[var(--ink)]">{sent.email}</b>. It works once and expires soon.
                  </span>
                </div>
              </div>
              {sent.devMailbox && (
                <Link href={sent.devMailbox} className={CHOICE}>
                  <span className={CHOICE_ICON}>
                    <Icon name="log" />
                  </span>
                  <b className="text-[14px] font-[560]">Open the dev mailbox (email is not sent on this server)</b>
                  <Icon name="chevron" className="text-[var(--faint)]" />
                </Link>
              )}
              <button type="button" className="btn btn-ghost btn-sm justify-self-start" onClick={() => setSent(null)}>
                Use a different email
              </button>
            </div>
          ) : (
            <form onSubmit={submit} noValidate className="grid gap-3.5">
              <div className="field">
                <label htmlFor="host-email">Email</label>
                <input
                  id="host-email"
                  type="email"
                  autoComplete="email"
                  inputMode="email"
                  placeholder="you@example.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  required
                  className={cx("min-h-11 text-[16px] sm:text-[14.5px]", formError && "invalid")}
                  aria-invalid={!!formError}
                  aria-describedby={formError ? "host-email-error" : undefined}
                />
                {formError && (
                  <p id="host-email-error" className="error">
                    {formError}
                  </p>
                )}
              </div>
              <button type="submit" className="btn btn-primary btn-lg w-full" disabled={busy}>
                <Icon name={busy ? "spinner" : "send"} />
                Email me a sign-in link
              </button>
            </form>
          )}
          {(!sent || sent.emailOff) && <DemoHostButton divider />}
        </section>

        <p className="small muted px-1">Hosts sign in here. Guests do not need an account: they open the event link and hold a seat.</p>

        <ol className="grid gap-2.5 border-t border-[var(--line)] px-1 pt-4 text-[13.5px] text-[var(--ink-2)]">
          {[
            "Create an event, or start from a Luma link.",
            "Guests hold a refundable amount to save a seat.",
            "Check guests in at the door with any phone. Their hold is released at once.",
          ].map((t, i) => (
            <li key={t} className="flex gap-3">
              <span aria-hidden="true" className="mono mt-px text-[11px] text-[var(--muted)]">
                {String(i + 1).padStart(2, "0")}
              </span>
              <span>{t}</span>
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}

// A choice row: icon tile, label, chevron.
const CHOICE =
  "grid w-full grid-cols-[38px_minmax(0,1fr)_auto] items-center gap-3 rounded-[10px] border border-[var(--line)] bg-[var(--panel-2)] px-3.5 py-3 text-left text-[var(--ink)] no-underline hover:border-[var(--line-strong)] hover:bg-[var(--panel)]";
const CHOICE_ICON = "grid h-[38px] w-[38px] place-items-center rounded-[9px] border border-[var(--line)] bg-[var(--panel)]";
