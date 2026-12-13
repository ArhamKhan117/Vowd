"use client";
// Recurring series on the event dashboard: Repeat (weekly, every 2 weeks or monthly) and, once
// the event is part of a series, every event in it with a one-tap "publish the drafts".
import Link from "next/link";
import { useMemo, useState } from "react";
import { Button, Checkbox, Chip, Field, Notice } from "@/components/ui";
import type { DashboardDto, RepeatFrequency, SeriesEventDto } from "@/lib/shared/api";
import { MAX_REPEAT_COUNT, seriesTimes } from "@/lib/shared/series";
import { ApiClientError, hostApi } from "./api";
import { SectionCard } from "./blocks";
import { Dialog } from "./dialog";
import { SelectField } from "./form-controls";
import { useHostSession } from "./session";
import { eventStatusLabel } from "./status";
import { formatInZone } from "./time";

const FREQUENCIES: { value: RepeatFrequency; label: string }[] = [
  { value: "weekly", label: "Every week" },
  { value: "biweekly", label: "Every 2 weeks" },
  { value: "monthly", label: "Every month" },
];

export function SeriesPanel({ data, onChanged }: { data: DashboardDto; onChanged: () => void }) {
  const ev = data.event;
  const { csrf } = useHostSession();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const series = data.series ?? [];
  const drafts = series.filter((s) => s.status === "draft").length;

  const publishDrafts = () => {
    setBusy(true);
    setError(null);
    setDone(null);
    hostApi.publishSeries(ev.id, csrf).then(
      (r) => {
        setBusy(false);
        setDone(
          r.notPublished.length === 0
            ? `Published ${r.published} ${r.published === 1 ? "event" : "events"}.`
            : `Published ${r.published}. ${r.notPublished.length} stayed drafts: ${r.notPublished[0]!.reason}`,
        );
        onChanged();
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof ApiClientError ? err.message : "Could not publish the drafts.");
      },
    );
  };

  return (
    <SectionCard
      title={series.length > 0 ? "Series" : "Repeat"}
      description={series.length > 0 ? `${series.length} events in this series. Each copy has the same settings at the same local time.` : undefined}
      actions={
        <>
          {drafts > 0 && (
            <Button size="sm" variant="secondary" onClick={publishDrafts} loading={busy}>
              Publish {drafts} {drafts === 1 ? "draft" : "drafts"}
            </Button>
          )}
          <Button size="sm" variant="secondary" onClick={() => setOpen(true)} disabled={busy}>
            Repeat
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {series.length > 0 ? (
          <SeriesList series={series} currentId={ev.id} />
        ) : (
          <p className="-mt-2 max-w-3xl text-[14px] leading-relaxed text-ink-3">Copy this event every week, every 2 weeks or every month. Copies keep these settings and the same local time.</p>
        )}
        {done && <Notice tone="success">{done}</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
      </div>
      {open && (
        <RepeatDialog
          data={data}
          onClose={() => setOpen(false)}
          onDone={(message) => {
            setOpen(false);
            setDone(message);
            setError(null);
            onChanged();
          }}
        />
      )}
    </SectionCard>
  );
}

function SeriesList({ series, currentId }: { series: SeriesEventDto[]; currentId: string }) {
  return (
    <ol className="flex flex-col divide-y divide-line/70 border-y border-line/70 empty:hidden">
      {series.map((s) => {
        const st = eventStatusLabel(s.status);
        const current = s.id === currentId;
        return (
          <li key={s.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2.5 text-[14px]">
            <span className="min-w-0">
              {current ? (
                <span className="font-medium text-ink">{formatInZone(s.startsAt, s.timezone)}</span>
              ) : (
                <Link href={`/host/events/${encodeURIComponent(s.id)}`} className="font-medium text-ink underline-offset-2 hover:underline">
                  {formatInZone(s.startsAt, s.timezone)}
                </Link>
              )}
              {current && <span className="ml-2 text-[13px] text-ink-3">This event</span>}
            </span>
            <Chip tone={st.tone}>{st.label}</Chip>
          </li>
        );
      })}
    </ol>
  );
}

function RepeatDialog({ data, onClose, onDone }: { data: DashboardDto; onClose: () => void; onDone: (message: string) => void }) {
  const ev = data.event;
  const { csrf } = useHostSession();
  const [frequency, setFrequency] = useState<RepeatFrequency>("weekly");
  const [count, setCount] = useState("4");
  const [publish, setPublish] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const n = Number(count);
  const countErr = !/^\d+$/.test(count.trim()) || n < 1 || n > MAX_REPEAT_COUNT ? `Enter 1 to ${MAX_REPEAT_COUNT}.` : null;

  const preview = useMemo(() => {
    if (countErr) return [];
    return Array.from({ length: n }, (_, i) => seriesTimes(ev.startsAt, {}, ev.timezone, frequency, i + 1).startsAt);
  }, [countErr, n, ev.startsAt, ev.timezone, frequency]);

  const submit = () => {
    if (countErr) return;
    setBusy(true);
    setError(null);
    hostApi.repeatEvent(ev.id, { frequency, count: n, publish }, csrf).then(
      (r) => {
        const made = r.created.length;
        const word = made === 1 ? "copy" : "copies";
        const msg =
          made === 0
            ? "Those dates are already in the series. Nothing new was created."
            : publish && r.notPublished.length > 0
              ? `Created ${made} ${word}. ${r.notPublished.length} stayed drafts: ${r.notPublished[0]!.reason}`
              : `Created ${made} ${word}${publish ? ", published" : " as drafts"}.`;
        onDone(msg);
      },
      (err: unknown) => {
        setBusy(false);
        setError(err instanceof ApiClientError ? err.message : "Could not create the copies.");
      },
    );
  };

  return (
    <Dialog
      open
      onClose={() => {
        if (!busy) onClose();
      }}
      title="Repeat this event"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={submit} loading={busy} disabled={!!countErr}>
            {countErr ? "Create copies" : `Create ${n} ${n === 1 ? "copy" : "copies"}`}
          </Button>
        </>
      }
    >
      <p>Copies keep every setting, including the bond, the rules and the local time in {ev.timezone.replace(/_/g, " ")}, even across a clock change.</p>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <SelectField id="repeat-frequency" label="How often" value={frequency} onChange={(e) => setFrequency(e.target.value as RepeatFrequency)}>
          {FREQUENCIES.map((f) => (
            <option key={f.value} value={f.value}>
              {f.label}
            </option>
          ))}
        </SelectField>
        <Field
          id="repeat-count"
          label="Copies"
          type="number"
          inputMode="numeric"
          min={1}
          max={MAX_REPEAT_COUNT}
          value={count}
          onChange={(e) => setCount(e.target.value)}
          error={countErr}
          hint={`Up to ${MAX_REPEAT_COUNT}.`}
        />
      </div>
      <Checkbox
        id="repeat-publish"
        className="mt-4"
        label="Publish the copies now"
        hint="Otherwise they are saved as drafts you can check first."
        checked={publish}
        onChange={setPublish}
      />
      {preview.length > 0 && (
        <div className="mt-4 rounded-[10px] border border-line bg-sunken/60 px-4 py-3">
          <p className="text-[13px] font-medium text-ink-3">Starts</p>
          <ul className="mt-1 grid gap-x-6 gap-y-0.5 text-[14px] text-ink sm:grid-cols-2">
            {preview.map((t) => (
              <li key={t} className="tabular">
                {formatInZone(t, ev.timezone)}
              </li>
            ))}
          </ul>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-3 text-[14px] text-kept">
          {error}
        </p>
      )}
    </Dialog>
  );
}
