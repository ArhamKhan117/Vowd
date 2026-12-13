"use client";
// "Can't come? Release your seat": free before the cutoff (the hold is cancelled, nothing moves);
// after the cutoff the seat still goes to the next guest but the hold stays unless the host waives it.
import { useEffect, useRef, useState } from "react";
import { Button, Notice } from "@/components/ui";
import { api, errorMessage } from "@/lib/client/api";
import { formatDayTimeZone, viewerTimeZone } from "@/lib/client/time";

export function ReleaseSeat({
  rsvpId,
  secret,
  cutoffAt,
  serverNow,
  hasHold,
  onDone,
  waitlist = false,
  request = false,
  waived = false,
  openConfirm = false,
}: {
  rsvpId: string;
  secret: string;
  cutoffAt: number;
  serverNow: number;
  hasHold: boolean;
  onDone: () => void;
  /** On the waitlist: the same endpoint takes the guest out of the line. */
  waitlist?: boolean;
  /** A request waiting for the host: withdrawing it is always free. */
  request?: boolean;
  /** The bond was waived: nothing is held, but a late release counts against the guest's record. */
  waived?: boolean;
  /** Opened from the "release your seat" email link (?release=1): show the confirmation at once. */
  openConfirm?: boolean;
}) {
  const [confirming, setConfirming] = useState(openConfirm);
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    if (openConfirm) sectionRef.current?.scrollIntoView({ block: "center" });
  }, [openConfirm]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const late = !request && (hasHold || waived) && serverNow > cutoffAt;

  const release = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.release(rsvpId, late ? { confirmLate: true } : {}, secret);
      setConfirming(false);
      onDone();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (request) {
    return (
      <section ref={sectionRef} aria-labelledby="release-heading" className="flex flex-col gap-2">
        <h3 id="release-heading" className="text-[15px] font-semibold text-ink">
          Changed your mind?
        </h3>
        <p className="text-[14px] text-ink-2">
          Withdraw your request any time before the host answers. {hasHold ? "Your hold is released and nothing moves." : "Nothing is held yet."}
        </p>
        {!confirming ? (
          <div>
            <Button variant="secondary" size="sm" onClick={() => setConfirming(true)}>
              Withdraw my request
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-3 rounded-lg border border-line-strong bg-sunken p-3">
            <p className="text-[14px] text-ink">Withdraw your request? {hasHold ? "Your hold is released. " : ""}This cannot be undone.</p>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" loading={busy} onClick={() => void release()}>
                Yes, withdraw
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setConfirming(false)} disabled={busy}>
                Keep my request
              </Button>
            </div>
          </div>
        )}
        {error && <Notice tone="error">{error}</Notice>}
      </section>
    );
  }

  if (waitlist) {
    return (
      <section aria-labelledby="release-heading" className="flex flex-col gap-2">
        <h3 id="release-heading" className="text-[15px] font-semibold text-ink">
          Plans changed?
        </h3>
        <p className="text-[14px] text-ink-2">Leave the waitlist so the next person moves up. Nothing is held, so nothing moves.</p>
        <div>
          <Button variant="secondary" size="sm" loading={busy} onClick={() => void release()}>
            Leave the waitlist
          </Button>
        </div>
        {error && <Notice tone="error">{error}</Notice>}
      </section>
    );
  }

  return (
    <section ref={sectionRef} aria-labelledby="release-heading" className="flex flex-col gap-2">
      <h3 id="release-heading" className="text-[15px] font-semibold text-ink">
        Can&apos;t come? Release your seat
      </h3>
      <p className="text-[14px] text-ink-2">
        {late ? (
          <>
            The free release closed at {formatDayTimeZone(cutoffAt, viewerTimeZone())}. You can still give your seat to the next guest.
            {waived ? " No bond is held, but a release this late counts like a no-show on your record." : ""}
          </>
        ) : (
          <>
            Free until <span className="font-medium text-ink">{formatDayTimeZone(cutoffAt, viewerTimeZone())}</span>.{" "}
            {hasHold ? "Your hold is released and nothing moves." : waived ? "No bond is held, and your record stays clean." : "Nothing is held yet."}
          </>
        )}
      </p>
      {!confirming ? (
        <div>
          <Button variant={late ? "danger" : "secondary"} size="sm" onClick={() => setConfirming(true)}>
            {late ? "Release late" : "Release my seat"}
          </Button>
        </div>
      ) : (
        <div className="flex flex-col gap-3 rounded-lg border border-line-strong bg-sunken p-3">
          <p className="text-[14px] text-ink">
            {late
              ? waived
                ? "Released late: nothing is kept, but it counts against your record. Your seat goes to the next guest."
                : "Released late: your hold will be kept unless the host waives it. Your seat goes to the next guest."
              : "Release your seat? It goes to the next guest and your hold is released. This cannot be undone."}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant={late ? "danger" : "primary"} size="sm" loading={busy} onClick={() => void release()}>
              {late ? "Release late anyway" : "Yes, release my seat"}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setConfirming(false)} disabled={busy}>
              Keep my seat
            </Button>
          </div>
        </div>
      )}
      {error && <Notice tone="error">{error}</Notice>}
    </section>
  );
}
