"use client";
// H4: share the event (link, a paste-in snippet for a Luma description, the .ics file) and manage
// door links, which let any phone check guests in for this event and nothing else.
import { useState, type FormEvent } from "react";
import { Button, Chip, Field, Notice } from "@/components/ui";
import type { HostEventDto } from "@/lib/shared/api";
import { formatBond, stablecoinFootnote } from "@/lib/shared/assets";
import { ApiClientError, hostApi, publicApi, type DoorLink } from "./api";
import { CopyField, ErrorBlock, LoadingBlock, SectionCard } from "./blocks";
import { ConfirmDialog } from "./dialog";
import { useHostSession } from "./session";
import { formatInZone } from "./time";
import { useResource } from "./use-resource";
import { SITE_MODE } from "@/lib/client/network";
import { bondFootnote } from "@/lib/shared/network";

export function lumaSnippet(ev: Pick<HostEventDto, "shareUrl" | "bondShannons" | "bondAsset" | "releaseCutoffAt" | "timezone" | "keptBondGoesTo">): string {
  const noShow = ev.keptBondGoesTo?.kind === "destination" ? `it goes to ${ev.keptBondGoesTo.label}` : "the host keeps it";
  return [
    `Reserve your seat on Vowd: ${ev.shareUrl}`,
    `Hold ${formatBond(ev.bondShannons, ev.bondAsset)} to save a seat. Show up and it is released at the door, so nothing leaves your wallet. If you do not show, ${noShow}.`,
    `Can't come? Release your seat for free until ${formatInZone(ev.releaseCutoffAt, ev.timezone)} (${ev.timezone.replace(/_/g, " ")}).`,
    stablecoinFootnote(ev.bondAsset) ?? bondFootnote(SITE_MODE),
  ].join("\n");
}

export function SharePanel({ event }: { event: HostEventDto }) {
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <SectionCard id="share" title="Share" description="Guests open the link in desktop Chrome, enter a name and email, and hold a seat.">
        <div className="flex flex-col gap-4">
          <CopyField id="share-url" label="Event link" value={event.shareUrl} />
          <CopyField
            id="share-snippet"
            label="Paste into your Luma description"
            value={lumaSnippet(event)}
            multiline
            hint="This snippet points Luma guests to Vowd to hold a bonded seat."
          />
          <a href={publicApi.eventIcsUrl(event.slug)} className="self-start text-[14px] font-medium text-accent underline underline-offset-2">
            Download calendar file (.ics)
          </a>
        </div>
      </SectionCard>
      <DoorLinks event={event} />
    </div>
  );
}

export function DoorLinks({ event }: { event: HostEventDto }) {
  const { csrf } = useHostSession();
  const links = useResource(`door-links:${event.id}`, (signal) => hostApi.listDoorLinks(event.id, signal));
  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  /** Raw URLs are shown once, at creation; the server may keep only a hash afterwards. */
  const [fresh, setFresh] = useState<Record<string, string>>({});
  const [revoke, setRevoke] = useState<DoorLink | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState<string | null>(null);

  const active = (links.data ?? []).filter((l) => !l.revokedAt);
  const revoked = (links.data ?? []).filter((l) => l.revokedAt);

  const create = (e: FormEvent) => {
    e.preventDefault();
    const name = label.trim() || `Door ${active.length + 1}`;
    if (name.length > 40) {
      setCreateError("Keep the label under 40 characters.");
      return;
    }
    setCreating(true);
    setCreateError(null);
    hostApi.createDoorLink(event.id, name, csrf).then(
      (link) => {
        setCreating(false);
        setLabel("");
        if (link?.id && link.url) setFresh((f) => ({ ...f, [link.id]: link.url }));
        links.refresh();
      },
      (err: unknown) => {
        setCreating(false);
        setCreateError(err instanceof ApiClientError ? err.message : "Could not create the door link.");
      },
    );
  };

  const doRevoke = () => {
    if (!revoke) return;
    setRevoking(true);
    setRevokeError(null);
    hostApi.revokeDoorLink(event.id, revoke.id, csrf).then(
      () => {
        setRevoking(false);
        setRevoke(null);
        links.refresh();
      },
      (err: unknown) => {
        setRevoking(false);
        setRevokeError(err instanceof ApiClientError ? err.message : "Could not revoke the link.");
      },
    );
  };

  return (
    <SectionCard
      title="Door links"
      description="Open a door link on any phone to scan tickets or check guests in by name. It works for this event only, cannot see emails and cannot move money. Revoke it after the event."
    >
      <form onSubmit={create} className="mb-4 flex flex-col gap-2 sm:flex-row sm:items-end">
        <Field id="door-label" label="Label" placeholder={`Door ${active.length + 1}`} value={label} onChange={(e) => setLabel(e.target.value)} error={createError} className="min-w-0 flex-1" />
        <Button type="submit" loading={creating} className="h-11">
          Create door link
        </Button>
      </form>

      {links.status === "error" && !links.data ? (
        <ErrorBlock error={links.error} onRetry={links.refresh} />
      ) : !links.data ? (
        <LoadingBlock label="Loading door links" />
      ) : active.length === 0 && revoked.length === 0 ? (
        <p className="text-[14px] text-ink-3">No door links yet. Create one for each phone at the door.</p>
      ) : (
        <ul className="flex flex-col gap-3">
          {active.map((l) => {
            const url = l.url || fresh[l.id] || "";
            return (
              <li key={l.id} className="rounded-[10px] border border-line px-3.5 py-3">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="font-medium text-ink">{l.label}</p>
                  <Button size="sm" variant="danger" onClick={() => setRevoke(l)}>
                    Revoke
                  </Button>
                </div>
                {url ? (
                  <div className="flex flex-col gap-2">
                    <CopyField id={`door-${l.id}`} label="Link" value={url} />
                    <a href={url} target="_blank" rel="noopener" className="self-start text-[13px] font-medium text-accent underline underline-offset-2">
                      Open on this device
                    </a>
                  </div>
                ) : (
                  <p className="text-[13px] text-ink-3">Link shown once when created; create a new one if lost, then revoke this one.</p>
                )}
                <p className="mt-1.5 text-[12px] text-ink-3">Created {formatInZone(l.createdAt, event.timezone)}</p>
              </li>
            );
          })}
          {revoked.map((l) => (
            <li key={l.id} className="flex items-center justify-between gap-2 rounded-[10px] border border-dashed border-line px-3.5 py-2.5 text-[14px] text-ink-3">
              <span>{l.label}</span>
              <Chip tone="neutral">Revoked</Chip>
            </li>
          ))}
        </ul>
      )}

      <ConfirmDialog
        open={revoke !== null}
        onClose={() => {
          if (!revoking) {
            setRevoke(null);
            setRevokeError(null);
          }
        }}
        onConfirm={doRevoke}
        title={`Revoke ${revoke?.label ?? "this door link"}?`}
        confirmLabel="Revoke link"
        danger
        busy={revoking}
        error={revokeError}
      >
        <p>The phone using this link stops working at once. Check-ins it already made stay recorded.</p>
      </ConfirmDialog>
      {links.status === "error" && links.data && (
        <div className="mt-3">
          <Notice tone="warn">{links.error.message}</Notice>
        </div>
      )}
    </SectionCard>
  );
}
