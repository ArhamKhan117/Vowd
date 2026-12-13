// Host-side event lifecycle: create, edit, publish, cancel, move, confirm it took place, waive a
// late release. Hold transitions always go through services/holds.ts; this module only decides
// which holds to release and tells the guests.
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { EventInput, HostEventDto } from "@/lib/shared/api";
import type { CancelReason, RsvpState } from "@/lib/shared/domain";
import { GUARD_MARGIN_MS, MAX_EVENT_DURATION_MS, RECEIVER_FAILBACK_MS, lockWindowOpensAt } from "@/lib/shared/timing";
import { HOUR_MS, MINUTE_MS, ckbToShannons } from "@/lib/shared/units";
import { audit, type Actor } from "../audit";
import type { Config } from "../config";
import type { Ctx } from "../context";
import { randomId } from "../crypto";
import { tx, type DB } from "../db";
import type { EventRow, HoldRow, HostRow, RsvpRow } from "../db/rows";
import { HttpError } from "../http";
import { LIVE_HOLD_STATES, requestCancel } from "./holds";
import { refreshHubChannel } from "./host-nodes";
import { badgesEnabled, setOfferBadges } from "./badges";
import { activeDestinations, checkEventDestination, keptBondGoesTo, requireReadyDestination, setEventDestination } from "./destinations";
import { guestsPreview } from "./guest-names";
import { eventPageUrl, formatEventTime, mailTemplates, publicBase, queueEmail } from "./mail";
import { checkExtraRules, quorumDto, type ExtraRulesInput } from "./quorum";
import { approvalDecideAfterMove, termsDto, termsForCreate, termsForUpdate, termsToInput } from "./terms";
import { seatsTaken, waitlistCount } from "./waitlist";
import { assertEventWithinLimits, newInviteCode } from "./network-limits";
import { assertStablecoinRoute, eventAsset, stablecoinBondUnits, stablecoinEventFields } from "./stablecoin";
import { amountNumber } from "@/lib/shared/assets";

// ---------- validation ----------

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function isHttpUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

export function isLumaUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol === "https:" && (u.hostname === "lu.ma" || u.hostname === "luma.com") && !u.username && !u.password && !u.port;
  } catch {
    return false;
  }
}

const optionalText = (max: number) => z.string().trim().max(max).optional();

export const eventInputSchema = z.object({
  title: z.string().trim().min(1, "Add a title").max(120),
  description: optionalText(4000),
  startsAt: z.number().int().positive(),
  endsAt: z.number().int().positive(),
  timezone: z.string().trim().min(1).max(64).refine(isTimeZone, "Unknown time zone"),
  kind: z.enum(["in_person", "online"]),
  place: optionalText(300),
  callLink: z
    .string()
    .trim()
    .max(500)
    .refine((v) => v === "" || isHttpUrl(v), "The call link must be an http or https address")
    .optional(),
  capacity: z.number().int().min(1, "At least 1 seat").max(500, "At most 500 seats"),
  bondCkb: z
    .number()
    .min(1, "The bond is at least 1 CKB")
    .max(1000, "The bond is at most 1,000 CKB")
    .refine((v) => Math.abs(v * 1e8 - Math.round(v * 1e8)) < 1e-6, "At most 8 decimal places"),
  /** What the bond is paid in; bondCkb is then the amount in whole units of this asset. Absent: CKB. */
  bondAsset: z.enum(["ckb", "rusd", "vusd", "usdi"]).optional(),
  usdLabel: optionalText(40),
  costBasis: optionalText(300),
  releaseCutoffAt: z.number().int().positive(),
  graceMinutes: z.number().int().min(0).max(240),
  lumaUrl: z
    .string()
    .trim()
    .max(500)
    .refine((v) => v === "" || isLumaUrl(v), "Only lu.ma or luma.com links")
    .optional(),
  forfeitDestination: z.enum(["host", "charity"]).optional(),
  /** One of the host's destinations, or null for the host's own node; absent means the host's default. */
  destinationId: z.string().trim().min(1).max(64).nullable().optional(),
  // Hosts run standard events only. judge_sandbox is Vowd's own standing judge event
  // (services/judge.ts): its venue code is public and its holds are never kept. expiry_demo is an
  // operator demonstration of the deadline guard (markExpiryDemo), testnet only.
  holdProfile: z.enum(["standard"]).optional(),
  commitmentQuestion: z.string().trim().min(1).max(200).optional(),
  quorumMin: z.number().int().min(1, "The minimum is at least 1 seat").max(500).nullable().optional(),
  quorumDecideAt: z.number().int().positive().nullable().optional(),
  doorsCloseAt: z.number().int().positive().nullable().optional(),
  approvalRequired: z.boolean().optional(),
  approvalDecideAt: z.number().int().positive().nullable().optional(),
  trustedWaiver: z.boolean().optional(),
  trustedMinCheckins: z.number().int().min(1, "At least 1 checked-in event").max(20, "At most 20 checked-in events").optional(),
  lateSharePct: z.number().int().min(1, "At least 1 percent").max(99, "At most 99 percent").nullable().optional(),
  offerBadges: z.boolean().optional(),
});
export const eventPatchSchema = eventInputSchema.partial();
export const moveEventSchema = z.object({ startsAt: z.number().int().positive(), endsAt: z.number().int().positive() });

/** Rules across fields; throws a 400 with plain words. */
export function checkEventRules(i: Pick<EventInput, "startsAt" | "endsAt" | "releaseCutoffAt">): void {
  if (i.endsAt <= i.startsAt) throw new HttpError(400, "invalid", "The event must end after it starts.");
  if (i.endsAt - i.startsAt > MAX_EVENT_DURATION_MS) throw new HttpError(400, "invalid", "Events can last at most 24 hours.");
  if (i.releaseCutoffAt > i.startsAt) throw new HttpError(400, "invalid", "The free release time must be at or before the start.");
}

export const DEFAULT_COMMITMENT_QUESTION = "If your plans change, will you release your seat?";

/** The minimum and doors settings of an input, with the decision time defaulted to the free release time. */
function extrasOf(i: EventInput): Pick<ExtraRulesInput, "quorumMin" | "quorumDecideAt" | "doorsCloseAt"> {
  const quorumMin = i.quorumMin ?? null;
  return {
    quorumMin,
    quorumDecideAt: quorumMin === null ? null : (i.quorumDecideAt ?? i.releaseCutoffAt),
    doorsCloseAt: i.doorsCloseAt ?? null,
  };
}

function extraRulesInput(i: EventInput): ExtraRulesInput {
  return {
    startsAt: i.startsAt,
    endsAt: i.endsAt,
    releaseCutoffAt: i.releaseCutoffAt,
    capacity: i.capacity,
    holdProfile: i.holdProfile ?? "standard",
    ...extrasOf(i),
  };
}

function bondShannons(ckb: number): string {
  return ckbToShannons(ckb.toFixed(8)).toString();
}

/** The bond in base units of its asset (shannons for CKB); a stablecoin bond is checked against the deployment. */
function bondUnits(ctx: Pick<Ctx, "config">, i: Pick<EventInput, "bondCkb" | "bondAsset">): string {
  const asset = i.bondAsset ?? "ckb";
  return asset === "ckb" ? bondShannons(i.bondCkb) : stablecoinBondUnits(ctx, asset, i.bondCkb).toString();
}

/** The CKB limits (VOWD_MAX_BOND_CKB) apply to CKB bonds; a stablecoin bond is capped by its channel. */
function ckbBondForLimits(i: Pick<EventInput, "bondCkb" | "bondAsset">): string | undefined {
  return (i.bondAsset ?? "ckb") === "ckb" ? bondShannons(i.bondCkb) : undefined;
}

export function bondCkbOf(shannons: string): number {
  return Number(BigInt(shannons)) / 1e8;
}

function slugify(title: string): string {
  const base = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  const alphabet = "23456789abcdefghjkmnpqrstuvwxyz";
  const suffix = [...randomBytes(6)].map((b) => alphabet[b % alphabet.length]).join("");
  return `${base || "event"}-${suffix}`;
}

// ---------- loading and DTOs ----------

export function receiverFor(host: HostRow): "host" | "hub" {
  return host.mode === "host_node" ? "host" : "hub";
}

export function requireOwnedEvent(ctx: Pick<Ctx, "db">, host: HostRow, eventId: string): EventRow {
  const ev = ctx.db.prepare("SELECT * FROM events WHERE id = ? AND host_id = ?").get(eventId, host.id) as EventRow | undefined;
  if (!ev) throw new HttpError(404, "not_found", "Event not found");
  return ev;
}

export function getEvent(ctx: Pick<Ctx, "db">, eventId: string): EventRow {
  return ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(eventId) as EventRow;
}

interface HubPublicInfo {
  pubkey: string;
  multiaddr: string;
  at: number;
}
const hubInfoCache = new WeakMap<Ctx["fiber"], HubPublicInfo>();

/** The hub's pubkey and the multiaddr browsers dial, cached; empty strings while the hub is down. */
export async function hubPublicInfo(ctx: Ctx): Promise<{ pubkey: string; multiaddr: string }> {
  const cached = hubInfoCache.get(ctx.fiber);
  const now = Date.now();
  if (cached && cached.pubkey && now - cached.at < 10 * 60_000) return cached;
  if (cached && !cached.pubkey && now - cached.at < 15_000) return cached;
  let info: HubPublicInfo = { pubkey: "", multiaddr: "", at: now };
  try {
    const ni = await ctx.fiber.hub.nodeInfo();
    const peerId = ni.addresses.map((a) => /\/p2p\/([A-Za-z0-9]+)/.exec(a)?.[1]).find(Boolean);
    const prefix = ctx.config.HUB_PUBLIC_MULTIADDR.replace(/\/+$/, "");
    info = { pubkey: ni.pubkey, multiaddr: peerId ? `${prefix}/p2p/${peerId}` : prefix, at: now };
  } catch {
    // leave empty; the dashboard shows the hub as down
  }
  hubInfoCache.set(ctx.fiber, info);
  return info;
}

function seatCounts(ctx: Pick<Ctx, "db">, eventId: string): { seatsHeld: number; waitlistCount: number } {
  // The same counters the public event page uses.
  return { seatsHeld: seatsTaken(ctx, eventId), waitlistCount: waitlistCount(ctx, eventId) };
}

export function receiverLabel(host: HostRow, ev: EventRow): HostEventDto["receiverLabel"] {
  // A destination is always a node of its own behind the hub (never Vowd's demo node or the hub).
  if (ev.destination_id && ev.receiver === "host") return "host_node";
  if (ev.receiver === "hub" || host.mode !== "host_node") return "custodial_fallback";
  return host.is_demo_node === 1 ? "host_node_demo" : "host_node";
}

export async function hostEventDto(ctx: Ctx, ev: EventRow, host: HostRow): Promise<HostEventDto> {
  const hub = await hubPublicInfo(ctx);
  const base = publicBase(ctx.config);
  return {
    id: ev.id,
    slug: ev.slug,
    title: ev.title,
    description: ev.description,
    hostName: host.name,
    startsAt: ev.starts_at,
    endsAt: ev.ends_at,
    timezone: ev.timezone,
    kind: ev.kind,
    place: ev.place,
    capacity: ev.capacity,
    ...seatCounts(ctx, ev.id),
    bondShannons: ev.bond_shannons,
    ...stablecoinEventFields(ctx, ev),
    usdLabel: ev.usd_label,
    costBasis: ev.cost_basis,
    releaseCutoffAt: ev.release_cutoff_at,
    graceMinutes: ev.grace_minutes,
    commitmentQuestion: ev.commitment_question,
    status: ev.status,
    holdProfile: ev.hold_profile,
    receiver: ev.receiver,
    receiverLabel: receiverLabel(host, ev),
    lockWindowOpensAt: lockWindowOpensAt(ev.starts_at),
    hubPubkey: hub.pubkey,
    hubMultiaddr: hub.multiaddr,
    ckbRpcUrl: ctx.config.CKB_RPC_URL,
    fiberMode: ctx.fiber.mode,
    watchtowerUrl: ctx.config.VOWD_WATCHTOWER_URL ?? null,
    inviteOnly: !!ev.invite_code,
    guestChannelCkb: ctx.config.GUEST_CHANNEL_CKB,
    serverTime: ctx.clock.now(),
    lumaUrl: ev.luma_url,
    callLink: ev.call_link,
    forfeitDestination: ev.forfeit_destination,
    destinationId: ev.destination_id ?? null,
    keptBondGoesTo: keptBondGoesTo(ctx, ev, host),
    hostConfirmedAt: ev.host_confirmed_at,
    settledAt: ev.settled_at,
    shareUrl: `${base}/e/${encodeURIComponent(ev.slug)}${ev.invite_code ? `?invite=${encodeURIComponent(ev.invite_code)}` : ""}`,
    logUrl: `${base}/log/${encodeURIComponent(ev.slug)}`,
    quorum: quorumDto(ctx, ev),
    doorsCloseAt: ev.doors_close_at,
    guestsPreview: guestsPreview(ctx, ev.id),
    ...termsDto(ev),
    seriesId: ev.series_id,
    offerBadges: ev.offer_badges !== 0,
    badgesAvailable: badgesEnabled(ctx.config),
  };
}

export async function listHostEvents(ctx: Ctx, host: HostRow): Promise<HostEventDto[]> {
  const rows = ctx.db.prepare("SELECT * FROM events WHERE host_id = ? ORDER BY starts_at DESC").all(host.id) as EventRow[];
  return Promise.all(rows.map((r) => hostEventDto(ctx, r, host)));
}

// ---------- create and edit ----------

/** Demo host accounts (no email, see /api/host/demo-login) share Vowd's demo node and channel. */
export const DEMO_HOST_LIMITS = { capacity: 20, bondCkb: 100 };

export function isDemoHostAccount(host: Pick<HostRow, "email">): boolean {
  return host.email.endsWith("@demo.vowd");
}

/** The demo profiles are testnet demonstrations: on mainnet every event is standard. */
function checkHoldProfile(ctx: { config: Pick<Config, "FIBER_MODE"> }, profile: EventInput["holdProfile"]): void {
  if (ctx.config.FIBER_MODE === "mainnet" && profile !== undefined && profile !== "standard") {
    throw new HttpError(400, "invalid", "holdProfile: only the standard hold profile is available on mainnet");
  }
}

/**
 * Operator only (scripts, never an API route): turns a draft into an expiry demo, a short hold the
 * deadline guard returns before it could fail back on its own. Testnet only, and only for a draft
 * that uses none of the rules that need the standard profile.
 */
export function markExpiryDemo(ctx: { db: DB; config: Pick<Config, "FIBER_MODE"> }, eventId: string): EventRow {
  checkHoldProfile(ctx, "expiry_demo");
  const res = ctx.db
    .prepare(
      `UPDATE events SET hold_profile = 'expiry_demo', version = version + 1 WHERE id = ? AND status = 'draft' AND hold_profile = 'standard'
         AND quorum_min IS NULL AND doors_close_at IS NULL AND approval_required = 0 AND trusted_waiver = 0 AND late_share_pct IS NULL`,
    )
    .run(eventId);
  if (res.changes !== 1) throw new HttpError(409, "not_a_plain_draft", "Only a standard draft with no extra rules can become an expiry demo.");
  return getEvent(ctx, eventId);
}

function checkDemoLimits(host: HostRow, input: Pick<EventInput, "capacity" | "bondCkb">): void {
  if (!isDemoHostAccount(host)) return;
  if (input.capacity > DEMO_HOST_LIMITS.capacity || input.bondCkb > DEMO_HOST_LIMITS.bondCkb) {
    throw new HttpError(
      400,
      "demo_limits",
      `Demo host accounts can run events of up to ${DEMO_HOST_LIMITS.capacity} seats with a bond of up to ${DEMO_HOST_LIMITS.bondCkb} CKB.`,
    );
  }
}

/** A new event's destination: as given (null is the host's own node), else the host's default if still usable. */
function newEventDestination(ctx: Ctx, host: HostRow, given: string | null | undefined): string | null {
  if (given !== undefined) {
    checkEventDestination(ctx, host, given);
    return given;
  }
  const fallback = host.default_destination_id ?? null;
  if (fallback === null || isDemoHostAccount(host)) return null;
  return activeDestinations(ctx, host.id).some((d) => d.id === fallback) ? fallback : null;
}

export function createEvent(ctx: Ctx, host: HostRow, input: EventInput): EventRow {
  checkEventRules(input);
  checkHoldProfile(ctx, input.holdProfile);
  const destinationId = newEventDestination(ctx, host, input.destinationId);
  checkDemoLimits(host, input);
  assertEventWithinLimits(ctx, { bondShannons: ckbBondForLimits(input), capacity: input.capacity });
  const now = ctx.clock.now();
  checkExtraRules(extraRulesInput(input), { now, checkDecideFuture: true });
  const extras = extrasOf(input);
  const terms = termsForCreate(input, now);
  const id = randomId();
  const row: EventRow = {
    id,
    host_id: host.id,
    slug: slugify(input.title),
    title: input.title,
    description: input.description ?? "",
    starts_at: input.startsAt,
    ends_at: input.endsAt,
    timezone: input.timezone,
    kind: input.kind,
    place: input.place ?? "",
    call_link: input.callLink ?? "",
    capacity: input.capacity,
    bond_shannons: bondUnits(ctx, input),
    bond_asset: input.bondAsset ?? "ckb",
    usd_label: input.usdLabel ?? "",
    cost_basis: input.costBasis ?? "",
    release_cutoff_at: input.releaseCutoffAt,
    grace_minutes: input.graceMinutes,
    luma_url: input.lumaUrl ?? "",
    forfeit_destination: input.forfeitDestination ?? "host",
    destination_id: destinationId,
    hold_profile: input.holdProfile ?? "standard",
    receiver: destinationId ? "host" : receiverFor(host),
    status: "draft",
    commitment_question: input.commitmentQuestion ?? DEFAULT_COMMITMENT_QUESTION,
    host_confirmed_at: null,
    // The online-code and venue-code secrets are created by the codes service on first use.
    code_secret_enc: null,
    venue_code_enc: null,
    settled_at: null,
    no_checkin_alerted_at: null,
    quorum_min: extras.quorumMin,
    quorum_decide_at: extras.quorumDecideAt,
    quorum_met_at: null,
    quorum_failed_at: null,
    doors_close_at: extras.doorsCloseAt,
    invite_code: newInviteCode(ctx),
    series_id: null,
    ...terms,
    version: 0,
    created_at: now,
    updated_at: now,
  };
  const cols = Object.keys(row);
  const insert = ctx.db.prepare(`INSERT INTO events (${cols.join(",")}) VALUES (${cols.map((c) => "@" + c).join(",")})`);
  for (let attempt = 0; ; attempt++) {
    try {
      insert.run(row);
      break;
    } catch (err) {
      // A random slug suffix can collide; pick another.
      if (attempt < 3 && err instanceof Error && /UNIQUE.*slug/i.test(err.message)) {
        row.slug = slugify(input.title);
        continue;
      }
      throw err;
    }
  }
  if (input.offerBadges !== undefined) setOfferBadges(ctx, id, input.offerBadges);
  audit(ctx, `host:${host.id}`, "event", id, "created", { profile: row.hold_profile, receiver: row.receiver });
  return getEvent(ctx, id);
}

export function rowToInput(ev: EventRow): EventInput {
  return {
    title: ev.title,
    description: ev.description,
    startsAt: ev.starts_at,
    endsAt: ev.ends_at,
    timezone: ev.timezone,
    kind: ev.kind,
    place: ev.place,
    callLink: ev.call_link,
    capacity: ev.capacity,
    bondCkb: amountNumber(eventAsset(ev), ev.bond_shannons),
    bondAsset: eventAsset(ev).id,
    usdLabel: ev.usd_label,
    costBasis: ev.cost_basis,
    releaseCutoffAt: ev.release_cutoff_at,
    graceMinutes: ev.grace_minutes,
    lumaUrl: ev.luma_url,
    forfeitDestination: ev.forfeit_destination,
    destinationId: ev.destination_id ?? null,
    holdProfile: ev.hold_profile,
    commitmentQuestion: ev.commitment_question,
    quorumMin: ev.quorum_min,
    quorumDecideAt: ev.quorum_decide_at,
    doorsCloseAt: ev.doors_close_at,
    ...termsToInput(ev),
    offerBadges: ev.offer_badges !== 0,
  };
}

function rsvpCount(ctx: Pick<Ctx, "db">, eventId: string): number {
  return (ctx.db.prepare("SELECT COUNT(*) AS n FROM rsvps WHERE event_id = ?").get(eventId) as { n: number }).n;
}

function holdCount(ctx: Pick<Ctx, "db">, eventId: string): number {
  return (
    ctx.db.prepare("SELECT COUNT(*) AS n FROM holds h JOIN rsvps r ON r.id = h.rsvp_id WHERE r.event_id = ?").get(eventId) as { n: number }
  ).n;
}

/**
 * Edits an event. Drafts can change anything. Once published, the time moves only through
 * moveEvent (guests are told and holds re-checked), and the terms a guest agreed to (bond, grace,
 * profile, forfeit destination, kind) are frozen as soon as any hold exists.
 *
 * A published stablecoin event that changes its receiving node (destination) or becomes a
 * stablecoin event gets the same route check as publishing: the hub must carry the stablecoin to
 * the node its holds will go to.
 */
export async function updateEvent(ctx: Ctx, host: HostRow, ev: EventRow, patch: Partial<EventInput>): Promise<EventRow> {
  if (ev.status === "published") {
    const asset = patch.bondAsset ?? eventAsset(ev).id;
    const destinationId = patch.destinationId !== undefined ? patch.destinationId : (ev.destination_id ?? null);
    if (asset !== "ckb" && (asset !== eventAsset(ev).id || destinationId !== (ev.destination_id ?? null))) {
      checkEventDestination(ctx, host, destinationId);
      await assertStablecoinRoute(ctx, host, { ...ev, bond_asset: asset, destination_id: destinationId });
      // The check awaited the hub: apply the edit to the event as it is now.
      ev = getEvent(ctx, ev.id);
    }
  }
  return applyEventUpdate(ctx, host, ev, patch);
}

function applyEventUpdate(ctx: Ctx, host: HostRow, ev: EventRow, patch: Partial<EventInput>): EventRow {
  if (ev.status === "cancelled" || ev.status === "completed") throw new HttpError(409, "event_closed", "This event can no longer be edited.");
  const current = rowToInput(ev);
  const next: EventInput = { ...current, ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) };
  checkEventRules(next);
  checkDemoLimits(host, next);
  assertEventWithinLimits(ctx, { bondShannons: ckbBondForLimits(next), capacity: next.capacity });
  const nextBond = next.bondCkb === current.bondCkb && next.bondAsset === current.bondAsset ? ev.bond_shannons : bondUnits(ctx, next);
  const extras = extrasOf(next);
  const quorumChanged = extras.quorumMin !== ev.quorum_min || extras.quorumDecideAt !== ev.quorum_decide_at;
  if (quorumChanged && (ev.quorum_met_at !== null || ev.quorum_failed_at !== null)) {
    throw new HttpError(409, "quorum_decided", "The minimum seats were already decided for this event and can't change now.");
  }
  checkExtraRules(extraRulesInput(next), { now: ctx.clock.now(), checkDecideFuture: quorumChanged });
  const terms = termsForUpdate(ev, next, { now: ctx.clock.now(), rsvps: rsvpCount(ctx, ev.id), holds: holdCount(ctx, ev.id) });
  if (ev.status === "published") {
    if (next.startsAt !== current.startsAt || next.endsAt !== current.endsAt) {
      throw new HttpError(409, "use_move", "To change the time of a published event, use Move event so guests are told.");
    }
    const frozen: (keyof EventInput)[] = ["bondCkb", "bondAsset", "graceMinutes", "holdProfile", "forfeitDestination", "kind"];
    if (holdCount(ctx, ev.id) > 0 && frozen.some((k) => next[k] !== current[k])) {
      throw new HttpError(409, "terms_frozen", "Guests already hold seats under these terms. Bond, grace, kind and forfeit settings can't change now.");
    }
    const doorsChanged = extras.doorsCloseAt !== ev.doors_close_at;
    if (holdCount(ctx, ev.id) > 0 && (quorumChanged || doorsChanged)) {
      throw new HttpError(409, "terms_frozen", "Guests already hold seats under these terms. The minimum seats and the doors time can't change now.");
    }
    if (next.releaseCutoffAt < current.releaseCutoffAt && holdCount(ctx, ev.id) > 0) {
      throw new HttpError(409, "terms_frozen", "Guests already hold seats. The free release time can move later, not earlier.");
    }
    const { seatsHeld } = seatCounts(ctx, ev.id);
    if (next.capacity < seatsHeld) throw new HttpError(409, "capacity_too_low", `${seatsHeld} seats are already taken.`);
  }
  const nextDestination = next.destinationId ?? null;
  if (nextDestination !== (ev.destination_id ?? null)) {
    // Refused while any hold of this event is live: each resolves on the node it was created on.
    checkEventDestination(ctx, host, nextDestination);
    if (ev.status === "published" && nextDestination !== null && !activeDestinations(ctx, host.id).find((d) => d.id === nextDestination)?.hub_channel_outpoint) {
      throw new HttpError(409, "destination_channel_pending", "Vowd's hub has no ready channel to that destination yet. Choose it once the channel is ready.");
    }
    setEventDestination(ctx, host, ev, nextDestination, nextDestination ? "host" : receiverFor(host));
  }
  ctx.db
    .prepare(
      `UPDATE events SET title = @title, description = @description, starts_at = @starts_at, ends_at = @ends_at,
         timezone = @timezone, kind = @kind, place = @place, call_link = @call_link, capacity = @capacity,
         bond_shannons = @bond_shannons, usd_label = @usd_label, cost_basis = @cost_basis,
         release_cutoff_at = @release_cutoff_at, grace_minutes = @grace_minutes, luma_url = @luma_url,
         forfeit_destination = @forfeit_destination, hold_profile = @hold_profile,
         commitment_question = @commitment_question, quorum_min = @quorum_min, quorum_decide_at = @quorum_decide_at,
         doors_close_at = @doors_close_at, version = version + 1, updated_at = @now
       WHERE id = @id`,
    )
    .run({
      id: ev.id,
      now: ctx.clock.now(),
      title: next.title,
      description: next.description ?? "",
      starts_at: next.startsAt,
      ends_at: next.endsAt,
      timezone: next.timezone,
      kind: next.kind,
      place: next.place ?? "",
      call_link: next.callLink ?? "",
      capacity: next.capacity,
      bond_shannons: nextBond,
      usd_label: next.usdLabel ?? "",
      cost_basis: next.costBasis ?? "",
      release_cutoff_at: next.releaseCutoffAt,
      grace_minutes: next.graceMinutes,
      luma_url: next.lumaUrl ?? "",
      forfeit_destination: next.forfeitDestination ?? "host",
      hold_profile: next.holdProfile ?? "standard",
      commitment_question: next.commitmentQuestion ?? DEFAULT_COMMITMENT_QUESTION,
      quorum_min: extras.quorumMin,
      quorum_decide_at: extras.quorumDecideAt,
      doors_close_at: extras.doorsCloseAt,
    });
  ctx.db
    .prepare(
      `UPDATE events SET approval_required = @approval_required, approval_decide_at = @approval_decide_at, trusted_waiver = @trusted_waiver,
         trusted_min_checkins = @trusted_min_checkins, late_share_pct = @late_share_pct WHERE id = @id`,
    )
    .run({ id: ev.id, ...terms });
  if ((next.bondAsset ?? "ckb") !== eventAsset(ev).id) ctx.db.prepare("UPDATE events SET bond_asset = ? WHERE id = ?").run(next.bondAsset ?? "ckb", ev.id);
  if (patch.offerBadges !== undefined) setOfferBadges(ctx, ev.id, patch.offerBadges);
  audit(ctx, `host:${host.id}`, "event", ev.id, "updated", { fields: Object.keys(patch) });
  return getEvent(ctx, ev.id);
}

// ---------- publish ----------

export async function publishEvent(ctx: Ctx, host: HostRow, ev: EventRow): Promise<EventRow> {
  if (ev.status === "published") return ev;
  if (ev.status !== "draft") throw new HttpError(409, "event_closed", "Only a draft can be published.");
  if (!host.mode) {
    throw new HttpError(
      409,
      "no_receiver",
      ctx.config.FIBER_MODE === "mainnet" ? "Connect your receiving node before publishing." : "Connect your node, use the demo node, or choose fallback mode before publishing.",
    );
  }
  if (ev.destination_id) {
    // Kept bonds go to a destination: its hub channel must be ready (the host's own node is not used).
    await requireReadyDestination(ctx, host, ev.destination_id);
  } else if (host.mode === "host_node") {
    host = await refreshHubChannel(ctx, host, { force: true });
    if (!host.hub_channel_outpoint) {
      throw new HttpError(
        409,
        "hub_channel_pending",
        ctx.config.FIBER_MODE === "mainnet"
          ? "Waiting for Vowd to open a channel to your node. Publish once it is ready."
          : "Waiting for Vowd to open a channel to your node. Publish once it is ready, or switch to fallback mode.",
      );
    }
  }
  if (ev.kind === "online" && !ev.call_link) throw new HttpError(409, "missing_call_link", "Add the call link before publishing an online event.");
  if (ev.kind === "in_person" && !ev.place) throw new HttpError(409, "missing_place", "Add the place before publishing.");
  if (ev.ends_at + ev.grace_minutes * 60_000 <= ctx.clock.now()) throw new HttpError(409, "event_over", "This event is already over.");
  if (ev.quorum_min !== null && ev.quorum_decide_at !== null && ev.quorum_decide_at <= ctx.clock.now()) {
    throw new HttpError(409, "quorum_time_passed", "The time to reach the minimum seats has passed. Edit it before publishing.");
  }
  await assertStablecoinRoute(ctx, host, ev);
  const receiver = ev.destination_id ? "host" : receiverFor(host);
  const res = ctx.db
    .prepare("UPDATE events SET status = 'published', receiver = ?, version = version + 1, updated_at = ? WHERE id = ? AND status = 'draft'")
    .run(receiver, ctx.clock.now(), ev.id);
  if (res.changes === 1) audit(ctx, `host:${host.id}`, "event", ev.id, "published", { receiver });
  return getEvent(ctx, ev.id);
}

// ---------- cancel ----------

const OPEN_RSVP_STATES: RsvpState[] = ["waitlisted", "offered", "reserved", "locking", "held", "admitted_late", "requested", "waived"];

interface GuestOfRsvp {
  rsvp: RsvpRow;
  email: string;
  name: string;
}

function openGuests(ctx: Pick<Ctx, "db">, eventId: string): GuestOfRsvp[] {
  const rows = ctx.db
    .prepare(
      `SELECT r.*, g.email AS g_email, g.name AS g_name FROM rsvps r JOIN guests g ON g.id = r.guest_id
       WHERE r.event_id = ? AND (r.state IN (${OPEN_RSVP_STATES.map(() => "?").join(",")}) OR (r.state = 'released' AND r.late_release = 1))`,
    )
    .all(eventId, ...OPEN_RSVP_STATES) as (RsvpRow & { g_email: string; g_name: string })[];
  return rows.map(({ g_email, g_name, ...rsvp }) => ({ rsvp: rsvp as RsvpRow, email: g_email, name: g_name }));
}

function liveHoldsOfEvent(ctx: Pick<Ctx, "db">, eventId: string, states: readonly string[] = LIVE_HOLD_STATES): HoldRow[] {
  return ctx.db
    .prepare(`SELECT h.* FROM holds h JOIN rsvps r ON r.id = h.rsvp_id WHERE r.event_id = ? AND h.state IN (${states.map(() => "?").join(",")})`)
    .all(eventId, ...states) as HoldRow[];
}

export interface CloseEventOptions {
  actor: Actor;
  reason: Extract<CancelReason, "event_cancelled" | "quorum_not_met">;
  /**
   * Runs first, inside the transaction, on the event as it is now; return false to leave it
   * open. The quorum job decides here so a seat held at the last moment is counted.
   */
  decide?: (ev: EventRow) => boolean;
}

/**
 * Cancels the event: every hold that can still be cancelled is released (nothing moves), RSVPs
 * without a hold (waitlist included) close, and every guest is told. Holds whose settle already
 * started stay with the settle. Cancel RPCs that fail stay queued in cancel_requested for the
 * worker to retry. The status change is guarded, so a host cancel and the quorum job never both
 * close the same event.
 */
export async function closeEvent(ctx: Ctx, eventId: string, opts: CloseEventOptions): Promise<{ event: EventRow; holds: number; closed: boolean }> {
  const quorum = opts.reason === "quorum_not_met";
  const closed = tx(ctx.db, () => {
    const ev = getEvent(ctx, eventId);
    if (ev.status === "cancelled" || ev.status === "completed") return null;
    if (opts.decide && !opts.decide(ev)) return null;
    const now = ctx.clock.now();
    const res = ctx.db
      .prepare(
        `UPDATE events SET status = 'cancelled', quorum_failed_at = ?, version = version + 1, updated_at = ?
         WHERE id = ? AND status NOT IN ('cancelled', 'completed')`,
      )
      .run(quorum ? now : ev.quorum_failed_at, now, ev.id);
    if (res.changes !== 1) return null;
    const guests = openGuests(ctx, ev.id);
    const cancellable = liveHoldsOfEvent(ctx, ev.id, ["invoice_pending", "invoice_open", "held", "unknown", "cancel_requested"]);
    const withHold = new Set(cancellable.map((h) => h.rsvp_id));
    // A settle that already started wins; that guest's RSVP must stay as it is so the settle can
    // record "kept", and they are not told their hold was released.
    const settling = new Set(liveHoldsOfEvent(ctx, ev.id, ["settle_requested"]).map((h) => h.rsvp_id));
    // RSVPs with no live hold close now; the rest close as their hold's cancel lands.
    for (const g of guests) {
      if (withHold.has(g.rsvp.id) || settling.has(g.rsvp.id)) continue;
      // A late release keeps its state; so does a guest admitted late (they came).
      if (g.rsvp.state === "released" || g.rsvp.state === "admitted_late") continue;
      ctx.db
        .prepare("UPDATE rsvps SET state = 'cancelled', seat_lease_expires_at = NULL, offer_expires_at = NULL, version = version + 1, updated_at = ? WHERE id = ? AND state = ?")
        .run(now, g.rsvp.id, g.rsvp.state);
    }
    for (const g of guests) {
      if (settling.has(g.rsvp.id)) continue;
      const hadHold = withHold.has(g.rsvp.id);
      const mail = quorum ? mailTemplates.quorumNotMet({ event: ev, min: ev.quorum_min ?? 0, hadHold }) : mailTemplates.eventCancelled({ event: ev, hadHold });
      queueEmail(ctx, { to: g.email, kind: quorum ? "quorum_not_met" : "event_cancelled", ...mail });
    }
    if (quorum) {
      const host = ctx.db.prepare("SELECT email FROM hosts WHERE id = ?").get(ev.host_id) as { email: string } | undefined;
      const dashboardUrl = `${publicBase(ctx.config)}/host/events/${encodeURIComponent(ev.id)}`;
      if (host) queueEmail(ctx, { to: host.email, kind: "quorum_not_met_host", ...mailTemplates.quorumNotMetHost({ event: ev, min: ev.quorum_min ?? 0, dashboardUrl }) });
    }
    audit(ctx, opts.actor, "event", ev.id, quorum ? "cancelled_quorum_not_met" : "cancelled", { holds: cancellable.length });
    return cancellable;
  });
  if (!closed) return { event: getEvent(ctx, eventId), holds: 0, closed: false };
  await Promise.all(closed.map((h) => requestCancel(ctx, h.id, opts.reason, opts.actor).catch(() => null)));
  return { event: getEvent(ctx, eventId), holds: closed.length, closed: true };
}

export async function cancelEvent(ctx: Ctx, host: HostRow, ev: EventRow): Promise<{ event: EventRow; holds: number }> {
  if (ev.status === "cancelled") return { event: ev, holds: 0 };
  if (ev.status === "completed") throw new HttpError(409, "event_closed", "This event is already complete.");
  const res = await closeEvent(ctx, ev.id, { actor: `host:${host.id}`, reason: "event_cancelled" });
  return { event: res.event, holds: res.holds };
}

// ---------- move ----------

export interface MoveOutcome {
  event: EventRow;
  kept: number;
  rehold: number;
}

/** Guests get at least this long, from the move, to release for free. */
export const MOVE_NOTICE_MS = 24 * HOUR_MS;
/** Guard time implied by a hold's expected TLC expiry (expiry minus fail-back and guard margin). */
const EXPECTED_GUARD_LEAD_MS = RECEIVER_FAILBACK_MS + GUARD_MARGIN_MS;

/** True when a guest has a bond at stake or is about to: a live hold, or a seat being secured. */
function guestsHaveHolds(ctx: Pick<Ctx, "db">, eventId: string): boolean {
  const row = ctx.db
    .prepare(
      `SELECT 1 FROM rsvps r WHERE r.event_id = ? AND (r.state IN ('reserved', 'locking')
         OR EXISTS (SELECT 1 FROM holds h WHERE h.rsvp_id = r.id AND h.state IN (${LIVE_HOLD_STATES.map(() => "?").join(",")})))
       LIMIT 1`,
    )
    .get(eventId, ...LIVE_HOLD_STATES);
  return row !== undefined;
}

/** When the guard job resolves this hold: its recorded guard time, else the one its expected expiry implies. */
function holdGuardAt(h: HoldRow): number {
  return h.guard_at ?? h.expected_tlc_expiry - EXPECTED_GUARD_LEAD_MS;
}

/**
 * The free release time after a move. It follows the start and never moves earlier than before.
 * Once guests have holds, a new start also has to leave them MOVE_NOTICE_MS to release for free,
 * so a host can never push anyone past the cutoff without notice: the new start must be at least
 * that far away and no earlier than the current cutoff, and the cutoff is pushed out to give the
 * full notice where the start allows. Keeping the start and ending later leaves the cutoff, and
 * every guest's choice, as it was; an earlier end could turn a late arrival into a no-show, so it
 * needs the same notice as a new start.
 */
function cutoffAfterMove(ctx: Pick<Ctx, "db" | "clock">, ev: EventRow, to: { startsAt: number; endsAt: number }): number {
  const shifted = Math.min(ev.release_cutoff_at + (to.startsAt - ev.starts_at), to.startsAt);
  const extendsOnly = to.startsAt === ev.starts_at && to.endsAt >= ev.ends_at;
  if (ev.status !== "published" || extendsOnly || !guestsHaveHolds(ctx, ev.id)) return shifted;
  const floor = ctx.clock.now() + MOVE_NOTICE_MS;
  if (to.startsAt < floor || to.startsAt < ev.release_cutoff_at) {
    throw new HttpError(
      409,
      "move_needs_notice",
      `Guests already hold seats, so they need at least 24 hours' notice. Pick a new start at least 24 hours from now and no earlier than the current free release time (${formatEventTime(ev.release_cutoff_at, ev.timezone)}).`,
    );
  }
  return Math.min(Math.max(shifted, ev.release_cutoff_at, Math.ceil(floor / MINUTE_MS) * MINUTE_MS), to.startsAt);
}

/**
 * The doors time and an undecided minimum's decision time move with the start. Doors stay
 * between the new start and end; the decision stays in the future and before the new start.
 */
function extrasAfterMove(ctx: Pick<Ctx, "clock">, ev: EventRow, to: { startsAt: number; endsAt: number }): { quorumDecideAt: number | null; doorsCloseAt: number | null } {
  const delta = to.startsAt - ev.starts_at;
  const doorsCloseAt = ev.doors_close_at === null ? null : Math.max(to.startsAt, Math.min(ev.doors_close_at + delta, to.endsAt - MINUTE_MS));
  const decided = ev.quorum_met_at !== null || ev.quorum_failed_at !== null;
  const quorumDecideAt =
    ev.quorum_decide_at === null || decided
      ? ev.quorum_decide_at
      : Math.min(Math.max(ev.quorum_decide_at + delta, ctx.clock.now() + MINUTE_MS), to.startsAt - MINUTE_MS);
  return { quorumDecideAt, doorsCloseAt };
}

/**
 * Moves the event. Every hold that is held or still waiting for payment is re-checked against the
 * new end plus grace using the time the guard job will act on it: if that still falls after the
 * new end plus grace the seat is kept, otherwise the hold is released and the guest is asked to
 * re-hold. The expiry-demo profile is exempt: its holds are meant to reach the guard.
 */
export async function moveEvent(ctx: Ctx, host: HostRow, ev: EventRow, to: { startsAt: number; endsAt: number }): Promise<MoveOutcome> {
  if (ev.status === "cancelled" || ev.status === "completed") throw new HttpError(409, "event_closed", "This event can no longer be moved.");
  if (to.startsAt <= ctx.clock.now()) throw new HttpError(400, "invalid", "The new start must be in the future.");
  checkEventRules({ startsAt: to.startsAt, endsAt: to.endsAt, releaseCutoffAt: Math.min(ev.release_cutoff_at, to.startsAt) });
  const releaseCutoffAt = cutoffAfterMove(ctx, ev, to);
  const extras = extrasAfterMove(ctx, ev, to);
  const undecided = ev.quorum_decide_at !== null && ev.quorum_met_at === null && ev.quorum_failed_at === null;
  if (undecided && extras.quorumDecideAt !== null && extras.quorumDecideAt < ctx.clock.now() + MINUTE_MS) {
    // The decision would fall due at once and cancel the event: refuse instead.
    throw new HttpError(400, "invalid", "The new start leaves no time to decide on the minimum seats. Choose a later start, or remove the minimum first.");
  }
  const pendingRequests = (ctx.db.prepare("SELECT COUNT(*) AS n FROM rsvps WHERE event_id = ? AND state = 'requested'").get(ev.id) as { n: number }).n;
  const approvalDecideAt = approvalDecideAfterMove(ev, to, ctx.clock.now(), pendingRequests);
  if (ev.status === "draft") {
    ctx.db
      .prepare(
        "UPDATE events SET starts_at = ?, ends_at = ?, release_cutoff_at = ?, quorum_decide_at = ?, doors_close_at = ?, version = version + 1, updated_at = ? WHERE id = ?",
      )
      .run(to.startsAt, to.endsAt, releaseCutoffAt, extras.quorumDecideAt, extras.doorsCloseAt, ctx.clock.now(), ev.id);
    ctx.db.prepare("UPDATE events SET approval_decide_at = ? WHERE id = ?").run(approvalDecideAt, ev.id);
    return { event: getEvent(ctx, ev.id), kept: 0, rehold: 0 };
  }
  const actor = `host:${host.id}` as const;
  const settleBy = to.endsAt + ev.grace_minutes * 60_000;
  const moved: EventRow = { ...ev, starts_at: to.startsAt, ends_at: to.endsAt, release_cutoff_at: releaseCutoffAt };
  const url = eventPageUrl(ctx.config, ev.slug);
  const relock = tx(ctx.db, () => {
    ctx.db
      .prepare(
        "UPDATE events SET starts_at = ?, ends_at = ?, release_cutoff_at = ?, quorum_decide_at = ?, doors_close_at = ?, version = version + 1, updated_at = ? WHERE id = ?",
      )
      .run(to.startsAt, to.endsAt, releaseCutoffAt, extras.quorumDecideAt, extras.doorsCloseAt, ctx.clock.now(), ev.id);
    ctx.db.prepare("UPDATE events SET approval_decide_at = ? WHERE id = ?").run(approvalDecideAt, ev.id);
    const toCancel: HoldRow[] = [];
    const keptHeld = new Set<string>();
    for (const h of liveHoldsOfEvent(ctx, ev.id, ["invoice_open", "held", "unknown"])) {
      if (ev.hold_profile === "expiry_demo" || holdGuardAt(h) > settleBy) {
        if (h.state !== "invoice_open") keptHeld.add(h.rsvp_id);
      } else {
        toCancel.push(h);
      }
    }
    const rehold = new Set(toCancel.map((h) => h.rsvp_id));
    for (const g of openGuests(ctx, ev.id)) {
      // A guest who already released has no seat to keep or re-hold; one admitted late is already in.
      if (g.rsvp.state === "released" || g.rsvp.state === "admitted_late") continue;
      const kept = keptHeld.has(g.rsvp.id) && !rehold.has(g.rsvp.id);
      queueEmail(ctx, {
        to: g.email,
        kind: "event_moved",
        ...mailTemplates.eventMoved({
          event: moved,
          kept,
          hadHold: kept || rehold.has(g.rsvp.id),
          eventUrl: url,
          canRelease: g.rsvp.state !== "waitlisted" && releaseCutoffAt > ctx.clock.now(),
        }),
      });
    }
    audit(ctx, actor, "event", ev.id, "moved", {
      from: ev.starts_at,
      to: to.startsAt,
      release_cutoff_at: releaseCutoffAt,
      kept: keptHeld.size,
      rehold: rehold.size,
    });
    return { holds: toCancel, kept: [...keptHeld].filter((id) => !rehold.has(id)).length, rehold: rehold.size };
  });
  await Promise.all(relock.holds.map((h) => requestCancel(ctx, h.id, "event_moved", actor).catch(() => null)));
  return { event: getEvent(ctx, ev.id), kept: relock.kept, rehold: relock.rehold };
}

// ---------- confirm and waive ----------

/** The host confirms the event took place, which lets no-show holds settle without check-ins. */
export function confirmHeld(ctx: Ctx, host: HostRow, ev: EventRow): EventRow {
  if (ev.status !== "published" && ev.status !== "completed") throw new HttpError(409, "event_not_open", "Only a published event can be confirmed.");
  if (ctx.clock.now() < ev.starts_at) throw new HttpError(409, "not_started", "You can confirm the event once it has started.");
  if (ev.host_confirmed_at === null) {
    ctx.db
      .prepare("UPDATE events SET host_confirmed_at = ?, version = version + 1, updated_at = ? WHERE id = ? AND host_confirmed_at IS NULL")
      .run(ctx.clock.now(), ctx.clock.now(), ev.id);
    audit(ctx, `host:${host.id}`, "event", ev.id, "confirmed_held", {});
  }
  return getEvent(ctx, ev.id);
}

/** Releases a late-release hold the host chooses to forgive. Only late releases qualify. */
export async function waiveLateRelease(ctx: Ctx, host: HostRow, rsvpId: string): Promise<{ rsvpId: string; holdState: string }> {
  const row = ctx.db
    .prepare(
      `SELECT r.*, g.email AS g_email FROM rsvps r JOIN events e ON e.id = r.event_id JOIN guests g ON g.id = r.guest_id
       WHERE r.id = ? AND e.host_id = ?`,
    )
    .get(rsvpId, host.id) as (RsvpRow & { g_email: string }) | undefined;
  if (!row) throw new HttpError(404, "not_found", "Guest not found");
  const hold = ctx.db
    .prepare("SELECT * FROM holds WHERE rsvp_id = ? AND state = 'held' ORDER BY attempt DESC LIMIT 1")
    .get(row.id) as HoldRow | undefined;
  if (row.state !== "released" || row.late_release !== 1 || !hold) {
    throw new HttpError(409, "not_waivable", "Only a late release with a hold still in place can be waived.");
  }
  const after = await requestCancel(ctx, hold.id, "host_waived", `host:${host.id}`);
  // A two-part bond (partial forfeit) is waived whole: release the other part too.
  for (const other of ctx.db.prepare("SELECT id FROM holds WHERE rsvp_id = ? AND state = 'held' AND id != ?").all(row.id, hold.id) as { id: string }[]) {
    await requestCancel(ctx, other.id, "host_waived", `host:${host.id}`);
  }
  const ev = getEvent(ctx, row.event_id);
  queueEmail(ctx, { to: row.g_email, kind: "release_confirmation", ...mailTemplates.releaseConfirmation({ event: ev, waived: true }) });
  return { rsvpId: row.id, holdState: after.state };
}

// ---------- bond suggestion ----------

export const DEFAULT_BOND_CKB = 100;

export interface BondSuggestionDto {
  bondCkb: number;
  /** Same value as bondCkb, for clients that read this name. */
  suggestedCkb: number;
  /** The host's cost per head when given; the bond never exceeds it. */
  capCkb: number | null;
  note: string;
}

export function suggestBond(costPerHeadCkb: number | null): BondSuggestionDto {
  const out = (bondCkb: number, capCkb: number | null, note: string): BondSuggestionDto => ({ bondCkb, suggestedCkb: bondCkb, capCkb, note });
  if (costPerHeadCkb === null || !Number.isFinite(costPerHeadCkb) || costPerHeadCkb <= 0) {
    return out(
      DEFAULT_BOND_CKB,
      null,
      "100 CKB is the default. Enter your cost per head and the bond is capped at it, so a no-show never pays more than you lose.",
    );
  }
  if (costPerHeadCkb >= DEFAULT_BOND_CKB) {
    return out(DEFAULT_BOND_CKB, costPerHeadCkb, "100 CKB, below your cost per head. Enough to make a seat count without overcharging.");
  }
  const capped = Math.max(1, Math.floor(costPerHeadCkb * 100) / 100);
  return out(capped, costPerHeadCkb, `Capped at your cost per head (${capped} CKB), so a no-show never pays more than you lose.`);
}
