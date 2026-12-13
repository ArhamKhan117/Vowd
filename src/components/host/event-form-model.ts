// The create/edit event form as plain data: defaults, validation and the mapping to EventInput.
// Pure (the clock is passed in) so the rules are unit tested without a browser.
import type { EventInput, HostEventDto } from "@/lib/shared/api";
import { ASSETS, amountString, type AssetId } from "@/lib/shared/assets";
import type { EventKind, HoldProfile } from "@/lib/shared/domain";
import { LOCK_WINDOW_LEAD_MS, MAX_EVENT_DURATION_MS } from "@/lib/shared/timing";
import { DAY_MS, HOUR_MS, MINUTE_MS, SHANNONS_PER_CKB } from "@/lib/shared/units";
import { isValidTimeZone, utcToWallTime, wallTimeToUtc } from "./time";

export const DEFAULT_COMMITMENT_QUESTION = "If your plans change, will you release your seat?";
export const DEFAULT_GRACE_MINUTES = 60;
export const DEFAULT_BOND_CKB = 100;
/** A guest's 500 CKB channel leaves about 400 CKB spendable, so a larger hold could never lock. */
export const MAX_BOND_CKB = 400;
export const MIN_BOND_CKB = 1;
export const MAX_CAPACITY = 500;
export const MIN_GRACE_MINUTES = 15;
export const MAX_GRACE_MINUTES = 24 * 60;

export interface EventFormState {
  lumaUrl: string;
  title: string;
  description: string;
  kind: EventKind;
  place: string;
  callLink: string;
  timezone: string;
  /** Wall-clock times in `timezone`, "YYYY-MM-DDTHH:mm". */
  start: string;
  end: string;
  releaseCutoff: string;
  capacity: string;
  costPerHeadCkb: string;
  /** The bond in whole units of bondAsset. */
  bondCkb: string;
  /** What the bond is paid in (absent: CKB). */
  bondAsset?: AssetId;
  costBasis: string;
  usdLabel: string;
  graceMinutes: string;
  forfeitDestination: "host" | "charity";
  /** Where kept bonds go: one of the host's destinations, or "" for the host's own receiving node. */
  destinationId: string;
  holdProfile: HoldProfile;
  commitmentQuestion: string;
  /** Minimum seats: off unless turned on. */
  quorumOn: boolean;
  quorumMin: string;
  /** Wall-clock decision time in `timezone`; prefilled with the free release time. */
  quorumDecide: string;
  /** Doors close: off unless turned on. */
  doorsOn: boolean;
  doorsClose: string;
  /** Approve each guest: off unless turned on. Requests are declined if unanswered by approvalDecide. */
  approvalOn: boolean;
  approvalDecide: string;
  /** Skip the bond for guests with a good record (at least trustedMin checked-in events, nothing kept). */
  trustedOn: boolean;
  trustedMin: string;
  /** Partial forfeit (needs doors close): only this percent of a late arrival's bond is kept. */
  lateShareOn: boolean;
  lateSharePct: string;
  /** Checked-in guests may collect an attendance badge (on by default). */
  offerBadges: boolean;
}

export type FormField = keyof EventFormState;
export type FormErrors = Partial<Record<FormField, string>>;

/**
 * Fields that cannot change once guests may hold seats (a published event). Mirrors the server:
 * these terms freeze once guests hold seats, and times change through Move.
 */
export const LOCKED_WHEN_PUBLISHED: readonly FormField[] = [
  "start",
  "end",
  "timezone",
  "bondCkb",
  "bondAsset",
  "costPerHeadCkb",
  "graceMinutes",
  "holdProfile",
  "forfeitDestination",
  "kind",
  "quorumOn",
  "quorumMin",
  "quorumDecide",
  "doorsOn",
  "doorsClose",
  "approvalOn",
  "lateShareOn",
  "lateSharePct",
];

/** Requests are decided two hours before the start unless the host picks another time. */
export const DEFAULT_APPROVAL_LEAD_MS = 2 * HOUR_MS;
export const DEFAULT_LATE_SHARE_PCT = 50;

/** Doors close half an hour after the start unless the host picks another time. */
export const DEFAULT_DOORS_AFTER_START_MS = 30 * MINUTE_MS;

export function defaultEventForm(now: number, timezone: string, opts: { demo?: boolean; destinationId?: string | null } = {}): EventFormState {
  // Three days out at 18:00 local, two hours long, free release until a day before.
  const day = utcToWallTime(now + 3 * DAY_MS, timezone).slice(0, 10);
  const startUtc = wallTimeToUtc(`${day}T18:00`, timezone) ?? now + 3 * DAY_MS;
  return {
    lumaUrl: "",
    title: "",
    description: "",
    kind: "in_person",
    place: "",
    callLink: "",
    timezone,
    start: utcToWallTime(startUtc, timezone),
    end: utcToWallTime(startUtc + 2 * HOUR_MS, timezone),
    releaseCutoff: utcToWallTime(startUtc - DAY_MS, timezone),
    capacity: opts.demo ? String(DEMO_LIMITS.capacity) : "30",
    costPerHeadCkb: "",
    bondCkb: String(DEFAULT_BOND_CKB),
    costBasis: "",
    usdLabel: "",
    graceMinutes: String(DEFAULT_GRACE_MINUTES),
    forfeitDestination: "host",
    destinationId: opts.demo ? "" : (opts.destinationId ?? ""),
    holdProfile: "standard",
    commitmentQuestion: DEFAULT_COMMITMENT_QUESTION,
    quorumOn: false,
    quorumMin: "",
    quorumDecide: utcToWallTime(startUtc - DAY_MS, timezone),
    doorsOn: false,
    doorsClose: utcToWallTime(startUtc + DEFAULT_DOORS_AFTER_START_MS, timezone),
    approvalOn: false,
    approvalDecide: utcToWallTime(startUtc - DEFAULT_APPROVAL_LEAD_MS, timezone),
    trustedOn: false,
    trustedMin: "2",
    lateShareOn: false,
    lateSharePct: String(DEFAULT_LATE_SHARE_PCT),
    offerBadges: true,
  };
}

/** Shannons (decimal string) -> plain CKB number string without grouping, e.g. "100" or "12.5". */
export function shannonsToPlainCkb(shannons: string): string {
  let v: bigint;
  try {
    v = BigInt(shannons);
  } catch {
    return "";
  }
  const whole = v / SHANNONS_PER_CKB;
  const frac = (v % SHANNONS_PER_CKB).toString().padStart(8, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

export function eventToForm(ev: HostEventDto): EventFormState {
  const tz = isValidTimeZone(ev.timezone) ? ev.timezone : "UTC";
  return {
    lumaUrl: ev.lumaUrl ?? "",
    title: ev.title,
    description: ev.description ?? "",
    kind: ev.kind,
    place: ev.place ?? "",
    callLink: ev.callLink ?? "",
    timezone: tz,
    start: utcToWallTime(ev.startsAt, tz),
    end: utcToWallTime(ev.endsAt, tz),
    releaseCutoff: utcToWallTime(ev.releaseCutoffAt, tz),
    capacity: String(ev.capacity),
    costPerHeadCkb: "",
    bondCkb: ev.bondAsset && ev.bondAsset !== "ckb" ? amountString(ASSETS[ev.bondAsset], ev.bondShannons).replace(/,/g, "") : shannonsToPlainCkb(ev.bondShannons),
    bondAsset: ev.bondAsset ?? "ckb",
    costBasis: ev.costBasis ?? "",
    usdLabel: ev.usdLabel ?? "",
    graceMinutes: String(ev.graceMinutes),
    forfeitDestination: ev.forfeitDestination ?? "host",
    destinationId: ev.destinationId ?? "",
    holdProfile: ev.holdProfile,
    commitmentQuestion: ev.commitmentQuestion || DEFAULT_COMMITMENT_QUESTION,
    quorumOn: ev.quorum !== null,
    quorumMin: ev.quorum ? String(ev.quorum.min) : "",
    quorumDecide: utcToWallTime(ev.quorum?.decideAt ?? ev.releaseCutoffAt, tz),
    doorsOn: ev.doorsCloseAt !== null,
    doorsClose: utcToWallTime(ev.doorsCloseAt ?? ev.startsAt + DEFAULT_DOORS_AFTER_START_MS, tz),
    approvalOn: ev.approval !== null,
    approvalDecide: utcToWallTime(ev.approval?.decideAt ?? ev.startsAt - DEFAULT_APPROVAL_LEAD_MS, tz),
    trustedOn: ev.trustedWaiver !== null,
    trustedMin: String(ev.trustedWaiver?.minCheckins ?? 2),
    lateShareOn: ev.lateShare !== null,
    lateSharePct: String(ev.lateShare?.pct ?? DEFAULT_LATE_SHARE_PCT),
    offerBadges: ev.offerBadges ?? true,
  };
}

function isHttpUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

/** Luma links Vowd will read: https on lu.ma or luma.com, nothing else. */
export function isLumaUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol === "https:" && (u.hostname === "lu.ma" || u.hostname === "luma.com") && !u.username && !u.password && !u.port;
  } catch {
    return false;
  }
}

const CKB_RE = /^\d+(\.\d{1,8})?$/;

export interface ValidateOptions {
  now: number;
  /** New events (and drafts) must start in the future. */
  requireFutureStart: boolean;
  /** Demo host accounts share Vowd's demo node: small events only (mirrors the server). */
  demoLimits?: { capacity: number; bondCkb: number };
  /** The stablecoin this deployment offers, with its largest bond (a guest's stablecoin channel). */
  stablecoin?: StablecoinOption | null;
}

export interface StablecoinOption {
  id: AssetId;
  symbol: string;
  decimals: number;
  maxBond: number;
}

/** Same limits the server applies to demo host accounts. */
export const DEMO_LIMITS = { capacity: 20, bondCkb: 100 };

export interface ValidationResult {
  errors: FormErrors;
  /** Non-blocking advice, keyed like errors. */
  warnings: FormErrors;
  input: EventInput | null;
}

export function validateEventForm(s: EventFormState, opts: ValidateOptions): ValidationResult {
  const errors: FormErrors = {};
  const warnings: FormErrors = {};

  const title = s.title.trim();
  if (!title) errors.title = "Give the event a title.";
  else if (title.length > 120) errors.title = "Keep the title under 120 characters.";
  if (s.description.length > 4000) errors.description = "Keep the description under 4,000 characters.";

  const lumaUrl = s.lumaUrl.trim();
  if (lumaUrl && !isLumaUrl(lumaUrl)) errors.lumaUrl = "Use a Luma link, like https://lu.ma/your-event";

  const tzOk = isValidTimeZone(s.timezone);
  if (!tzOk) errors.timezone = "Pick a time zone from the list.";

  const startsAt = tzOk ? wallTimeToUtc(s.start, s.timezone) : null;
  const endsAt = tzOk ? wallTimeToUtc(s.end, s.timezone) : null;
  const cutoffAt = tzOk ? wallTimeToUtc(s.releaseCutoff, s.timezone) : null;
  if (startsAt === null) errors.start = "Enter a start date and time.";
  else if (opts.requireFutureStart && startsAt <= opts.now) errors.start = "The start time has already passed.";
  if (endsAt === null) errors.end = "Enter an end date and time.";
  else if (startsAt !== null && endsAt <= startsAt) errors.end = "The event must end after it starts.";
  else if (startsAt !== null && endsAt - startsAt > MAX_EVENT_DURATION_MS) errors.end = "Events can last up to 24 hours.";
  if (cutoffAt === null) errors.releaseCutoff = "Enter the release cutoff.";
  else if (startsAt !== null && cutoffAt > startsAt) errors.releaseCutoff = "The release cutoff must be at or before the start.";
  else if (opts.requireFutureStart && cutoffAt < opts.now - MINUTE_MS) {
    warnings.releaseCutoff = "This cutoff has already passed, so guests cannot release for free.";
  }

  const place = s.place.trim();
  const callLink = s.callLink.trim();
  if (s.kind === "in_person") {
    if (!place) errors.place = "Add the address or venue name.";
    else if (place.length > 300) errors.place = "Keep the place under 300 characters.";
  } else if (!callLink) errors.callLink = "Add the call link (Google Meet, Jitsi, Zoom).";
  else if (!isHttpUrl(callLink)) errors.callLink = "Use a full link starting with https://";

  const capacity = Number(s.capacity);
  if (!/^\d+$/.test(s.capacity.trim()) || !Number.isInteger(capacity) || capacity < 1) errors.capacity = "Enter a whole number of seats, at least 1.";
  else if (capacity > MAX_CAPACITY) errors.capacity = `Up to ${MAX_CAPACITY} seats per event for now.`;
  else if (opts.demoLimits && capacity > opts.demoLimits.capacity) errors.capacity = `Demo host accounts can run events of up to ${opts.demoLimits.capacity} seats.`;

  const bondRaw = s.bondCkb.trim();
  const bond = Number(bondRaw);
  const costPerHead = s.costPerHeadCkb.trim() ? Number(s.costPerHeadCkb) : null;
  const stable = s.bondAsset && s.bondAsset !== "ckb" ? s.bondAsset : null;
  if (stable) {
    // A stablecoin bond: its own decimals, at most what a guest's stablecoin channel holds.
    const opt = opts.stablecoin && opts.stablecoin.id === stable ? opts.stablecoin : null;
    const sym = ASSETS[stable].symbol;
    const decimals = ASSETS[stable].decimals;
    if (!opt) errors.bondCkb = `${sym} bonds are not available here. Choose CKB.`;
    else if (!new RegExp(`^\\d+(\\.\\d{1,${decimals}})?$`).test(bondRaw)) errors.bondCkb = `Enter the bond in ${sym}, for example 5.`;
    else if (bond < MIN_BOND_CKB) errors.bondCkb = `The bond must be at least ${MIN_BOND_CKB} ${sym}.`;
    else if (bond > opt.maxBond) errors.bondCkb = `A guest's ${sym} channel holds ${opt.maxBond} ${sym}, so keep the bond at ${opt.maxBond} ${sym} or less.`;
  } else if (!CKB_RE.test(bondRaw)) errors.bondCkb = "Enter the bond in CKB, for example 100.";
  else if (bond < MIN_BOND_CKB) errors.bondCkb = `The bond must be at least ${MIN_BOND_CKB} CKB.`;
  else if (bond > MAX_BOND_CKB) errors.bondCkb = `A guest's channel holds about ${MAX_BOND_CKB} CKB, so keep the bond at ${MAX_BOND_CKB} CKB or less.`;
  else if (opts.demoLimits && bond > opts.demoLimits.bondCkb) errors.bondCkb = `Demo host accounts can use a bond of up to ${opts.demoLimits.bondCkb} CKB.`;
  else if (costPerHead !== null && Number.isFinite(costPerHead) && costPerHead > 0 && bond > costPerHead) {
    errors.bondCkb = `Keep the bond at or below your cost per head (${costPerHead} CKB).`;
  }
  if (s.costPerHeadCkb.trim() && (!CKB_RE.test(s.costPerHeadCkb.trim()) || Number(s.costPerHeadCkb) <= 0)) {
    errors.costPerHeadCkb = "Enter your cost per guest in CKB.";
  }
  if (s.costBasis.length > 200) errors.costBasis = "Keep the cost basis under 200 characters.";
  if (s.usdLabel.length > 40) errors.usdLabel = 'Keep the label short, for example "about $1".';

  const grace = Number(s.graceMinutes);
  if (!/^\d+$/.test(s.graceMinutes.trim()) || grace < MIN_GRACE_MINUTES || grace > MAX_GRACE_MINUTES) {
    errors.graceMinutes = `Use ${MIN_GRACE_MINUTES} to ${MAX_GRACE_MINUTES} minutes.`;
  }

  const question = s.commitmentQuestion.trim();
  if (!question) errors.commitmentQuestion = "Ask guests one question before they hold a seat.";
  else if (question.length > 200) errors.commitmentQuestion = "Keep the question under 200 characters.";


  // Optional rules. Both mirror the server and apply to the standard profile only.
  let quorumMin: number | null = null;
  let quorumDecideAt: number | null = null;
  if (s.quorumOn) {
    const min = Number(s.quorumMin);
    if (s.holdProfile !== "standard") errors.quorumMin = "A minimum number of seats works with the standard profile only.";
    else if (!/^\d+$/.test(s.quorumMin.trim()) || min < 1) errors.quorumMin = "Enter a whole number of seats, at least 1.";
    else if (!errors.capacity && min > capacity) errors.quorumMin = "The minimum cannot be more than the seats.";
    else quorumMin = min;
    const decide = tzOk ? wallTimeToUtc(s.quorumDecide, s.timezone) : null;
    if (decide === null) errors.quorumDecide = "Enter when to decide.";
    else if (startsAt !== null && decide >= startsAt) errors.quorumDecide = "Decide before the event starts.";
    else if (opts.requireFutureStart && decide <= opts.now) errors.quorumDecide = "This time has already passed.";
    else if (startsAt !== null && decide <= startsAt - LOCK_WINDOW_LEAD_MS) errors.quorumDecide = "Decide within the 72 hours before the start, when guests can hold seats.";
    else quorumDecideAt = decide;
  }
  let doorsCloseAt: number | null = null;
  if (s.doorsOn) {
    const doors = tzOk ? wallTimeToUtc(s.doorsClose, s.timezone) : null;
    if (s.holdProfile !== "standard") errors.doorsClose = "Doors close works with the standard profile only.";
    else if (doors === null) errors.doorsClose = "Enter when the doors close.";
    else if (startsAt !== null && endsAt !== null && (doors < startsAt || doors >= endsAt)) errors.doorsClose = "Pick a time between the start and the end.";
    else doorsCloseAt = doors;
  }
  let approvalDecideAt: number | null = null;
  if (s.approvalOn) {
    const decide = tzOk ? wallTimeToUtc(s.approvalDecide, s.timezone) : null;
    if (s.holdProfile !== "standard") errors.approvalDecide = "Approving each guest works with the standard profile only.";
    else if (decide === null) errors.approvalDecide = "Enter when to decide on requests.";
    else if (startsAt !== null && decide > startsAt) errors.approvalDecide = "Decide no later than the start.";
    else if (opts.requireFutureStart && decide <= opts.now) errors.approvalDecide = "This time has already passed.";
    else if (startsAt !== null && decide <= startsAt - LOCK_WINDOW_LEAD_MS) errors.approvalDecide = "Decide within the 72 hours before the start, when guests can hold their bond.";
    else approvalDecideAt = decide;
  }
  let trustedMinCheckins = 2;
  if (s.trustedOn) {
    const n = Number(s.trustedMin);
    if (s.holdProfile !== "standard") errors.trustedMin = "Skipping the bond works with the standard profile only.";
    else if (!/^\d+$/.test(s.trustedMin.trim()) || n < 1 || n > 20) errors.trustedMin = "Use 1 to 20 checked-in events.";
    else trustedMinCheckins = n;
  }
  let lateSharePct: number | null = null;
  if (s.lateShareOn) {
    const pct = Number(s.lateSharePct);
    if (!s.doorsOn) errors.lateSharePct = "Close the doors at a set time first.";
    else if (!/^\d+$/.test(s.lateSharePct.trim()) || pct < 1 || pct > 99) errors.lateSharePct = "Use a whole percent from 1 to 99.";
    else lateSharePct = pct;
  }

  if (Object.keys(errors).length > 0 || startsAt === null || endsAt === null || cutoffAt === null) {
    return { errors, warnings, input: null };
  }

  const input: EventInput = {
    title,
    description: s.description.trim(),
    startsAt,
    endsAt,
    timezone: s.timezone,
    kind: s.kind,
    place: s.kind === "in_person" ? place : "",
    callLink: s.kind === "online" ? callLink : "",
    capacity,
    bondCkb: bond,
    // Always sent, so switching a draft back to CKB is saved.
    bondAsset: stable ?? "ckb",
    usdLabel: s.usdLabel.trim(),
    costBasis: s.costBasis.trim(),
    releaseCutoffAt: cutoffAt,
    graceMinutes: grace,
    lumaUrl,
    forfeitDestination: "host",
    destinationId: s.destinationId || null,
    // Hosts run standard events; an operator's demo event keeps its profile (omitted means unchanged).
    ...(s.holdProfile === "standard" ? { holdProfile: "standard" as const } : {}),
    commitmentQuestion: question,
    quorumMin,
    quorumDecideAt,
    doorsCloseAt,
    approvalRequired: s.approvalOn,
    approvalDecideAt,
    trustedWaiver: s.trustedOn,
    trustedMinCheckins,
    lateSharePct,
    offerBadges: s.offerBadges,
  };
  return { errors, warnings, input };
}

/** For a published event only the fields that do not affect live holds are sent. */
export function publishedPatch(input: EventInput): Partial<EventInput> {
  const { title, description, place, callLink, capacity, usdLabel, costBasis, releaseCutoffAt, graceMinutes, lumaUrl, commitmentQuestion, destinationId, offerBadges } = input;
  // The decision time on requests and the bond waiver can change on a live event.
  const { approvalDecideAt, trustedWaiver, trustedMinCheckins } = input;
  const terms = { ...(input.approvalRequired ? { approvalDecideAt } : {}), trustedWaiver, trustedMinCheckins };
  // The destination can change on a live event while no hold is live (the server enforces it).
  return { title, description, place, callLink, capacity, usdLabel, costBasis, releaseCutoffAt, graceMinutes, lumaUrl, commitmentQuestion, destinationId, offerBadges, ...terms };
}

/** Applies a Luma prefill on top of the form, converting times into the form's zone. */
export function applyPrefill(
  s: EventFormState,
  p: { title?: string; description?: string; startsAt?: number; endsAt?: number; timezone?: string; place?: string; kind?: EventKind; callLink?: string },
): EventFormState {
  const tz = p.timezone && isValidTimeZone(p.timezone) ? p.timezone : s.timezone;
  const next: EventFormState = { ...s, timezone: tz };
  if (p.title) next.title = p.title;
  if (p.description) next.description = p.description;
  if (p.kind) next.kind = p.kind;
  if (p.place) next.place = p.place;
  if (p.callLink) next.callLink = p.callLink;
  if (typeof p.startsAt === "number") {
    next.start = utcToWallTime(p.startsAt, tz);
    next.releaseCutoff = utcToWallTime(p.startsAt - DAY_MS, tz);
    next.quorumDecide = next.releaseCutoff;
    next.doorsClose = utcToWallTime(p.startsAt + DEFAULT_DOORS_AFTER_START_MS, tz);
    next.approvalDecide = utcToWallTime(p.startsAt - DEFAULT_APPROVAL_LEAD_MS, tz);
  } else if (tz !== s.timezone) {
    // Keep the same instants when only the zone changes.
    for (const k of ["start", "releaseCutoff", "quorumDecide", "doorsClose", "approvalDecide"] as const) {
      const at = wallTimeToUtc(s[k], s.timezone);
      if (at !== null) next[k] = utcToWallTime(at, tz);
    }
  }
  if (typeof p.endsAt === "number") next.end = utcToWallTime(p.endsAt, tz);
  else if (tz !== s.timezone) {
    const en = wallTimeToUtc(s.end, s.timezone);
    if (en !== null) next.end = utcToWallTime(en, tz);
  }
  return next;
}

/** What the sample fill writes into the form (testnet create page only). Plain and generic on purpose. */
export const SAMPLE_EVENT = {
  title: "Fiber builders meetup",
  description: "Two short talks, then an hour of building together. Bring a laptop; drinks and snacks are on the table.",
  place: "Community hall, room 2",
  capacity: 30,
  bondCkb: 100,
  graceMinutes: 30,
};

/**
 * Fills the main fields with a sample event: next week at 18:00 in the form's zone, three hours
 * long, free release until two hours before. Demo host accounts keep their seat limit. Rule
 * switches and the destination stay as the host set them.
 */
export function sampleEventForm(s: EventFormState, now: number, opts: { demo?: boolean } = {}): EventFormState {
  const tz = s.timezone;
  const day = utcToWallTime(now + 7 * DAY_MS, tz).slice(0, 10);
  const startUtc = wallTimeToUtc(`${day}T18:00`, tz) ?? now + 7 * DAY_MS;
  const next = applyPrefill(s, {
    title: SAMPLE_EVENT.title,
    description: SAMPLE_EVENT.description,
    kind: "in_person",
    place: SAMPLE_EVENT.place,
    startsAt: startUtc,
    endsAt: startUtc + 3 * HOUR_MS,
  });
  const releaseCutoff = utcToWallTime(startUtc - 2 * HOUR_MS, tz);
  const capacity = opts.demo ? Math.min(SAMPLE_EVENT.capacity, DEMO_LIMITS.capacity) : SAMPLE_EVENT.capacity;
  return {
    ...next,
    lumaUrl: "",
    callLink: "",
    releaseCutoff,
    quorumDecide: releaseCutoff,
    capacity: String(capacity),
    bondAsset: "ckb",
    bondCkb: String(SAMPLE_EVENT.bondCkb),
    graceMinutes: String(SAMPLE_EVENT.graceMinutes),
  };
}
