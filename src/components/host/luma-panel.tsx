"use client";
// Luma guests on the event dashboard: for hosts who publish on Luma and run Vowd as the bonded
// lane next to it. Connect the Luma calendar's API key (Luma Plus), link this event to a Luma
// event, and see who is on both, who registered on Luma without a bond, and who holds a seat on
// Vowd only. The worker keeps it fresh; Luma webhooks speed that up when Vowd is publicly hosted.
// Without Luma Plus the host can still match a guest CSV (luma-match.tsx).
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Button, Chip, Field, Notice, Spinner, useNow } from "@/components/ui";
import type { HostEventDto, LumaConnectionDto, LumaEventOptionDto, LumaGuestStatus, LumaLinkDto, LumaLiveMatchDto, LumaLiveRow, LumaPanelDto } from "@/lib/shared/api";
import { ApiClientError } from "./api";
import { SectionCard } from "./blocks";
import { ConfirmDialog } from "./dialog";
import { SelectField } from "./form-controls";
import { lumaApi } from "./luma-api";
import { LumaCsvMatch, MatchFigures } from "./luma-match";
import { useHostSession } from "./session";
import { ticketStatusLabel } from "./status";
import { formatInZone, formatRelative } from "./time";
import { useResource } from "./use-resource";

const REFRESH_MS = 20_000;
const LIST_ROWS = 50;

const errorText = (err: unknown, fallback: string) => (err instanceof ApiClientError ? err.message : fallback);

/** `vowdKey` changes whenever the dashboard's own numbers change, so the match follows at once. */
export function LumaPanel({ event, vowdKey }: { event: HostEventDto; vowdKey: string }) {
  const panel = useResource(`luma:${event.id}`, (signal) => lumaApi.panel(event.id, signal));
  const { refresh, mutate } = panel;

  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, REFRESH_MS);
    return () => clearInterval(t);
  }, [refresh]);
  const [seenKey, setSeenKey] = useState(vowdKey);
  if (seenKey !== vowdKey) {
    setSeenKey(vowdKey);
    refresh();
  }

  const data = panel.data;
  const title = "Luma guests";
  if (!data) {
    return (
      <SectionCard title={title}>
        {panel.status === "error" ? (
          <Notice tone="error">{panel.error.message}</Notice>
        ) : (
          <p className="flex items-center gap-2 text-[14px] text-ink-3">
            <Spinner className="h-4 w-4" /> Loading
          </p>
        )}
      </SectionCard>
    );
  }
  if (!data.connection) return <ConnectCard event={event} onDone={mutate} onChanged={refresh} />;
  if (data.connection.status === "refused") return <ConnectCard event={event} refused={data.connection} onDone={mutate} onChanged={refresh} />;
  if (!data.link) return <LinkCard event={event} connection={data.connection} onDone={mutate} onChanged={refresh} />;
  return <LinkedCard event={event} data={data as LumaPanelDto & { link: LumaLinkDto; connection: LumaConnectionDto }} onDone={mutate} onChanged={refresh} />;
}

interface CardProps {
  event: HostEventDto;
  onDone: (d: LumaPanelDto) => void;
  onChanged: () => void;
}

// ---------- connect ----------

function ConnectCard({ event, refused, onChanged }: CardProps & { refused?: LumaConnectionDto }) {
  const { csrf } = useHostSession();
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!key.trim()) return setError("Paste the API key from Luma.");
    setBusy(true);
    setError(null);
    try {
      await lumaApi.connect(key.trim(), csrf);
      setKey("");
      onChanged();
    } catch (err) {
      setError(errorText(err, "Could not connect Luma."));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SectionCard
      title="Luma guests"
      description={refused ? undefined : "Also running this event on Luma? Connect your Luma calendar to see, as it changes, which Luma guests also hold a bonded seat here."}
      actions={refused ? <DisconnectButton onChanged={onChanged} /> : undefined}
    >
      <div className="flex flex-col gap-4">
        {refused && (
          <Notice tone="error" title={`Luma refused the key for ${refused.calendarName}`}>
            It may have been rotated or deleted, or the calendar&apos;s Luma Plus may have ended. Paste a new key from that calendar to resume.
          </Notice>
        )}
        <form onSubmit={(e) => void submit(e)} className="flex flex-col gap-3 sm:flex-row sm:items-start" noValidate>
          <Field
            id="luma-api-key"
            label="Luma API key"
            type="password"
            autoComplete="off"
            spellCheck={false}
            placeholder="luma_sk_..."
            value={key}
            onChange={(e) => setKey(e.target.value)}
            error={error}
            hint="In Luma: your calendar, Settings, Developer, API keys. Needs Luma Plus on that calendar. Vowd stores the key encrypted and never shows it again. It reads guest lists and may add one webhook, which disconnecting removes."
            className="min-w-0 flex-1"
          />
          <Button type="submit" loading={busy} className="sm:mt-[26px]">
            {refused ? "Connect new key" : "Connect Luma"}
          </Button>
        </form>
        {!refused && (
          <details className="group rounded-[10px] border border-line">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 rounded-[10px] px-4 py-3 text-[14px] font-medium text-ink hover:bg-sunken [&::-webkit-details-marker]:hidden">
              No Luma Plus? Match a guest CSV instead
              <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-4 w-4 shrink-0 text-ink-3 transition-transform group-open:rotate-180">
                <path d="M5 7.5l5 5 5-5" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </summary>
            <div className="border-t border-line px-4 py-4">
              <LumaCsvMatch event={event} />
            </div>
          </details>
        )}
      </div>
    </SectionCard>
  );
}

function DisconnectButton({ onChanged }: { onChanged: () => void }) {
  const { csrf } = useHostSession();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await lumaApi.disconnect(csrf);
      setOpen(false);
      onChanged();
    } catch (err) {
      setError(errorText(err, "Could not disconnect."));
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
        Disconnect Luma
      </Button>
      <ConfirmDialog open={open} onClose={() => setOpen(false)} onConfirm={() => void confirm()} title="Disconnect Luma?" confirmLabel="Disconnect" danger busy={busy} error={error}>
        Vowd deletes the saved key, removes its webhook from your Luma calendar and deletes the Luma guest lists it copied, for every event. Vowd tickets and holds are not affected.
      </ConfirmDialog>
    </>
  );
}

function ConnectedLine({ connection }: { connection: LumaConnectionDto }) {
  return (
    <p className="text-[13px] text-ink-3">
      Connected to <span className="font-medium text-ink-2">{connection.calendarName}</span> with key <span className="font-mono text-[12px]">{connection.maskedKey}</span>.
    </p>
  );
}

// ---------- link ----------

function LinkCard({ event, connection, onDone, onChanged }: CardProps & { connection: LumaConnectionDto }) {
  const { csrf } = useHostSession();
  const list = useResource(`luma-events:${event.id}`, (signal) => lumaApi.events(event.id, signal));
  const [choice, setChoice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const events = list.data?.events ?? [];
  const selected = choice ?? list.data?.suggestedId ?? events[0]?.id ?? "";

  const link = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      onDone(await lumaApi.link(event.id, selected, csrf));
    } catch (err) {
      setError(errorText(err, "Could not link that event."));
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  return (
    <SectionCard title="Luma guests" description="Pick the Luma event that matches this one. Vowd then keeps its guest list in step with your bonded seats." actions={<DisconnectButton onChanged={onChanged} />}>
      <div className="flex flex-col gap-4">
        <ConnectedLine connection={connection} />
        {list.status === "error" && !list.data && (
          <Notice tone="error">
            {list.error.message}{" "}
            <button type="button" className="font-medium underline underline-offset-2" onClick={list.refresh}>
              Try again
            </button>
          </Notice>
        )}
        {!list.data && list.status === "loading" && (
          <p className="flex items-center gap-2 text-[14px] text-ink-3">
            <Spinner className="h-4 w-4" /> Reading your Luma events
          </p>
        )}
        {list.data && events.length === 0 && (
          <Notice tone="info" title={`No upcoming events on ${connection.calendarName}`}>
            Create the event on Luma (on this calendar), then{" "}
            <button type="button" className="font-medium underline underline-offset-2" onClick={list.refresh}>
              look again
            </button>
            .
          </Notice>
        )}
        {events.length > 0 && (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <SelectField id="luma-event" label="Luma event" value={selected} onChange={(e) => setChoice(e.target.value)} className="min-w-0 flex-1">
              {events.map((e) => (
                <option key={e.id} value={e.id}>
                  {optionLabel(e, events, event.timezone)}
                </option>
              ))}
            </SelectField>
            <Button onClick={() => void link()} loading={busy} disabled={!selected}>
              Link event
            </Button>
          </div>
        )}
        {list.data?.suggestedId && selected === list.data.suggestedId && <p className="-mt-2 text-[13px] text-ink-3">Picked from the Luma link saved on this event.</p>}
        {error && <Notice tone="error">{error}</Notice>}
        <SyncModeNote connection={connection} />
      </div>
    </SectionCard>
  );
}

/** "Name, Mon 14 Dec"; the time is added only when another event of that name shares the day. */
function optionLabel(e: LumaEventOptionDto, all: LumaEventOptionDto[], fallbackZone: string): string {
  if (!e.startsAt) return e.name;
  const zone = e.timezone || fallbackZone;
  const day = (x: LumaEventOptionDto) => (x.startsAt ? formatDay(x.startsAt, x.timezone || fallbackZone) : "");
  const clash = all.some((o) => o.id !== e.id && o.name === e.name && day(o) === day(e));
  return `${e.name}, ${clash ? formatInZone(e.startsAt, zone) : day(e)}`;
}

function formatDay(utcMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short" }).format(new Date(utcMs));
}

function SyncModeNote({ connection }: { connection: LumaConnectionDto }) {
  if (connection.webhook === "active") return null;
  return <p className="text-[13px] text-ink-3">{connection.webhookNote ?? "Vowd checks Luma every 5 minutes."}</p>;
}

// ---------- linked ----------

function LinkedCard({ event, data, onDone, onChanged }: CardProps & { data: LumaPanelDto & { link: LumaLinkDto; connection: LumaConnectionDto } }) {
  const { csrf } = useHostSession();
  const { link, connection, match } = data;
  const now = useNow(15_000);
  const [syncing, setSyncing] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const syncNow = async () => {
    setSyncing(true);
    setError(null);
    try {
      onDone(await lumaApi.syncNow(event.id, csrf));
    } catch (err) {
      setError(errorText(err, "Could not sync."));
      onChanged();
    } finally {
      setSyncing(false);
    }
  };
  const unlink = async () => {
    setUnlinking(true);
    setError(null);
    try {
      onDone(await lumaApi.unlink(event.id, csrf));
    } catch (err) {
      setError(errorText(err, "Could not unlink."));
    } finally {
      setUnlinking(false);
    }
  };

  return (
    <SectionCard
      title="Luma guests"
      description={
        <>
          Linked to{" "}
          {link.url ? (
            <a href={link.url} target="_blank" rel="noreferrer" className="font-medium text-ink-2 underline underline-offset-2 hover:text-ink">
              {link.name}
            </a>
          ) : (
            <span className="font-medium text-ink-2">{link.name}</span>
          )}{" "}
          on {connection.calendarName}. <SyncStatus link={link} connection={connection} now={now} />
        </>
      }
      actions={
        <Button variant="secondary" size="sm" loading={syncing} onClick={() => void syncNow()}>
          Sync now
        </Button>
      }
    >
      <div className="flex flex-col gap-5">
        {error && <Notice tone="error">{error}</Notice>}
        {link.syncState === "error" && link.lastError && (
          <Notice tone="warn" title={match ? "Showing the last guest list Vowd read" : "Could not read the Luma guest list"}>
            {link.lastError}
          </Notice>
        )}
        {!match && link.syncState !== "error" && (
          <p className="flex items-center gap-2 text-[14px] text-ink-3">
            <Spinner className="h-4 w-4" /> Reading the Luma guest list
          </p>
        )}
        {match && <MatchView match={match} />}
        <div className="flex flex-col gap-3 border-t border-line pt-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="max-w-xl text-[13px] text-ink-3">Luma&apos;s API cannot check guests in, so door check-ins stay in Vowd. Check-ins made in Luma show here as read-only.</p>
          <div className="flex shrink-0 flex-wrap gap-2">
            <Button variant="ghost" size="sm" loading={unlinking} onClick={() => void unlink()}>
              Change event
            </Button>
            <DisconnectButton onChanged={onChanged} />
          </div>
        </div>
      </div>
    </SectionCard>
  );
}

function SyncStatus({ link, connection, now }: { link: LumaLinkDto; connection: LumaConnectionDto; now: number }) {
  const parts: string[] = [];
  if (link.lastSyncedAt) parts.push(`Synced ${formatRelative(link.lastSyncedAt, now).replace(/^now$/, "just now")}.`);
  if (!link.autoSync) parts.push("Automatic updates stopped when the event ended; Sync now reads Luma once more.");
  else if (connection.webhook === "active") parts.push("Luma sends changes as they happen; Vowd also checks every 5 minutes.");
  else parts.push("Vowd checks Luma every 5 minutes.");
  return <>{parts.join(" ")}</>;
}

const LUMA_STATUS: Record<LumaGuestStatus, string> = { approved: "Going", pending_approval: "Pending", waitlist: "Waitlist" };

function MatchView({ match }: { match: LumaLiveMatchDto }) {
  return (
    <div className="flex flex-col gap-5">
      <MatchFigures
        figures={[
          { label: "On Luma", value: match.lumaGuests, hint: `${match.lumaCheckedIn} checked in on Luma` },
          { label: "Bonded", value: match.bonded, hint: "On Vowd and Luma" },
          { label: "Luma only", value: match.lumaOnly, hint: "No bond yet" },
          { label: "Vowd only", value: match.vowdOnly, hint: "Not on Luma" },
        ]}
      />
      {match.lumaGuests === 0 && match.vowdOnly === 0 && <p className="text-[14px] text-ink-3">Nobody has registered on Luma or Vowd yet.</p>}
      <GuestList title="Registered on Luma, no bond yet" total={match.lumaOnly} rows={match.lumaOnlyRows} render={(r) => <LumaRow row={r} />} rowKey={(r) => r.email} />
      <GuestList title="Bonded on Vowd and on Luma" total={match.bonded} rows={match.bondedRows} render={(r) => <LumaRow row={r} />} rowKey={(r) => r.email} />
      <GuestList
        title="On Vowd, not registered on Luma"
        total={match.vowdOnly}
        rows={match.vowdOnlyRows}
        rowKey={(r) => r.ticketId}
        render={(r) => (
          <>
            <Person name={r.name} email={r.email} />
            <Chip tone={ticketStatusLabel(r.status).tone}>{ticketStatusLabel(r.status).label}</Chip>
          </>
        )}
      />
    </div>
  );
}

function GuestList<T>({ title, total, rows, render, rowKey }: { title: string; total: number; rows: T[]; render: (r: T) => ReactNode; rowKey: (r: T) => string }) {
  if (total === 0) return null;
  const shown = rows.slice(0, LIST_ROWS);
  return (
    <div>
      <h3 className="mb-2 text-[14px] font-semibold text-ink">
        {title} <span className="tabular font-normal text-ink-3">({total})</span>
      </h3>
      <ul className="flex flex-col divide-y divide-line rounded-[10px] border border-line">
        {shown.map((r) => (
          <li key={rowKey(r)} className="flex flex-col items-start gap-1.5 px-3 py-2.5 text-[14px] sm:flex-row sm:items-center sm:justify-between sm:gap-3">
            {render(r)}
          </li>
        ))}
      </ul>
      {total > shown.length && <p className="mt-2 text-[13px] text-ink-3">And {total - shown.length} more.</p>}
    </div>
  );
}

function Person({ name, email }: { name: string; email: string }) {
  return (
    <span className="flex min-w-0 flex-col">
      <span className="text-ink">{name || "Unnamed guest"}</span>
      <span className="break-all text-[13px] text-ink-3">{email}</span>
    </span>
  );
}

function LumaRow({ row }: { row: LumaLiveRow }) {
  const vowd = row.vowd ? ticketStatusLabel(row.vowd) : null;
  return (
    <>
      <Person name={row.name} email={row.email} />
      <span className="flex flex-wrap items-center gap-1.5 sm:justify-end">
        <Chip tone="neutral">Luma: {row.lumaCheckedIn ? "Checked in" : LUMA_STATUS[row.lumaStatus]}</Chip>
        {vowd && <Chip tone={vowd.tone}>{vowd.label}</Chip>}
      </span>
    </>
  );
}
