"use client";
// H3: create or edit an event. Wall-clock times are edited in the event's own zone and sent as
// UTC; the UTC equivalent is shown under each time so there is no doubt what guests will see.
// The form is a column of numbered step cards (the event, when, seats and bond, rules, optional
// rules, after the event) with a sticky action bar at the bottom. A step's number turns into a check
// once its fields pass validation, and red while one of its errors is showing.
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Button, Checkbox, Field, Notice, cx } from "@/components/ui";
import type { HostEventDto } from "@/lib/shared/api";
import { useConsoleTitle } from "@/components/shell/host-shell";
import { ApiClientError, hostApi, type BondSuggestionDto } from "./api";
import { ErrorBlock, LoadingBlock } from "./blocks";
import {
  DEFAULT_BOND_CKB,
  DEFAULT_GRACE_MINUTES,
  LOCKED_WHEN_PUBLISHED,
  applyPrefill,
  DEMO_LIMITS,
  defaultEventForm,
  eventToForm,
  isLumaUrl,
  publishedPatch,
  sampleEventForm,
  validateEventForm,
  type EventFormState,
  type FormErrors,
  type FormField,
  type StablecoinOption,
} from "./event-form-model";
import { ASSETS } from "@/lib/shared/assets";
import { usePublicConfig } from "@/lib/client/public-config";
import { StablecoinLabel } from "@/components/guest/BondAsset";
import { RadioCards, SelectField, TextAreaField } from "./form-controls";
import { isDemoHostEmail } from "./demo-login";
import { DestinationField } from "./destinations";
import { Icon } from "./icon";
import { useHostSession } from "./session";
import { browserTimeZone, formatInZone, formatOffset, timeZoneOptions, wallTimeToUtc } from "./time";
import { useResource } from "./use-resource";
import { isMainnetSite, usdNote } from "@/lib/client/network";

export function EventForm({ eventId }: { eventId: string | null }) {
  const event = useResource(eventId ? `event:${eventId}` : null, (signal) => hostApi.getEvent(eventId ?? "", signal));
  if (eventId === null) return <NewEventForm />;
  if (event.status === "error" && !event.data) {
    return <ErrorBlock title={event.error.status === 404 ? "Event not found" : "Could not load this event"} error={event.error} onRetry={event.refresh} />;
  }
  if (!event.data) return <LoadingBlock label="Loading event" />;
  return <EventFormInner key={event.data.id} existing={event.data} initial={eventToForm(event.data)} />;
}

function NewEventForm() {
  const { host } = useHostSession();
  const [initial] = useState(() => defaultEventForm(Date.now(), browserTimeZone(), { demo: isDemoHostEmail(host.email), destinationId: host.defaultDestinationId }));
  return <EventFormInner existing={null} initial={initial} />;
}

/** Which fields each numbered step holds, for its done and error marks. */
const STEP_FIELDS: Record<number, FormField[]> = {
  1: ["title", "description", "kind", "place", "callLink"],
  2: ["timezone", "start", "end"],
  3: ["capacity", "costPerHeadCkb", "bondCkb", "bondAsset", "costBasis", "usdLabel"],
  4: ["releaseCutoff", "graceMinutes", "destinationId", "commitmentQuestion"],
  5: ["quorumMin", "quorumDecide", "doorsClose", "lateSharePct", "approvalDecide", "trustedMin"],
  6: ["offerBadges"],
};
/** Steps with required fields get a check once valid; the optional ones only ever show an error. */
const STEPS_WITH_DONE = new Set([1, 2, 3, 4]);

function EventFormInner({ existing, initial }: { existing: HostEventDto | null; initial: EventFormState }) {
  const router = useRouter();
  const { host, csrf } = useHostSession();
  const [form, setForm] = useState<EventFormState>(initial);
  const [submitted, setSubmitted] = useState(false);
  const [touched, setTouched] = useState<Set<FormField>>(() => new Set());
  const [busy, setBusy] = useState<null | "draft" | "publish" | "save">(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [now] = useState(() => Date.now());
  // The sample object last written by "Fill with a sample event"; any edit replaces the form state,
  // so the note shows only while the form is still exactly that sample.
  const [sample, setSample] = useState<EventFormState | null>(null);

  const published = existing !== null && existing.status !== "draft";
  const locked = (f: FormField) => published && LOCKED_WHEN_PUBLISHED.includes(f);
  const demo = isDemoHostEmail(host.email);
  const stablecoin = usePublicConfig()?.stablecoin ?? null;
  const result = useMemo(
    () => validateEventForm(form, { now, requireFutureStart: !published, stablecoin, ...(demo ? { demoLimits: DEMO_LIMITS } : {}) }),
    [form, now, published, demo, stablecoin],
  );
  const shown = (f: FormField) => submitted || touched.has(f);
  const errorFor = (f: FormField): string | null => (shown(f) ? (result.errors[f] ?? null) : null);
  const warningFor = (f: FormField): string | undefined => result.warnings[f];

  const set = <K extends FormField>(k: K, v: EventFormState[K]) => setForm((s) => ({ ...s, [k]: v }));
  const touch = (f: FormField) => setTouched((t) => (t.has(f) ? t : new Set(t).add(f)));
  const bind = (f: FormField) => ({ onBlur: () => touch(f), error: errorFor(f), disabled: locked(f) || busy !== null });

  useConsoleTitle(existing ? `Edit ${existing.title}` : null);

  const canPublish = host.mode !== null;
  const blocked = !canPublish && !published;
  const offerSample = existing === null && !isMainnetSite;
  const sampleShown = sample !== null && sample === form;

  const fillSample = () => {
    const next = sampleEventForm(form, Date.now(), { demo });
    setSample(next);
    setForm(next);
    setServerError(null);
  };

  const stepState = (n: number): string | undefined => {
    const fields = STEP_FIELDS[n] ?? [];
    if (fields.some((f) => shown(f) && result.errors[f])) return "is-error";
    if (STEPS_WITH_DONE.has(n) && !fields.some((f) => result.errors[f])) return "is-done";
    return undefined;
  };

  const submit = (action: "draft" | "publish" | "save") => (e?: FormEvent) => {
    e?.preventDefault();
    setSubmitted(true);
    setServerError(null);
    if (!result.input) {
      focusFirstError(result.errors);
      return;
    }
    const input = result.input;
    setBusy(action);
    const run = async (): Promise<string> => {
      if (existing) {
        await hostApi.updateEvent(existing.id, published ? publishedPatch(input) : input, csrf);
        if (action === "publish") await hostApi.publishEvent(existing.id, csrf);
        return existing.id;
      }
      const created = await hostApi.createEvent(input, csrf);
      if (action === "publish") await hostApi.publishEvent(created.id, csrf);
      return created.id;
    };
    run().then(
      (id) => router.push(`/host/events/${encodeURIComponent(id)}${action === "publish" ? "?published=1" : ""}`),
      (err: unknown) => {
        setBusy(null);
        setServerError(err instanceof ApiClientError ? err.message : "Could not save the event. Please try again.");
      },
    );
  };

  const zones = useMemo(() => timeZoneOptions(form.timezone), [form.timezone]);
  const errorCount = Object.keys(result.errors).length;
  const badgesAvailable = existing?.badgesAvailable ?? !isMainnetSite;

  return (
    <div className="wrap" style={{ maxWidth: 940 }}>
      {blocked && (
        <section className="page-banner slim">
          <div>
            <h2>Set up receiving to publish events</h2>
            <p>Choose the node that receives guests&apos; holds. You can save a draft until then.</p>
          </div>
          <Link href="/host/settings#receiving" className="btn btn-primary">
            Set up receiving
          </Link>
        </section>
      )}

      <div className="page-head">
        <span className="eyebrow">
          {existing ? (
            <Link href={`/host/events/${encodeURIComponent(existing.id)}`} className="hover:text-ink hover:underline">
              Back to the dashboard
            </Link>
          ) : (
            "New event"
          )}
        </span>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-6">
          <p className="lead max-w-[680px]">
            {existing
              ? existing.status === "published"
                ? "This event is live. Times, the bond and the hold rules are fixed while guests hold seats; use Move event on the dashboard to change the time."
                : published
                  ? "This event is closed and can no longer be edited."
                  : "Draft: guests cannot see it until you publish."
              : "Fill in four fields, or paste a Luma link to start. Guests hold a refundable amount to save a seat and get it back the moment they are checked in."}
          </p>
          {offerSample && (
            <Button type="button" variant="secondary" onClick={fillSample} disabled={busy !== null} className="shrink-0 self-start">
              <Icon name="plus" /> Fill with a sample event
            </Button>
          )}
        </div>
        {sampleShown && (
          <p role="status" className="row small muted">
            <span className="demo-chip">Sample</span>
            Filled with a sample. Change anything before you save.
          </p>
        )}
      </div>

      <form onSubmit={submit(published ? "save" : "publish")} noValidate className="flex flex-col gap-4">
        {!existing && <LumaPrefill form={form} setForm={setForm} csrf={csrf} disabled={busy !== null} />}

        <FormStep index={1} title="The event" state={stepState(1)}>
          <Field id="ev-title" label="Title" value={form.title} onChange={(e) => set("title", e.target.value)} placeholder="Fiber builders meetup" maxLength={120} {...bind("title")} />
          <TextAreaField id="ev-description" label="Description (optional)" value={form.description} onChange={(e) => set("description", e.target.value)} rows={4} {...bind("description")} />
          <RadioCards
            name="ev-kind"
            legend="Kind"
            value={form.kind}
            onChange={(v) => set("kind", v)}
            disabled={locked("kind") || busy !== null}
            options={[
              { value: "in_person", label: "In person", description: "Check in at the door with any phone." },
              { value: "online", label: "Online", description: "Check in with a rotating 6-digit code on screen." },
            ]}
          />
          {form.kind === "in_person" ? (
            <Field id="ev-place" label="Place" value={form.place} onChange={(e) => set("place", e.target.value)} placeholder="Venue name and address" {...bind("place")} />
          ) : (
            <Field
              id="ev-callLink"
              label="Call link"
              type="url"
              value={form.callLink}
              onChange={(e) => set("callLink", e.target.value)}
              placeholder="https://meet.jit.si/your-room"
              hint="Shown only on a guest's ticket after their hold is locked."
              {...bind("callLink")}
            />
          )}
        </FormStep>

        <FormStep index={2} title="When" state={stepState(2)}>
          <SelectField
            id="ev-timezone"
            label="Time zone"
            value={form.timezone}
            onChange={(e) => setForm((s) => applyPrefill(s, { timezone: e.target.value }))}
            hint="Defaults to this browser's zone. Guests see the time in their own zone and in yours."
            {...bind("timezone")}
          >
            {zones.map((z) => (
              <option key={z} value={z}>
                {z.replace(/_/g, " ")}
              </option>
            ))}
          </SelectField>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              id="ev-start"
              label="Starts"
              type="datetime-local"
              value={form.start}
              onChange={(e) => set("start", e.target.value)}
              hint={<UtcLine local={form.start} tz={form.timezone} />}
              {...bind("start")}
            />
            <Field id="ev-end" label="Ends" type="datetime-local" value={form.end} onChange={(e) => set("end", e.target.value)} hint={<UtcLine local={form.end} tz={form.timezone} />} {...bind("end")} />
          </div>
        </FormStep>

        <FormStep index={3} title="Seats and bond" state={stepState(3)} description="The bond is capped at what a no-show costs you per head, and the basis is shown to guests.">
          <BondFields
            form={form}
            set={set}
            bind={bind}
            locked={locked("bondCkb") || busy !== null}
            stablecoin={stablecoin}
            seats={
              <Field
                id="ev-capacity"
                label="Seats"
                type="number"
                inputMode="numeric"
                min={1}
                value={form.capacity}
                onChange={(e) => set("capacity", e.target.value)}
                hint={
                  Number(form.capacity) > host.liveHoldCap
                    ? `More than ${host.liveHoldCap} live holds at once may need fallback mode for this event.`
                    : "When every seat is held, new guests join the waitlist."
                }
                {...bind("capacity")}
              />
            }
          />
        </FormStep>

        <FormStep index={4} title="Rules" state={stepState(4)}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field
              id="ev-releaseCutoff"
              label="Free release until"
              type="datetime-local"
              value={form.releaseCutoff}
              onChange={(e) => set("releaseCutoff", e.target.value)}
              hint={
                warningFor("releaseCutoff") ?? (
                  <UtcLine local={form.releaseCutoff} tz={form.timezone} prefix={published ? "Can move later, not earlier, once guests hold seats." : "Guests can release for free until then."} />
                )
              }
              {...bind("releaseCutoff")}
            />
            <Field
              id="ev-grace"
              label="Grace after the end (minutes)"
              type="number"
              inputMode="numeric"
              min={15}
              value={form.graceMinutes}
              onChange={(e) => set("graceMinutes", e.target.value)}
              hint={`Default ${DEFAULT_GRACE_MINUTES}. Holds of guests who did not show are kept only after the end plus this grace.`}
              {...bind("graceMinutes")}
            />
          </div>
          <DestinationField value={form.destinationId} onChange={(v) => set("destinationId", v)} disabled={busy !== null || demo} demo={demo} published={published} />
          <Field
            id="ev-question"
            label="Commitment question"
            value={form.commitmentQuestion}
            onChange={(e) => set("commitmentQuestion", e.target.value)}
            hint="Guests answer Yes before they hold a seat."
            {...bind("commitmentQuestion")}
          />
        </FormStep>

        <FormStep index={5} title="Optional rules" state={stepState(5)} description="Off unless you turn them on. Guests see these rules before they hold a seat.">
          <RuleGroup>
            <Checkbox
              id="ev-quorumOn"
              label="Require a minimum number of seats"
              hint="If too few seats are held by the time you pick, the event is cancelled and every hold is released. Nothing moves."
              checked={form.quorumOn}
              onChange={(on) => setForm((f) => ({ ...f, quorumOn: on, quorumDecide: on && !f.quorumOn ? f.releaseCutoff : f.quorumDecide }))}
              disabled={locked("quorumOn") || busy !== null}
            />
            {form.quorumOn && (
              <RuleSettings>
                <Field
                  id="ev-quorumMin"
                  label="Minimum seats"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  value={form.quorumMin}
                  onChange={(e) => set("quorumMin", e.target.value)}
                  hint="Held seats needed for the event to go ahead."
                  {...bind("quorumMin")}
                />
                <Field
                  id="ev-quorumDecide"
                  label="Decide by"
                  type="datetime-local"
                  value={form.quorumDecide}
                  onChange={(e) => set("quorumDecide", e.target.value)}
                  hint={<UtcLine local={form.quorumDecide} tz={form.timezone} prefix="Before the start." />}
                  {...bind("quorumDecide")}
                />
              </RuleSettings>
            )}
          </RuleGroup>
          <RuleGroup>
            <Checkbox
              id="ev-doorsOn"
              label="Close the doors at a set time"
              hint="Guests who arrive later are still let in, but their hold is kept."
              checked={form.doorsOn}
              onChange={(on) => set("doorsOn", on)}
              disabled={locked("doorsOn") || busy !== null}
            />
            {form.doorsOn && (
              <RuleSettings>
                <Field
                  id="ev-doorsClose"
                  label="Doors close"
                  type="datetime-local"
                  value={form.doorsClose}
                  onChange={(e) => set("doorsClose", e.target.value)}
                  hint={<UtcLine local={form.doorsClose} tz={form.timezone} prefix="Between the start and the end." />}
                  {...bind("doorsClose")}
                />
              </RuleSettings>
            )}
            {form.doorsOn && (
              <div className="flex flex-col gap-4 border-t border-line pt-4 sm:pl-7">
                <Checkbox
                  id="ev-lateShareOn"
                  label="Keep only part of the bond from late arrivals"
                  hint="This share of a late arrival's bond is kept; the rest is released at the door. A no-show still loses the whole bond."
                  checked={form.lateShareOn}
                  onChange={(on) => set("lateShareOn", on)}
                  disabled={locked("lateShareOn") || busy !== null}
                />
                {form.lateShareOn && (
                  <RuleSettings>
                    <Field
                      id="ev-lateSharePct"
                      label="Kept from a late arrival (%)"
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={99}
                      value={form.lateSharePct}
                      onChange={(e) => set("lateSharePct", e.target.value)}
                      hint="1 to 99. Guests lock the bond as two holds: this share and the rest."
                      {...bind("lateSharePct")}
                    />
                  </RuleSettings>
                )}
              </div>
            )}
          </RuleGroup>
          <RuleGroup>
            <Checkbox
              id="ev-approvalOn"
              label="Approve each guest"
              hint="Guests send a request with their bond held. You approve or decline each one; a decline releases the hold. Requests you have not answered in time are declined for free."
              checked={form.approvalOn}
              onChange={(on) => set("approvalOn", on)}
              disabled={locked("approvalOn") || busy !== null}
            />
            {form.approvalOn && (
              <RuleSettings>
                <Field
                  id="ev-approvalDecide"
                  label="Answer requests by"
                  type="datetime-local"
                  value={form.approvalDecide}
                  onChange={(e) => set("approvalDecide", e.target.value)}
                  hint={<UtcLine local={form.approvalDecide} tz={form.timezone} prefix="No later than the start." />}
                  {...bind("approvalDecide")}
                />
              </RuleSettings>
            )}
          </RuleGroup>
          <RuleGroup>
            <Checkbox
              id="ev-trustedOn"
              label="Skip the bond for guests with a good record"
              hint="Guests whose wallet has checked in to enough Vowd events, and never had a bond kept, reserve without a hold. You only see that their bond was waived."
              checked={form.trustedOn}
              onChange={(on) => set("trustedOn", on)}
              disabled={busy !== null}
            />
            {form.trustedOn && (
              <RuleSettings>
                <Field
                  id="ev-trustedMin"
                  label="Checked-in events needed"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={20}
                  value={form.trustedMin}
                  onChange={(e) => set("trustedMin", e.target.value)}
                  hint="And no kept bond ever: no no-show, no late forfeit."
                  {...bind("trustedMin")}
                />
              </RuleSettings>
            )}
          </RuleGroup>
        </FormStep>

        <FormStep index={6} title="After the event" state={stepState(6)}>
          <RuleGroup>
            <Checkbox
              id="ev-offerBadges"
              label="Offer attendance badges"
              hint={
                badgesAvailable
                  ? "Checked-in guests can collect a badge for this event into their own wallet, if they choose to. Vowd pays for it."
                  : "Attendance badges are switched off on this site."
              }
              checked={form.offerBadges && badgesAvailable}
              onChange={(on) => set("offerBadges", on)}
              disabled={busy !== null || !badgesAvailable}
            />
          </RuleGroup>
        </FormStep>

        <div className="ov-panel z-20 -mx-1 flex flex-col gap-3 px-4 py-3 sm:sticky sm:bottom-3 sm:mx-0 sm:px-[18px] sm:shadow-[var(--ui-shadow)]">
          {serverError && (
            <Notice tone="error" title="Not saved">
              {serverError}
            </Notice>
          )}
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 text-[13px] leading-snug">
              {submitted && errorCount > 0 ? (
                <p role="alert" className="flex items-center gap-2 font-[550] text-kept">
                  <Icon name="alert" />
                  {errorCount === 1 ? "One field needs attention." : `${errorCount} fields need attention.`}
                </p>
              ) : blocked ? (
                <p className="text-ink-3">Publishing needs a receiving node. You can save a draft now.</p>
              ) : published ? (
                <p className="text-ink-3">Changes show on the event page as soon as you save.</p>
              ) : (
                <p className="text-ink-3">A draft stays private. Publish when guests can hold seats.</p>
              )}
            </div>
            <div className="form-actions flex-col-reverse items-stretch sm:flex-row sm:items-center sm:justify-end">
              {published ? (
                <Button type="submit" size="lg" loading={busy === "save"} disabled={busy !== null}>
                  Save changes
                </Button>
              ) : (
                <>
                  <Button type="button" variant="secondary" size="lg" loading={busy === "draft"} disabled={busy !== null} onClick={submit("draft")}>
                    Save as draft
                  </Button>
                  <Button type="submit" size="lg" loading={busy === "publish"} disabled={busy !== null || !canPublish}>
                    Publish
                  </Button>
                </>
              )}
            </div>
          </div>
        </div>
      </form>
    </div>
  );
}

function focusFirstError(errors: FormErrors) {
  const order: FormField[] = [
    "lumaUrl",
    "title",
    "description",
    "place",
    "callLink",
    "timezone",
    "start",
    "end",
    "capacity",
    "costPerHeadCkb",
    "bondCkb",
    "costBasis",
    "usdLabel",
    "releaseCutoff",
    "graceMinutes",
    "commitmentQuestion",
    "quorumMin",
    "quorumDecide",
    "doorsClose",
  ];
  const ids: Partial<Record<FormField, string>> = { graceMinutes: "ev-grace", commitmentQuestion: "ev-question" };
  const first = order.find((f) => errors[f]);
  if (!first) return;
  requestAnimationFrame(() => document.getElementById(ids[first] ?? `ev-${first}`)?.focus());
}

/** One numbered step card: the number (a check once valid), a title, an optional lead line and the fields. */
function FormStep({ index, title, description, state, children }: { index: number; title: string; description?: ReactNode; state?: string; children: ReactNode }) {
  return (
    <section className={cx("step", state)}>
      <span className="step-num" aria-hidden="true">
        {state === "is-done" ? <Icon name="check" /> : state === "is-error" ? "!" : String(index).padStart(2, "0")}
      </span>
      <div className="step-head">
        <h2 className="step-title">{title}</h2>
        {state === "is-error" && <span className="sr-only">(needs attention)</span>}
      </div>
      <div className="step-body min-w-0">
        {description && <p className="!text-[13.5px]">{description}</p>}
        <div className="flex min-w-0 flex-col gap-4 pt-1 text-ink">{children}</div>
      </div>
    </section>
  );
}

/** A switchable rule: the checkbox and, when it is on, its settings, in one hairline box. */
function RuleGroup({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-4 rounded-[10px] border border-line bg-surface px-3.5 py-3">{children}</div>;
}

/** The settings of a rule that is on, indented under its checkbox. */
function RuleSettings({ children }: { children: ReactNode }) {
  return <div className="grid gap-4 border-t border-line pt-4 sm:grid-cols-2 sm:pl-7">{children}</div>;
}

function UtcLine({ local, tz, prefix }: { local: string; tz: string; prefix?: string }) {
  const utc = wallTimeToUtc(local, tz);
  if (utc === null) return <>{prefix}</>;
  return (
    <>
      {prefix && <>{prefix} </>}
      <span className="tabular">
        {formatInZone(utc, "UTC")} UTC <span className="text-ink-3">({formatOffset(utc, tz)})</span>
      </span>
    </>
  );
}

function LumaPrefill({ form, setForm, csrf, disabled }: { form: EventFormState; setForm: (fn: (s: EventFormState) => EventFormState) => void; csrf: string; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const prefill = () => {
    const url = form.lumaUrl.trim();
    if (!isLumaUrl(url)) {
      setMsg({ tone: "error", text: "Use a Luma link, like https://lu.ma/your-event" });
      return;
    }
    setBusy(true);
    setMsg(null);
    hostApi.lumaPrefill(url, csrf).then(
      (p) => {
        setBusy(false);
        setForm((s) => applyPrefill({ ...s, lumaUrl: url }, p));
        const got = [p.title && "title", (p.startsAt || p.endsAt) && "time", (p.place || p.callLink) && "place"].filter(Boolean);
        setMsg({
          tone: "ok",
          text: got.length ? `Prefilled ${got.join(", ")} from Luma once. Later changes on Luma are not copied; check the details.` : "Luma did not share any details for this link. Fill in the fields below.",
        });
      },
      (err: unknown) => {
        setBusy(false);
        setMsg({ tone: "error", text: err instanceof ApiClientError ? err.message : "Could not read that Luma page." });
      },
    );
  };
  return (
    <section className="ov-panel">
      <div className="panel-head">
        <h2 className="panel-title">Start from Luma (optional)</h2>
        <span className="pill tone-neutral">One-time copy</span>
      </div>
      <div className="panel-body flex flex-col gap-3">
        <p className="panel-sub max-w-[680px]">We read the public page once for the title, time and place. To see Luma registrations next to bonded seats, link the event on its dashboard.</p>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
          <Field
            id="ev-lumaUrl"
            label="Luma event link"
            type="url"
            placeholder="https://lu.ma/your-event"
            value={form.lumaUrl}
            onChange={(e) => setForm((s) => ({ ...s, lumaUrl: e.target.value }))}
            className="min-w-0 flex-1"
            disabled={disabled}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                prefill();
              }
            }}
          />
          <Button type="button" variant="secondary" loading={busy} disabled={disabled} onClick={prefill} className="min-h-10">
            Prefill
          </Button>
        </div>
        {msg && (
          <p role={msg.tone === "error" ? "alert" : "status"} className={cx("text-[12.5px]", msg.tone === "error" ? "font-[550] text-kept" : "text-released")}>
            {msg.text}
          </p>
        )}
      </div>
    </section>
  );
}

function BondFields({
  form,
  set,
  bind,
  locked,
  stablecoin,
  seats,
}: {
  form: EventFormState;
  set: <K extends FormField>(k: K, v: EventFormState[K]) => void;
  bind: (f: FormField) => { onBlur: () => void; error: string | null; disabled: boolean };
  locked: boolean;
  stablecoin: StablecoinOption | null;
  seats: ReactNode;
}) {
  const asset = form.bondAsset ?? "ckb";
  const stable = asset !== "ckb";
  const symbol = ASSETS[asset].symbol;
  // A stablecoin bond has a stable value, so the CKB cost-per-head suggestion does not apply.
  const cost = stable ? "" : form.costPerHeadCkb.trim();
  const costNum = Number(cost);
  const costKey = cost && Number.isFinite(costNum) && costNum > 0 ? cost : null;
  const [debouncedKey, setDebouncedKey] = useState<string | null>(costKey);
  useEffect(() => {
    const t = setTimeout(() => setDebouncedKey(costKey), 400);
    return () => clearTimeout(t);
  }, [costKey]);
  const suggestion = useResource<BondSuggestionDto>(debouncedKey ? `bond:${debouncedKey}` : null, (signal) => hostApi.bondSuggestion(Number(debouncedKey), signal));
  const s = suggestion.status === "ok" ? suggestion.data : null;

  const apply = (sug: BondSuggestionDto) => {
    set("bondCkb", String(sug.suggestedCkb));
    if (sug.costBasis && !form.costBasis.trim()) set("costBasis", sug.costBasis);
    if (sug.usdLabel && !form.usdLabel.trim()) set("usdLabel", sug.usdLabel);
  };

  return (
    <div className="flex flex-col gap-4">
      {(stablecoin || stable) && (
        <div className="flex flex-col gap-2">
          <RadioCards
            name="ev-bondAsset"
            legend="Bond paid in"
            value={asset}
            onChange={(v) => {
              set("bondAsset", v);
              if (v !== asset) set("bondCkb", v === "ckb" ? String(DEFAULT_BOND_CKB) : String(Math.min(5, stablecoin?.maxBond ?? 5)));
            }}
            disabled={locked}
            options={[
              { value: "ckb", label: "CKB", description: "The bond's value moves with the CKB price." },
              ...(stablecoin
                ? [{ value: stablecoin.id, label: stablecoin.symbol, description: `A stable dollar value. Up to ${stablecoin.maxBond} ${stablecoin.symbol} per guest.` }]
                : stable
                  ? [{ value: asset, label: symbol, description: "Stable dollar value." }]
                  : []),
            ]}
          />
          {stable && <StablecoinLabel asset={asset} />}
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-2">
        {seats}
        <Field
          id="ev-bondCkb"
          label={`Bond per guest (${symbol})`}
          type="text"
          inputMode="decimal"
          value={form.bondCkb}
          onChange={(e) => set("bondCkb", e.target.value)}
          hint="Refundable: released at check-in, kept only if the guest does not show."
          {...bind("bondCkb")}
          disabled={locked}
        />
      </div>
      {!stable && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            id="ev-costPerHeadCkb"
            label="Your cost per guest (CKB, optional)"
            type="text"
            inputMode="decimal"
            placeholder="For example 150"
            value={form.costPerHeadCkb}
            onChange={(e) => set("costPerHeadCkb", e.target.value)}
            hint="Food, drinks, venue per head. Used to suggest a fair bond."
            {...bind("costPerHeadCkb")}
            disabled={locked}
          />
          {debouncedKey && !locked && (
            <div aria-live="polite" className="self-start rounded-[10px] border border-line bg-sunken px-3.5 py-3 text-[13.5px] sm:mt-[26px]">
              {suggestion.status === "loading" && <span className="text-ink-3">Working out a suggestion...</span>}
              {suggestion.status === "error" && <span className="text-kept">Could not get a suggestion: {suggestion.error.message}</span>}
              {s && (
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                  <div className="min-w-0">
                    <p className="text-ink">
                      Suggested bond: <span className="tabular font-semibold">{s.suggestedCkb} CKB</span>
                      {s.usdLabel && <span className="text-ink-3"> {s.usdLabel} {usdNote}</span>}
                    </p>
                    {(s.note ?? s.costBasis) && <p className="mt-0.5 text-[12.5px] text-ink-3">{s.note ?? s.costBasis}</p>}
                  </div>
                  {String(s.suggestedCkb) !== form.bondCkb.trim() && (
                    <Button type="button" size="sm" variant="secondary" onClick={() => apply(s)} className="shrink-0">
                      Use {s.suggestedCkb} CKB
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      <div className="grid gap-4 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <Field
          id="ev-costBasis"
          label="Cost basis shown to guests"
          placeholder="Pizza and drinks, about 12 USD a head"
          value={form.costBasis}
          onChange={(e) => set("costBasis", e.target.value)}
          {...bind("costBasis")}
        />
        <Field
          id="ev-usdLabel"
          label="USD label (optional)"
          placeholder="about $1"
          value={form.usdLabel}
          onChange={(e) => set("usdLabel", e.target.value)}
          hint={stable ? `Optional: ${symbol} already has a dollar value.` : usdNote}
          {...bind("usdLabel")}
        />
      </div>
    </div>
  );
}
