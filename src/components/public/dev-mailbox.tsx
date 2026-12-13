"use client";
// The dev mailbox: emails Vowd would have sent, shown here while no email provider is configured.
// Bodies are shown as text with links made clickable; HTML bodies are never rendered. On a public
// server the mailbox is display-only: the server leaves out sign-in emails and strips ticket
// secrets, so those emails are shown as plain text with no links.
import { Fragment, useState } from "react";
import { Bracketed, Button, Chip } from "@/components/ui";
import { publicApi, type DevEmailDto } from "@/components/host/api";
import { EmptyBlock, ErrorBlock, LoadingBlock } from "@/components/host/blocks";
import { humanize } from "@/components/host/status";
import { formatRelative } from "@/components/host/time";
import { useResource } from "@/components/host/use-resource";

/** Splits text into plain runs and http(s) links. Exported for tests. */
export function linkify(text: string): { text: string; href?: string }[] {
  const out: { text: string; href?: string }[] = [];
  const re = /https?:\/\/[^\s<>"')\]]+/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    const start = m.index ?? 0;
    let url = m[0];
    // Trailing punctuation belongs to the sentence, not the link.
    const trail = /[.,;:!?]+$/.exec(url)?.[0] ?? "";
    if (trail) url = url.slice(0, -trail.length);
    if (start > last) out.push({ text: text.slice(last, start) });
    out.push({ text: url, href: url });
    last = start + url.length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out;
}

const KIND_LABELS: Record<string, string> = {
  magic_link: "Sign-in link",
  rsvp_confirmation: "RSVP",
  rsvp_reserved: "RSVP",
  rsvp_waitlisted: "Waitlist",
  lock_confirmation: "Seat held",
  release_confirmation: "Released",
  offer: "Seat offer",
  reminder_72h: "Reminder, 3 days",
  reminder_24h: "Reminder, 1 day",
  reminder_2h: "Reminder, 2 hours",
  event_cancelled: "Event cancelled",
  event_moved: "Event moved",
  no_checkins: "No check-ins",
};

export function kindLabel(kind: string): string {
  return KIND_LABELS[kind] ?? humanize(kind).replace(/^Rsvp\b/, "RSVP");
}

export function DevMailbox() {
  const mail = useResource("dev-mailbox", (signal) => publicApi.devMailbox(signal));
  const [now, setNow] = useState(() => Date.now());
  const refresh = () => {
    setNow(Date.now());
    mail.refresh();
  };
  const emails = mail.data ? [...mail.data].sort((a, b) => b.createdAt - a.createdAt) : null;
  const displayOnly = !!emails?.some((e) => e.redacted);

  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <Bracketed className="text-banner-ink">Dev mailbox</Bracketed>
            <span className="font-mono text-[12px] text-ink-3">Email is not sent on this server</span>
          </div>
          <h1 className="text-[28px] font-semibold tracking-tight text-ink sm:text-[34px]">Dev mailbox</h1>
          <p className="mt-2 text-[15px] leading-relaxed text-ink-2">
            {displayOnly
              ? "Every email Vowd would send appears here instead of a real inbox. On this server it is for display only: sign-in emails are left out and ticket links have their secret removed."
              : "Every email Vowd would send appears here instead of a real inbox: sign-in links, tickets, reminders. Open a link to continue as that person."}
          </p>
        </div>
        <Button variant="secondary" onClick={refresh} loading={mail.status === "loading" && !!mail.data} className="self-start sm:self-auto">
          Refresh
        </Button>
      </div>

      {mail.status === "error" && !mail.data ? (
        <ErrorBlock
          title={mail.error.status === 404 ? "The dev mailbox is turned off on this server" : "Could not load the dev mailbox"}
          error={mail.error}
          onRetry={mail.error.status === 404 ? undefined : refresh}
        />
      ) : !emails ? (
        <LoadingBlock label="Loading emails" />
      ) : emails.length === 0 ? (
        <EmptyBlock title="No emails yet">Sign in as a host or reserve a seat, and the email shows up here.</EmptyBlock>
      ) : (
        <ul className="flex flex-col gap-3">
          {emails.map((e, i) => (
            <Email key={e.id} email={e} now={now} defaultOpen={i === 0} />
          ))}
        </ul>
      )}
    </div>
  );
}

function Email({ email, now, defaultOpen }: { email: DevEmailDto; now: number; defaultOpen: boolean }) {
  return (
    <li className="overflow-hidden rounded-[var(--radius-card)] border border-line bg-surface shadow-[var(--shadow-card)]">
      <details open={defaultOpen} className="group">
        <summary className="flex cursor-pointer list-none flex-col gap-1 px-4 py-3 outline-offset-[-2px] hover:bg-sunken/50 sm:flex-row sm:items-center sm:justify-between sm:gap-4 [&::-webkit-details-marker]:hidden">
          <div className="flex min-w-0 items-start gap-2.5">
            <span aria-hidden="true" className="mt-[3px] inline-block font-mono text-[12px] text-ink-3 transition-transform group-open:rotate-90">
              &gt;
            </span>
            <div className="min-w-0">
              <p className="truncate text-[15px] font-semibold text-ink">{email.subject}</p>
              <p className="truncate font-mono text-[12.5px] text-ink-3">To {email.to}</p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {email.kind && <Chip tone="neutral">{kindLabel(email.kind)}</Chip>}
            <span className="tabular whitespace-nowrap font-mono text-[12px] text-ink-3" title={new Date(email.createdAt).toISOString()}>
              {formatRelative(email.createdAt, now)}
            </span>
          </div>
        </summary>
        <div className="border-t border-line bg-sunken/40 px-4 py-3">
          <p className="whitespace-pre-wrap break-words text-[14px] leading-relaxed text-ink-2">
            {(email.redacted ? [{ text: email.text }] : linkify(email.text)).map((part: { text: string; href?: string }, i) =>
              part.href ? (
                <a key={i} href={part.href} className="break-all font-medium text-accent underline underline-offset-2">
                  {part.text}
                </a>
              ) : (
                <Fragment key={i}>{part.text}</Fragment>
              ),
            )}
          </p>
        </div>
      </details>
    </li>
  );
}
