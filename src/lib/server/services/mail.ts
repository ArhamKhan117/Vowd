// Transactional email. Every email is written to the `emails` outbox table first (inside the
// caller's transaction where there is one) and delivered later, so a crash never loses one and a
// rolled-back change never sends one. MAIL_PROVIDER=dev keeps them in the outbox, marked sent
// (provider_id dev-mailbox on a local URL, dev-not-sent on a public one), and the dev mailbox page
// shows them (labelled mocked); MAIL_PROVIDER=resend sends via Resend.
//
// The schema has no attempt counters on `emails`, so delivery bookkeeping lives in provider_id
// while an email is pending: NULL (fresh), `sending:<since>:<attempts>` (claimed by a process) or
// `retry:<attempts>:<notBefore>`. Claims are guarded UPDATEs, so the web process and the worker
// never send the same email twice.
import type { EventKind } from "@/lib/shared/domain";
import { formatCkb } from "@/lib/shared/units";
import { bondFootnote, deploymentMode } from "@/lib/shared/network";
import type { Config } from "../config";
import type { Ctx } from "../context";
import { randomId } from "../crypto";

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
  html?: string;
  kind: string;
}

export type MailKind =
  | "magic_link"
  | "rsvp_confirmation"
  | "lock_confirmation"
  | "release_confirmation"
  | "offer"
  | "reminder_72h"
  | "reminder_24h"
  | "reminder_2h"
  | "event_cancelled"
  | "event_moved"
  | "no_checkins";

/** Queues an email inside the caller's transaction. Returns the email id. */
export function queueEmail(ctx: Pick<Ctx, "db" | "clock">, mail: OutgoingEmail): string {
  const id = randomId();
  ctx.db
    .prepare(
      "INSERT INTO emails (id, to_email, subject, text_body, html_body, kind, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)",
    )
    .run(id, mail.to, mail.subject, mail.text, mail.html ?? "", mail.kind, ctx.clock.now());
  return id;
}

// ---------- templates ----------

export interface Rendered {
  subject: string;
  text: string;
  html: string;
}

/** The event fields a template needs (an EventRow satisfies it). */
export interface MailEvent {
  title: string;
  slug: string;
  starts_at: number;
  ends_at: number;
  timezone: string;
  kind: EventKind;
  place: string;
  release_cutoff_at?: number;
  grace_minutes?: number;
}

/** "Wed 16 Dec, 13:00 UTC" in the event's own time zone. */
export function formatEventTime(ms: number, timezone: string): string {
  try {
    return new Intl.DateTimeFormat("en-GB", {
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone: timezone,
      timeZoneName: "short",
    }).format(new Date(ms));
  } catch {
    return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  }
}

export function publicBase(config: Pick<Config, "VOWD_PUBLIC_URL">): string {
  return config.VOWD_PUBLIC_URL.replace(/\/+$/, "");
}

export function eventPageUrl(config: Pick<Config, "VOWD_PUBLIC_URL">, slug: string): string {
  return `${publicBase(config)}/e/${encodeURIComponent(slug)}`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
}

interface Block {
  /** Plain paragraphs; each becomes one line in the text part. */
  lines: string[];
  button?: { label: string; url: string };
  footnote?: string;
}

// Plain inline-styled HTML with no external images or fonts: the app is cross-origin isolated
// and many clients block remote content anyway.
function render(subject: string, b: Block): Rendered {
  const text = [
    ...b.lines,
    ...(b.button ? ["", `${b.button.label}: ${b.button.url}`] : []),
    ...(b.footnote ? ["", b.footnote] : []),
    "",
    `Vowd - held, not charged. ${bondFootnote(deploymentMode())}`,
  ].join("\n");
  const paras = b.lines
    .filter((l) => l.trim() !== "")
    .map((l) => `<p style="margin:0 0 12px;font-size:15px;line-height:1.5;color:#1c1917">${escapeHtml(l)}</p>`)
    .join("");
  const button = b.button
    ? `<p style="margin:20px 0"><a href="${escapeHtml(b.button.url)}" style="display:inline-block;background:#1c1917;color:#ffffff;text-decoration:none;padding:12px 18px;border-radius:8px;font-size:15px;font-weight:600">${escapeHtml(b.button.label)}</a></p><p style="margin:0 0 12px;font-size:12px;color:#78716c;word-break:break-all">${escapeHtml(b.button.url)}</p>`
    : "";
  const foot = b.footnote ? `<p style="margin:16px 0 0;font-size:13px;color:#57534e">${escapeHtml(b.footnote)}</p>` : "";
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#fafaf9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif"><div style="max-width:520px;margin:0 auto;background:#ffffff;border:1px solid #e7e5e4;border-radius:12px;padding:24px"><p style="margin:0 0 16px;font-size:13px;font-weight:700;letter-spacing:.04em;color:#57534e">VOWD</p>${paras}${button}${foot}<p style="margin:24px 0 0;font-size:12px;color:#a8a29e">Vowd - held, not charged. ${escapeHtml(bondFootnote(deploymentMode()))}</p></div></body></html>`;
  return { subject, text, html };
}

function whereLine(e: MailEvent): string {
  if (e.kind === "online") return "Online. The call link is on your ticket once your seat is held.";
  return e.place ? `Where: ${e.place}` : "";
}

function seatWord(n: number): string {
  return `${n} ${n === 1 ? "seat" : "seats"}`;
}

function whenLine(e: MailEvent): string {
  return `When: ${formatEventTime(e.starts_at, e.timezone)}`;
}

export const mailTemplates = {
  magicLink(a: { url: string; ttlMinutes: number }): Rendered {
    return render("Your Vowd sign-in link", {
      lines: [
        "Use this link to sign in to Vowd as a host.",
        `It works once and expires in ${a.ttlMinutes} minutes.`,
      ],
      button: { label: "Sign in to Vowd", url: a.url },
      footnote: "If you did not ask for this, you can ignore this email. Nobody can sign in without the link.",
    });
  },

  rsvpConfirmation(a: { event: MailEvent; guestName: string; ticketUrl: string; waitlistPosition?: number | null }): Rendered {
    const waitlisted = a.waitlistPosition !== null && a.waitlistPosition !== undefined;
    return render(waitlisted ? `You are on the waitlist: ${a.event.title}` : `Your seat: ${a.event.title}`, {
      lines: [
        `Hi ${a.guestName},`,
        waitlisted
          ? `You are number ${a.waitlistPosition} on the waitlist for ${a.event.title}. If a seat frees up we will email you a claim link.`
          : `You have a seat at ${a.event.title}.`,
        whenLine(a.event),
        whereLine(a.event),
        "Show up and your hold is released. If you do not show up, the host keeps it.",
      ],
      button: { label: waitlisted ? "See your place in line" : "Open your ticket", url: a.ticketUrl },
    });
  },

  lockConfirmation(a: { event: MailEvent; amountShannons: string; paymentHash: string; ticketUrl: string }): Rendered {
    return render(`Seat held: ${a.event.title}`, {
      lines: [
        `Your seat at ${a.event.title} is held with ${formatCkb(a.amountShannons)}.`,
        "Held, not charged: nothing has moved to the host.",
        whenLine(a.event),
        whereLine(a.event),
        `Payment hash: ${a.paymentHash}`,
        a.event.release_cutoff_at
          ? `Can't come? Release your seat for free before ${formatEventTime(a.event.release_cutoff_at, a.event.timezone)}.`
          : "",
        "Worst case, your hold comes back on its own.",
      ],
      button: { label: "Open your ticket", url: a.ticketUrl },
      footnote: "Keep this browser's site data until your hold is released: your wallet lives in this browser.",
    });
  },

  releaseConfirmation(a: { event: MailEvent; late?: boolean; waived?: boolean; ticketUrl?: string }): Rendered {
    let lines: string[];
    if (a.waived) {
      lines = [`The host waived your late release for ${a.event.title}.`, "Your hold was released. Nothing moved."];
    } else if (a.late) {
      lines = [
        `You released your seat at ${a.event.title} after the free release time.`,
        "Your seat goes to the next person in line.",
        "Released late: your hold will be kept unless the host waives it.",
      ];
    } else {
      lines = [`You released your seat at ${a.event.title}.`, "Your hold was released. Nothing moved. Fee 0."];
    }
    return render(a.late && !a.waived ? `Released late: ${a.event.title}` : `Seat released: ${a.event.title}`, {
      lines,
      ...(a.ticketUrl ? { button: { label: "Open your ticket", url: a.ticketUrl } } : {}),
    });
  },

  offer(a: { event: MailEvent; claimUrl: string; expiresAt: number }): Rendered {
    return render(`A seat opened up: ${a.event.title}`, {
      lines: [
        `A seat at ${a.event.title} is yours if you claim it before ${formatEventTime(a.expiresAt, a.event.timezone)}.`,
        "You have 2 hours. After that it goes to the next person in line.",
        whenLine(a.event),
        whereLine(a.event),
      ],
      button: { label: "Claim your seat", url: a.claimUrl },
    });
  },

  reminder(a: { event: MailEvent; which: "72h" | "24h" | "2h"; ticketUrl: string; releaseUrl: string; held: boolean; waived?: boolean }): Rendered {
    const when = { "72h": "in 3 days", "24h": "tomorrow", "2h": "in 2 hours" }[a.which];
    const cutoff = a.event.release_cutoff_at;
    const lines = [
      `${a.event.title} starts ${when}.`,
      whenLine(a.event),
      whereLine(a.event),
      a.waived ? "Your seat is confirmed, with no bond thanks to your attendance record." : a.held ? "Your seat is held. Show up and your hold is released." : "Tap to hold your seat.",
      cutoff ? `Can't come? Release your seat for free before ${formatEventTime(cutoff, a.event.timezone)}.` : "Can't come? Release your seat.",
    ];
    const confirmed = a.held || !!a.waived;
    return render(`${confirmed ? "Reminder" : "Hold your seat"}: ${a.event.title}`, {
      lines,
      button: confirmed ? { label: "Open your ticket", url: a.ticketUrl } : { label: "Hold your seat", url: a.ticketUrl },
      footnote: `Release your seat: ${a.releaseUrl}`,
    });
  },

  eventCancelled(a: { event: MailEvent; hadHold: boolean }): Rendered {
    return render(`Event cancelled: ${a.event.title}`, {
      lines: [
        `The host cancelled ${a.event.title}.`,
        a.hadHold ? "Event cancelled. Your hold was released. Nothing moved." : "Event cancelled. Nothing was held, so nothing moved.",
      ],
    });
  },

  eventMoved(a: { event: MailEvent; kept: boolean; hadHold: boolean; eventUrl: string; canRelease?: boolean }): Rendered {
    const time = formatEventTime(a.event.starts_at, a.event.timezone);
    let lines: string[];
    if (!a.hadHold) lines = [`${a.event.title} moved to ${time}.`, "Your place is kept."];
    else if (a.kept) lines = [`Event moved to ${time}. Your seat is kept.`, "Your hold stays as it is. Nothing moved."];
    else
      lines = [
        `Event moved to ${time}.`,
        "Your old hold was released because it would not cover the new time. Nothing moved.",
        "Tap to re-hold your seat.",
      ];
    const cutoff = a.event.release_cutoff_at;
    // Only while a free release is still possible: not for the waitlist, not once the cutoff passed.
    if (cutoff && a.canRelease) lines.push(`Can't make the new time? Release your seat for free before ${formatEventTime(cutoff, a.event.timezone)}.`);
    return render(`Event moved: ${a.event.title}`, {
      lines,
      button: a.hadHold && !a.kept ? { label: "Re-hold your seat", url: a.eventUrl } : { label: "Open the event", url: a.eventUrl },
    });
  },

  quorumNotMet(a: { event: MailEvent; min: number; hadHold: boolean }): Rendered {
    return render(`Event cancelled: ${a.event.title}`, {
      lines: [
        `${a.event.title} did not reach ${seatWord(a.min)} in time, so it is cancelled.`,
        a.hadHold ? "Your hold was released. Nothing moved." : "Nothing was held, so nothing moved.",
      ],
    });
  },
  quorumNotMetHost(a: { event: MailEvent; min: number; dashboardUrl: string }): Rendered {
    return render(`Cancelled for too few seats: ${a.event.title}`, {
      lines: [
        `${a.event.title} did not reach your minimum of ${seatWord(a.min)} by the decision time, so Vowd cancelled it.`,
        "Every hold was released. Nothing moved, and guests were emailed.",
      ],
      button: { label: "Open your dashboard", url: a.dashboardUrl },
    });
  },
  noCheckins(a: { event: MailEvent; dashboardUrl: string }): Rendered {
    return render(`No check-ins recorded: ${a.event.title}`, {
      lines: [
        `${a.event.title} has ended and no check-ins were recorded.`,
        "No check-ins were recorded, so nothing will be kept.",
        "If the event did take place, confirm it on your dashboard and no-show holds will be settled. Otherwise every hold returns to its guest.",
      ],
      button: { label: "Open your dashboard", url: a.dashboardUrl },
    });
  },
};

// ---------- dev mailbox ----------

export function isLocalUrl(raw: string): boolean {
  try {
    const h = new URL(raw).hostname;
    return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h.endsWith(".localhost") || h.endsWith(".test");
  } catch {
    return false;
  }
}

type MailboxConfig = Pick<Config, "MAIL_PROVIDER" | "VOWD_PUBLIC_URL" | "VOWD_DEV_MAILBOX">;

/** VOWD_DEV_MAILBOX=1 opens the mailbox to anyone who can reach the server, so it is display-only. */
function displayOnly(config: Pick<Config, "VOWD_DEV_MAILBOX">): boolean {
  return config.VOWD_DEV_MAILBOX === "1";
}

/** The dev mailbox shows every email (mocked delivery), so it is only exposed when it is meant to be. */
export function devMailboxEnabled(config: MailboxConfig): boolean {
  return config.MAIL_PROVIDER === "dev" && (isLocalUrl(config.VOWD_PUBLIC_URL) || displayOnly(config));
}

/**
 * Sign-in links are listed only on a developer's own machine. Anywhere else the mailbox is public,
 * and a listed link would let any visitor sign in as whoever asked for it.
 */
export function devMailboxShowsSignInLinks(config: MailboxConfig): boolean {
  return devMailboxEnabled(config) && isLocalUrl(config.VOWD_PUBLIC_URL) && !displayOnly(config);
}

export interface MailboxEntryDto {
  id: string;
  to: string;
  subject: string;
  text: string;
  kind: string;
  state: "pending" | "sent" | "failed";
  createdAt: number;
  /** True when ticket secrets and sign-in tokens were removed from the text (display-only mailbox). */
  redacted: boolean;
}

/** Removes the parts of an email that act as credentials: the ticket secret and sign-in tokens. */
export function redactSecrets(text: string): string {
  return text.replace(/#s=[^\s"'<>]+/g, "#s=[redacted]").replace(/([?&]token=)[^\s&#"'<>]+/g, "$1[redacted]");
}

/** "ada@example.org" becomes "a***@example.org", so a public mailbox does not list addresses. */
export function maskAddress(email: string): string {
  const at = email.lastIndexOf("@");
  if (at <= 0) return "***";
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

export function listMailbox(ctx: Pick<Ctx, "db" | "config">, limit = 50): MailboxEntryDto[] {
  const signInLinks = devMailboxShowsSignInLinks(ctx.config);
  const redact = displayOnly(ctx.config);
  const rows = ctx.db
    .prepare(
      `SELECT id, to_email, subject, text_body, kind, state, created_at FROM emails
       ${signInLinks ? "" : "WHERE kind != 'magic_link'"} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    )
    .all(limit) as { id: string; to_email: string; subject: string; text_body: string; kind: string; state: MailboxEntryDto["state"]; created_at: number }[];
  return rows.map((r) => ({
    id: r.id,
    to: redact ? maskAddress(r.to_email) : r.to_email,
    subject: r.subject,
    text: redact ? redactSecrets(r.text_body) : r.text_body,
    kind: r.kind,
    state: r.state,
    createdAt: r.created_at,
    redacted: redact,
  }));
}

// ---------- delivery ----------

const MAX_ATTEMPTS = 8;
const STALE_CLAIM_MS = 5 * 60_000;
const BATCH = 25;

interface PendingRow {
  id: string;
  to_email: string;
  subject: string;
  text_body: string;
  html_body: string;
  provider_id: string | null;
}

interface Bookkeeping {
  attempts: number;
  due: boolean;
}

function readBookkeeping(providerId: string | null, now: number): Bookkeeping {
  if (providerId === null) return { attempts: 0, due: true };
  const [kind, a, b] = providerId.split(":");
  const attempts = Number(kind === "sending" ? b : a) || 0;
  if (kind === "retry") return { attempts, due: Number(b) <= now };
  if (kind === "sending") return { attempts, due: Number(a) < now - STALE_CLAIM_MS };
  return { attempts, due: false };
}

export interface DeliveryOptions {
  fetchImpl?: typeof fetch;
  /** Gap between two sends in one batch (Resend allows 2 requests a second by default). */
  spacingMs?: number;
}

/** Stays under Resend's default limit of 2 requests a second. */
export const RESEND_SPACING_MS = 550;

/** provider_id of an email kept in the outbox because email is mocked on a local machine. */
export const DEV_MAILBOX_MARK = "dev-mailbox";
/** provider_id of an email that was never sent because a public server runs with mocked email. */
export const DEV_NOT_SENT_MARK = "dev-not-sent";

/**
 * The warning for a public server whose email is mocked because MAIL_PROVIDER was never set, or
 * null. The hosted demo runs this way on purpose (demo host accounts need no email), but a real
 * deployment that forgot the setting would silently send nothing.
 */
export function mockedMailWarning(config: Pick<Config, "MAIL_PROVIDER" | "MAIL_PROVIDER_EXPLICIT" | "VOWD_PUBLIC_URL">): string | null {
  if (config.MAIL_PROVIDER !== "dev" || config.MAIL_PROVIDER_EXPLICIT || isLocalUrl(config.VOWD_PUBLIC_URL)) return null;
  return [
    "[vowd] WARNING: email is NOT being sent.",
    "[vowd] MAIL_PROVIDER is unset, so it defaults to dev (mocked) on a public server.",
    "[vowd] Sign-in links, tickets and reminders stay in the outbox, marked dev-not-sent.",
    "[vowd] Set MAIL_PROVIDER=resend with RESEND_API_KEY to deliver email, or MAIL_PROVIDER=dev to confirm mocked email.",
  ].join("\n");
}

let mailWarningShown = false;

export function resetMailWarningForTests(): void {
  mailWarningShown = false;
}

function warnIfMailMocked(config: Config): void {
  if (mailWarningShown) return;
  const warning = mockedMailWarning(config);
  if (!warning) return;
  mailWarningShown = true;
  console.warn(warning);
}

/** Delivers due pending emails (the worker calls this on a timer). Returns how many were sent. */
export async function deliverPendingEmails(ctx: Ctx, opts: DeliveryOptions = {}): Promise<number> {
  warnIfMailMocked(ctx.config);
  const rows = ctx.db
    .prepare(
      "SELECT id, to_email, subject, text_body, html_body, provider_id FROM emails WHERE state = 'pending' ORDER BY created_at LIMIT ?",
    )
    .all(BATCH * 4) as PendingRow[];
  let sent = 0;
  let tried = 0;
  const spacing = ctx.config.MAIL_PROVIDER === "resend" ? (opts.spacingMs ?? RESEND_SPACING_MS) : 0;
  for (const row of rows) {
    if (tried >= BATCH) break;
    if (!readBookkeeping(row.provider_id, ctx.clock.now()).due) continue;
    if (tried > 0 && spacing > 0) await new Promise((r) => setTimeout(r, spacing));
    tried++;
    if (await deliverRow(ctx, row, opts)) sent++;
  }
  return sent;
}

/** Delivers one email right away (sign-in links should not wait for the worker's next tick). */
export async function deliverEmailNow(ctx: Ctx, id: string, opts: DeliveryOptions = {}): Promise<boolean> {
  warnIfMailMocked(ctx.config);
  const row = ctx.db
    .prepare("SELECT id, to_email, subject, text_body, html_body, provider_id FROM emails WHERE id = ? AND state = 'pending'")
    .get(id) as PendingRow | undefined;
  if (!row || !readBookkeeping(row.provider_id, ctx.clock.now()).due) return false;
  return deliverRow(ctx, row, opts);
}

async function deliverRow(ctx: Ctx, row: PendingRow, opts: DeliveryOptions): Promise<boolean> {
  const now = ctx.clock.now();
  const { attempts } = readBookkeeping(row.provider_id, now);
  const claimed = ctx.db
    .prepare("UPDATE emails SET provider_id = ? WHERE id = ? AND state = 'pending' AND provider_id IS ?")
    .run(`sending:${now}:${attempts}`, row.id, row.provider_id);
  if (claimed.changes !== 1) return false;

  if (ctx.config.MAIL_PROVIDER === "dev") {
    const mark = isLocalUrl(ctx.config.VOWD_PUBLIC_URL) ? DEV_MAILBOX_MARK : DEV_NOT_SENT_MARK;
    ctx.db.prepare("UPDATE emails SET state = 'sent', provider_id = ?, sent_at = ? WHERE id = ?").run(mark, ctx.clock.now(), row.id);
    return true;
  }

  const outcome = await sendViaResend(ctx.config, row, opts.fetchImpl ?? fetch);
  if (outcome.ok) {
    ctx.db.prepare("UPDATE emails SET state = 'sent', provider_id = ?, sent_at = ? WHERE id = ?").run(outcome.id, ctx.clock.now(), row.id);
    return true;
  }
  const next = attempts + 1;
  if (outcome.permanent || next >= MAX_ATTEMPTS) {
    ctx.db.prepare("UPDATE emails SET state = 'failed', provider_id = ? WHERE id = ?").run(`failed:${next}:${outcome.reason}`, row.id);
    // Never log the address or the body; the id is enough to find it.
    console.error(`[vowd] email ${row.id} failed permanently (${outcome.reason})`);
  } else {
    const backoff = Math.min(30_000 * 2 ** attempts, 60 * 60_000);
    ctx.db.prepare("UPDATE emails SET provider_id = ? WHERE id = ?").run(`retry:${next}:${ctx.clock.now() + backoff}`, row.id);
  }
  return false;
}

type SendOutcome = { ok: true; id: string } | { ok: false; permanent: boolean; reason: string };

async function sendViaResend(config: Config, row: PendingRow, fetchImpl: typeof fetch): Promise<SendOutcome> {
  if (!config.RESEND_API_KEY) return { ok: false, permanent: false, reason: "not_configured" };
  try {
    const res = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        authorization: `Bearer ${config.RESEND_API_KEY}`,
        "content-type": "application/json",
        // A retry after a crash between Resend's answer and our record never sends a second copy.
        "idempotency-key": `vowd-email-${row.id}`,
      },
      body: JSON.stringify({
        from: config.MAIL_FROM,
        to: [row.to_email],
        subject: row.subject,
        ...(config.MAIL_REPLY_TO ? { reply_to: config.MAIL_REPLY_TO } : {}),
        text: row.text_body,
        ...(row.html_body ? { html: row.html_body } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const body = (await res.json().catch(() => ({}))) as { id?: unknown };
      return { ok: true, id: typeof body.id === "string" ? body.id.slice(0, 100) : "resend" };
    }
    // 4xx other than 429 means the request itself is wrong (bad address, unverified sender).
    const permanent = res.status >= 400 && res.status < 500 && res.status !== 429 && res.status !== 408;
    return { ok: false, permanent, reason: `http_${res.status}` };
  } catch (err) {
    return { ok: false, permanent: false, reason: err instanceof Error ? err.name : "error" };
  }
}
