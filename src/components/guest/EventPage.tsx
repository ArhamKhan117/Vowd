"use client";
// G1: the public event page. Terms in plain words, seat counter, commitment question, name and
// email, Reserve (or Join the waitlist), Add to calendar.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { Bracketed, Button, ButtonLink, Card, Checkbox, Chip, Field, MockLabel, Notice, Panel, cx } from "@/components/ui";
import { ApiClientError, api, paths } from "@/lib/client/api";
import { nextWaitlistPosition, seatCounter } from "@/lib/client/capacity";
import { approvalRule, doorsRule, guestsLine, quorumView, trustedRule } from "@/lib/client/event-rules";
import { sendFunnel } from "@/lib/client/funnel";
import { markJustReserved } from "@/lib/client/session-flags";
import { formatDayTimeZone, viewerTimeZone } from "@/lib/client/time";
import { deviceId, generateTicketKey, guestStorage, saveNewTicket, ticketForEvent, type StoredTicket } from "@/lib/client/ticket-store";
import type { PublicEventDto } from "@/lib/shared/api";
import { formatBond } from "@/lib/shared/assets";
import { StablecoinLabel, isStablecoin } from "./BondAsset";
import { EventFacts, FactRow } from "./EventFacts";
import { HeldNotCharged } from "./HeldNotCharged";
import { useEvent, useMounted, useServerNow } from "./hooks";
import { CalendarIcon, DoorIcon, GroupIcon, SeatIcon, UserIcon } from "./icons";
import { usePublicConfig } from "@/lib/client/public-config";
import { usdNote } from "@/lib/client/network";

export function EventPage({ slug }: { slug: string }) {
  const [ev, reload] = useEvent(slug);
  const [existing, setExisting] = useState<StoredTicket | null | undefined>(undefined);

  useEffect(() => {
    ticketForEvent(guestStorage(), slug)
      .then(setExisting)
      .catch(() => setExisting(null));
  }, [slug]);

  const ready = ev.status === "ready";
  useEffect(() => {
    if (ready) sendFunnel(slug, "page_open");
  }, [ready, slug]);

  if (ev.status === "loading") return <EventSkeleton />;
  if (ev.status === "error") {
    const notFound = ev.error instanceof ApiClientError && ev.error.status === 404;
    return (
      <div className="mx-auto max-w-lg">
        <Card>
          <Bracketed className="text-ink-3">{notFound ? "Not found" : "Offline"}</Bracketed>
          <h1 className="mt-2 text-xl font-semibold tracking-tight text-ink">{notFound ? "This event does not exist" : "Could not load this event"}</h1>
          <p className="mt-2 text-[15px] text-ink-2">
            {notFound ? "Check the link you were sent, or ask the host for a new one." : "Check your connection and try again."}
          </p>
          {!notFound && (
            <Button className="mt-4" variant="secondary" onClick={reload}>
              Try again
            </Button>
          )}
        </Card>
      </div>
    );
  }
  const e = ev.data;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,1fr)_400px] lg:gap-10">
      <EventDetails e={e} />
      <aside className="lg:sticky lg:top-6">
        <RsvpCard e={e} existing={existing} />
      </aside>
    </div>
  );
}

function EventDetails({ e }: { e: PublicEventDto }) {
  const seats = seatCounter(e);
  const bond = formatBond(e.bondShannons, e.bondAsset);
  // A host-named destination node receives kept bonds instead of the host's own node.
  const toDestination = e.keptBondGoesTo?.kind === "destination" ? e.keptBondGoesTo.label : null;
  const mounted = useMounted();
  const tz = mounted ? viewerTimeZone() : "UTC";
  const guests = guestsLine(e.guestsPreview);
  const quorum = e.quorum ? quorumView(e.quorum, tz) : null;
  const doors = doorsRule(e.doorsCloseAt, tz, e.lateShare, e.bondAsset);
  const approval = approvalRule(e.approval, tz);
  const trusted = trustedRule(e.trustedWaiver);
  return (
    <article className="min-w-0">
      <div className="flex flex-wrap items-center gap-2">
        <Bracketed className="mr-1 text-accent">{e.kind === "online" ? "Online event" : "In person"}</Bracketed>
        {e.fiberMode === "sim" && <Chip tone="sim">SIMULATED wallet</Chip>}
        {e.holdProfile === "judge_sandbox" && <Chip tone="returned">Demo event: holds return after 2 hours</Chip>}
        {e.holdProfile === "expiry_demo" && <Chip tone="returned">Expiry demo event</Chip>}
      </div>
      <h1 className="mt-3 text-[30px] font-semibold leading-[1.1] tracking-tight text-ink [overflow-wrap:anywhere] sm:text-[40px]">{e.title}</h1>

      <div className="mt-6 flex flex-col divide-y divide-line rounded-[var(--radius-card)] border border-line bg-surface [&>*]:px-4 [&>*]:py-3 sm:[&>*]:px-5">
        {e.hostName && (
          <FactRow icon={<UserIcon />}>
            Hosted by <span className="font-medium">{e.hostName}</span>
          </FactRow>
        )}
        <EventFacts startsAt={e.startsAt} endsAt={e.endsAt} timezone={e.timezone} kind={e.kind} place={e.place} divided />
        <FactRow icon={<SeatIcon />}>
          <div className="w-full">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <span className="font-medium tabular">{seats.label}</span>
              {seats.full && e.waitlistCount > 0 && <span className="font-mono text-[12.5px] text-ink-3">{e.waitlistCount} on the waitlist</span>}
            </div>
            <Meter ratio={seats.ratio} className={seats.full ? "bg-held" : "bg-accent"} />
            {guests && <p className="mt-2 text-[14px] text-ink-2">{guests}</p>}
          </div>
        </FactRow>
        {quorum && (
          <FactRow icon={<GroupIcon />}>
            <div className="w-full">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium tabular">{mounted ? quorum.progress : "Minimum seats"}</span>
                {quorum.phase === "met" && <Chip tone="released">Confirmed</Chip>}
                {quorum.phase === "failed" && <Chip tone="kept">Cancelled</Chip>}
              </div>
              {quorum.phase === "pending" && <Meter ratio={quorum.ratio} className="bg-returned" />}
            </div>
          </FactRow>
        )}
        {e.doorsCloseAt !== null && (
          <FactRow icon={<DoorIcon />}>
            Doors close at <span className="font-medium">{mounted ? formatDayTimeZone(e.doorsCloseAt, tz) : "a set time"}</span>
          </FactRow>
        )}
      </div>

      {e.description && <p className="mt-6 whitespace-pre-line text-[15.5px] leading-relaxed text-ink-2 [overflow-wrap:anywhere]">{e.description}</p>}

      <Panel id="how-hold-works" title="How the hold works" className="mt-8">
        <p className="text-[17px] font-medium leading-snug text-ink">
          Hold {bond} to reserve. Show up and it is released.{" "}
          {toDestination ? `Do not show and it goes to ${toDestination}.` : "Do not show and the host keeps it."}
        </p>
        <ul className="mt-4 flex flex-col gap-2.5 text-[14px] leading-relaxed text-ink-2 [&>li]:relative [&>li]:pl-5 [&>li]:before:absolute [&>li]:before:left-0 [&>li]:before:font-mono [&>li]:before:text-ink-3 [&>li]:before:content-['>']">
          <li>
            Your {bond} stays in your own channel as a hold; {toDestination ? "it can only be received" : "the host can only receive it"} if you miss the event.
          </li>
          {toDestination && (
            <li>
              <span className="font-medium text-ink">A kept bond goes to {toDestination}</span>, a Fiber node the host chose instead of their own.
            </li>
          )}
          {e.costBasis && (
            <li>
              <span className="font-medium text-ink">Why {bond}:</span> {e.costBasis}
              {e.usdLabel && !isStablecoin(e.bondAsset) && (
                <span className="text-ink-3">
                  {" "}
                  {e.usdLabel} {usdNote}
                </span>
              )}
            </li>
          )}
          <li>
            Free release until{" "}
            <span className="font-medium text-ink">{mounted ? formatDayTimeZone(e.releaseCutoffAt, viewerTimeZone()) : "the cutoff"}</span>. After the event ends, the
            host has {e.graceMinutes} minutes of grace before a no-show hold is kept.
          </li>
          {quorum && mounted && quorum.phase !== "failed" && (
            <li>
              <span className="font-medium text-ink">Minimum seats:</span> {quorum.rule}
            </li>
          )}
          {doors && mounted && (
            <li>
              <span className="font-medium text-ink">Late arrivals:</span> {doors}
            </li>
          )}
          {approval && mounted && (
            <li>
              <span className="font-medium text-ink">Approval:</span> {approval}
            </li>
          )}
          {trusted && (
            <li>
              <span className="font-medium text-ink">Good record:</span> {trusted}
            </li>
          )}
          <li>Worst case, your hold comes back on its own before its deadline.</li>
        </ul>
        {(e.receiverLabel === "host_node_demo" || e.receiverLabel === "custodial_fallback") && (
          <div className="mt-4 flex flex-wrap gap-2">
            {e.receiverLabel === "host_node_demo" && <MockLabel>receiving node operated by Vowd for this demo</MockLabel>}
            {e.receiverLabel === "custodial_fallback" && <MockLabel prefix="Custody">a kept bond passes through Vowd before reaching the host</MockLabel>}
          </div>
        )}
      </Panel>
    </article>
  );
}

function RsvpCard({ e, existing }: { e: PublicEventDto; existing: StoredTicket | null | undefined }) {
  const publicConfig = usePublicConfig();
  const router = useRouter();
  const now = useServerNow(15_000);
  const seats = seatCounter(e);
  const bond = formatBond(e.bondShannons, e.bondAsset);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [yes, setYes] = useState(false);
  const [showName, setShowName] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const invite = useInviteCode();

  const closed = e.status === "cancelled" || e.status === "completed" || e.status === "draft" || now > e.endsAt;
  const nameErr = touched && !name.trim() ? "Enter your name" : null;
  const emailErr = touched && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) ? "Enter a valid email" : null;
  const yesErr = touched && !yes ? "Please answer the question to reserve" : null;
  // Approval events take requests even when every seat is taken: the host enforces capacity.
  const request = e.approval !== null;
  // Holds open 72 hours before the start; a guest can reserve earlier and hold then.
  // Trusted-waiver events go to the hold page as usual: the waiver needs no lock (see lock-window.ts).
  const early = now < e.lockWindowOpensAt && !e.trustedWaiver;
  const opensAtText = formatDayTimeZone(e.lockWindowOpensAt, viewerTimeZone());
  const ctaLabel = request ? `Request a seat with a ${bond} hold` : seats.full ? `Join the waitlist (position ${nextWaitlistPosition(e)})` : `Reserve with a ${bond} hold`;

  const submit = async (ev: FormEvent) => {
    ev.preventDefault();
    setTouched(true);
    setError(null);
    if (!name.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim()) || !yes) return;
    setBusy(true);
    sendFunnel(e.slug, "rsvp_start");
    try {
      const key = await generateTicketKey();
      const res = await api.createRsvp(e.slug, {
        name: name.trim(),
        email: email.trim(),
        commitment: true,
        ticketPubkey: key.publicKey,
        deviceId: deviceId(),
        showFirstName: showName,
        ...(invite ? { invite } : {}),
      });
      await saveNewTicket(guestStorage(), { rsvpId: res.rsvpId, eventSlug: e.slug, eventId: e.id, ticketId: res.ticketId, rsvpSecret: res.rsvpSecret, key });
      if (res.state === "waitlisted" || early) {
        // Nothing to hold yet (waitlist, or holds not open): the ticket says what happens next.
        router.push(`/t/${res.rsvpId}`);
      } else {
        // Straight on to the passkey prompt while the tap still counts as the guest's gesture.
        markJustReserved(res.rsvpId);
        router.push(`/e/${encodeURIComponent(e.slug)}/hold/${res.rsvpId}`);
      }
    } catch (err) {
      setBusy(false);
      if (err instanceof ApiClientError && (err.status === 503 || err.code === "setup_busy")) setError("Setup is busy, try again in a few minutes.");
      else setError(err instanceof Error ? err.message : "Could not reserve. Please try again.");
    }
  };

  return (
    <Panel title={request ? "Request a seat" : "Reserve a seat"} aside={<span className="font-mono text-[12px] text-ink-3 tabular">{seats.label}</span>} bodyClassName="flex flex-col gap-5">
      <div>
        <p className="label-mono text-ink-3">Refundable bond</p>
        <p className="mt-1.5 font-mono text-[34px] font-semibold leading-none tracking-tight text-ink tabular">{bond}</p>
        {e.usdLabel && !isStablecoin(e.bondAsset) && <p className="mt-1 text-[13px] text-ink-3">{e.usdLabel} {usdNote}</p>}
        {isStablecoin(e.bondAsset) && (
          <p className="mt-1.5">
            <StablecoinLabel asset={e.bondAsset} />
          </p>
        )}
        <HeldNotCharged className="mt-3" />
      </div>

      {e.status === "cancelled" ? (
        // A cancelled event says so first, also to guests who hold a ticket for it.
        <div className="flex flex-col gap-3 border-t border-line pt-5">
          <Notice
            tone="info"
            title={e.quorum?.failedAt ? `This event did not reach ${e.quorum.min} ${e.quorum.min === 1 ? "seat" : "seats"}` : "This event was cancelled"}
          >
            Every hold was released. Nothing moved.
          </Notice>
          {existing && (
            <ButtonLink href={`/t/${existing.rsvpId}`} variant="secondary">
              View your ticket
            </ButtonLink>
          )}
        </div>
      ) : existing ? (
        <div className="flex flex-col gap-3 border-t border-line pt-5">
          <p className="text-[15px] font-medium text-ink">You already have a ticket for this event in this browser.</p>
          <ButtonLink href={`/t/${existing.rsvpId}`}>View your ticket</ButtonLink>
        </div>
      ) : closed ? (
        <div className="border-t border-line pt-5">
          <Notice tone="info" title={e.status === "draft" ? "This event is not open yet" : "This event has ended"}>
            Reservations are closed.
          </Notice>
        </div>
      ) : e.inviteOnly && invite === undefined ? (
        <div className="border-t border-line pt-5" aria-busy="true" />
      ) : e.inviteOnly && !invite ? (
        <div className="border-t border-line pt-5">
          <Notice tone="info" title="This event is invite only">
            Open the invite link the host sent you to reserve a seat.
          </Notice>
        </div>
      ) : (
        <form onSubmit={submit} noValidate className="flex flex-col gap-4 border-t border-line pt-5">
          <fieldset className="flex flex-col gap-2">
            <legend className="text-sm font-medium text-ink">{e.commitmentQuestion}</legend>
            <div className="mt-1 flex items-center gap-3">
              <button
                type="button"
                aria-pressed={yes}
                onClick={() => setYes((v) => !v)}
                className={cx(
                  "inline-flex h-9 items-center gap-2 rounded-lg border px-3.5 text-[14px] font-medium transition-colors",
                  yes ? "border-accent bg-accent text-on-accent" : "border-line-strong bg-sunken text-ink hover:border-ink-3",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cx("flex h-4 w-4 items-center justify-center rounded-[4px] border text-[11px] leading-none", yes ? "border-on-accent/60" : "border-ink-3")}
                >
                  {yes ? "✓" : ""}
                </span>
                Yes, I will
              </button>
              <span className="label-mono text-ink-3">Required</span>
            </div>
            {yesErr && <p className="text-[13px] text-kept">{yesErr}</p>}
          </fieldset>
          <Field id="rsvp-name" label="Name" autoComplete="name" value={name} onChange={(x) => setName(x.target.value)} error={nameErr} maxLength={80} />
          <Field
            id="rsvp-email"
            label="Email"
            type="email"
            autoComplete="email"
            inputMode="email"
            value={email}
            onChange={(x) => setEmail(x.target.value)}
            error={emailErr}
            hint={publicConfig?.emailDelivery === "dev_mailbox" ? "Used for this event only. Your ticket stays in this browser." : "Your ticket and the release link are sent here."}
            maxLength={200}
          />
          <Checkbox
            id="rsvp-show-name"
            label="Show my first name to other guests"
            hint="Only your first name, on this event's page, while you hold a seat."
            checked={showName}
            onChange={setShowName}
          />
          <p className="text-[12px] leading-relaxed text-ink-3">
            We use your name and email only for this event. The host sees them; the public attendance log never does. Deleted 90 days after your last event.
          </p>
          {error && <Notice tone="error">{error}</Notice>}
          {early && !seats.full && (
            <Notice tone="info" title={`Holds open ${opensAtText}`}>
              {request ? "72 hours before the start. Send your request now; hold your bond with it then." : "72 hours before the start. Reserve now; hold your seat then."}
            </Notice>
          )}
          <Button type="submit" size="lg" loading={busy} className="w-full">
            {ctaLabel}
          </Button>
          <p className="-mt-1 text-center text-[12px] text-ink-3">
            {request
              ? early
                ? "The host approves each guest. Nothing is held until holds open."
                : "The host approves each guest. One passkey prompt to hold your bond with the request."
              : seats.full
                ? "Nothing is held while you wait."
                : early
                  ? "Nothing is held until holds open."
                  : "One passkey prompt. A few minutes to set up; one tap next time."}
          </p>
        </form>
      )}

      <a
        href={paths.ics(e.slug)}
        download
        className="inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-line-strong bg-surface px-4 text-[14px] font-medium text-ink hover:border-ink-3 hover:bg-sunken"
      >
        <CalendarIcon className="h-4 w-4" />
        Add to calendar
      </a>
      <p className="text-center text-[12px] text-ink-3">
        Running an event?{" "}
        <Link href="/host" className="underline underline-offset-2 hover:text-ink">
          Host your own
        </Link>
      </p>
    </Panel>
  );
}

/** A thin, square-ended fill bar for seats and minimum-seat progress. */
function Meter({ ratio, className }: { ratio: number; className: string }) {
  return (
    <div className="mt-2 h-1.5 w-full max-w-[280px] overflow-hidden rounded-sm bg-line" aria-hidden="true">
      <div className={cx("h-full rounded-sm", className)} style={{ width: `${Math.round(Math.min(1, Math.max(0, ratio)) * 100)}%` }} />
    </div>
  );
}

function EventSkeleton() {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 lg:grid-cols-[minmax(0,1fr)_400px] lg:gap-10" role="status" aria-busy="true" aria-label="Loading event">
      <div className="flex flex-col gap-4">
        <div className="h-5 w-28 animate-pulse rounded bg-sunken" />
        <div className="h-9 w-3/4 animate-pulse rounded-lg bg-sunken" />
        <div className="h-5 w-1/2 animate-pulse rounded bg-sunken" />
        <div className="h-5 w-2/5 animate-pulse rounded bg-sunken" />
        <div className="mt-4 h-40 animate-pulse rounded-[var(--radius-card)] bg-sunken" />
      </div>
      <div className="h-[420px] animate-pulse rounded-[var(--radius-card)] bg-sunken" />
    </div>
  );
}

/**
 * The invite code from the page link (?invite=...), read after mount so the page can be static:
 * undefined until read, then the code or null.
 */
function useInviteCode(): string | null | undefined {
  return useSyncExternalStore(
    () => () => undefined,
    () => {
      const v = new URLSearchParams(window.location.search).get("invite");
      return v && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : null;
    },
    () => undefined,
  );
}
