"use client";
// The fallback for hosts without Luma's API (Luma Plus): upload Luma's guest export (CSV) and see
// who holds a bonded seat, who registered on Luma without one, and who holds a seat but is
// missing from Luma. The file never leaves this request; nothing is stored. Shown inside the Luma
// panel (luma-panel.tsx) when no Luma key is connected.
import { useRef, useState, type ChangeEvent, type CSSProperties } from "react";
import { Button, Chip, Notice } from "@/components/ui";
import type { HostEventDto } from "@/lib/shared/api";
import { ApiClientError, hostApi, type LumaMatchDto } from "./api";
import { useHostSession } from "./session";
import { ticketStatusLabel } from "./status";

const MAX_BYTES = 1_000_000;

export function LumaCsvMatch({ event }: { event: HostEventDto }) {
  const { csrf } = useHostSession();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<LumaMatchDto | null>(null);
  const [fileName, setFileName] = useState<string | null>(null);

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(null);
    setResult(null);
    if (file.size > MAX_BYTES) return setError("That file is larger than 1 MB. Export only this event's guests from Luma.");
    setBusy(true);
    setFileName(file.name);
    try {
      setResult(await hostApi.lumaMatch(event.id, await file.text(), csrf));
    } catch (err) {
      setError(err instanceof ApiClientError ? err.message : "Could not read that file.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-xl text-[14px] text-ink-3">Export the guest list from Luma as CSV and upload it here. The file is read once and not stored.</p>
        <input ref={input} type="file" accept=".csv,text/csv" className="sr-only" onChange={(e) => void onFile(e)} aria-label="Luma guest CSV" />
        <Button variant="secondary" size="sm" loading={busy} onClick={() => input.current?.click()}>
          Upload Luma CSV
        </Button>
      </div>
      {error && <Notice tone="error">{error}</Notice>}
      {result && (
        <div className="flex flex-col gap-4">
          {fileName && <p className="text-[13px] text-ink-3">From {fileName}</p>}
          <MatchFigures
            figures={[
              { label: "On Luma", value: result.lumaGuests },
              { label: "On both", value: result.matched },
              { label: "Luma only", value: result.lumaWithoutBond },
              { label: "Vowd only", value: result.bondedNotOnLuma.length },
            ]}
          />
          {result.lumaWithoutBond > 0 && (
            <div>
              <h3 className="mb-2 text-[14px] font-semibold text-ink">Registered on Luma without a hold</h3>
              <ul className="flex flex-col divide-y divide-line rounded-[10px] border border-line">
                {result.rows
                  .filter((r) => r.vowd === null)
                  .slice(0, 50)
                  .map((r) => (
                    <li key={r.email} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[14px]">
                      <span className="text-ink">{r.name || "Unnamed"}</span>
                      <span className="break-all text-ink-3">{r.email}</span>
                    </li>
                  ))}
              </ul>
            </div>
          )}
          {result.bondedNotOnLuma.length > 0 && (
            <div>
              <h3 className="mb-2 text-[14px] font-semibold text-ink">On Vowd but not on Luma</h3>
              <ul className="flex flex-col divide-y divide-line rounded-[10px] border border-line">
                {result.bondedNotOnLuma.slice(0, 50).map((r) => (
                  <li key={r.ticketId} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[14px]">
                    <span className="text-ink">{r.name}</span>
                    <Chip tone={ticketStatusLabel(r.status).tone}>{ticketStatusLabel(r.status).label}</Chip>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** The four match figures as one console figure grid (two columns on phones). */
export function MatchFigures({ figures }: { figures: { label: string; value: number; hint?: string }[] }) {
  return (
    <div className="stats" style={{ "--stats-cols": figures.length } as CSSProperties}>
      {figures.map((f) => (
        <div key={f.label} className="stat">
          <span className="value">{f.value}</span>
          <span className="label">{f.label}</span>
          {f.hint && <span className="text-[12px] leading-snug text-ink-3">{f.hint}</span>}
        </div>
      ))}
    </div>
  );
}
