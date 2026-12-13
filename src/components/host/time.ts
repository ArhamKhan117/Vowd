// Time helpers for host screens. Events are stored in UTC with the host's IANA zone; forms edit
// wall-clock time in that zone. Pure functions (no clock reads) so they can be unit tested.

const partsCache = new Map<string, Intl.DateTimeFormat>();

function partsFormatter(timeZone: string): Intl.DateTimeFormat {
  let f = partsCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    partsCache.set(timeZone, f);
  }
  return f;
}

interface WallParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function wallParts(utcMs: number, timeZone: string): WallParts {
  const out: Record<string, number> = {};
  for (const p of partsFormatter(timeZone).formatToParts(new Date(utcMs))) {
    if (p.type !== "literal") out[p.type] = Number(p.value);
  }
  return {
    year: out.year ?? 1970,
    month: out.month ?? 1,
    day: out.day ?? 1,
    hour: out.hour ?? 0,
    minute: out.minute ?? 0,
    second: out.second ?? 0,
  };
}

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** Offset of `timeZone` from UTC at the instant `utcMs` (ms; positive east of Greenwich). */
export function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const p = wallParts(utcMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

const LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

/**
 * "2026-12-16T18:00" in `timeZone` -> UTC ms. Returns null for malformed input. In a DST gap the
 * nearest valid instant after the gap is returned; in a fold the earlier instant wins.
 */
export function wallTimeToUtc(local: string, timeZone: string): number | null {
  const m = LOCAL_RE.exec(local);
  if (!m || !isValidTimeZone(timeZone)) return null;
  const [y, mo, d, h, mi] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  // Calendar overflow (31 Feb) shows up as a different day after the round trip.
  const check = new Date(guess);
  if (check.getUTCDate() !== d || check.getUTCMonth() !== mo - 1) return null;
  // Every offset the zone uses within a day of the guess; keep the candidates that map back to
  // the same wall time and take the earliest (a DST fold has two).
  const offsets = new Set([-86_400_000, 0, 86_400_000].map((delta) => zoneOffsetMs(guess + delta, timeZone)));
  const matches = [...offsets].map((off) => guess - off).filter((utc) => utcToWallTime(utc, timeZone) === local);
  if (matches.length > 0) return Math.min(...matches);
  // DST gap: the wall time does not exist; move forward by the size of the gap.
  const before = zoneOffsetMs(guess - 86_400_000, timeZone);
  const after = zoneOffsetMs(guess + 86_400_000, timeZone);
  return guess - Math.min(before, after);
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** UTC ms -> "2026-12-16T18:00" in `timeZone` (the value format of <input type="datetime-local">). */
export function utcToWallTime(utcMs: number, timeZone: string): string {
  const p = wallParts(utcMs, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
}

/** "Wed 16 Dec, 18:00" in the given zone. */
export function formatInZone(utcMs: number, timeZone: string, opts: { year?: boolean; weekday?: boolean } = {}): string {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: opts.weekday === false ? undefined : "short",
    day: "numeric",
    month: "short",
    year: opts.year ? "numeric" : undefined,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  return f.format(new Date(utcMs)).replace(/ at /, ", ");
}

/** "18:03" in the given zone. */
export function formatClock(utcMs: number, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(utcMs));
}

/** "UTC+1", "UTC-4:30" for display next to a zone name. */
export function formatOffset(utcMs: number, timeZone: string): string {
  const off = Math.round(zoneOffsetMs(utcMs, timeZone) / 60_000);
  if (off === 0) return "UTC";
  const sign = off > 0 ? "+" : "-";
  const abs = Math.abs(off);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `UTC${sign}${h}${m ? `:${pad(m)}` : ""}`;
}

/**
 * Event time range in its own zone plus UTC, e.g. "Wed 16 Dec, 18:00 - 20:00 Europe/Berlin (17:00 - 19:00 UTC)".
 * The UTC part names the day too when the UTC dates differ from each other or from the local ones,
 * so a range crossing midnight never reads as ending before it starts.
 */
export function formatEventRange(startsAt: number, endsAt: number, timeZone: string): string {
  const day = (t: number, tz: string) => utcToWallTime(t, tz).slice(0, 10);
  const sameDay = day(startsAt, timeZone) === day(endsAt, timeZone);
  const start = formatInZone(startsAt, timeZone);
  const end = sameDay ? formatClock(endsAt, timeZone) : formatInZone(endsAt, timeZone);
  if (timeZone === "UTC") return `${start} - ${end} UTC`;
  const zoneLabel = timeZone.replace(/_/g, " ");
  const utcSameDay = day(startsAt, "UTC") === day(endsAt, "UTC");
  const utcDays = !utcSameDay || day(startsAt, "UTC") !== day(startsAt, timeZone) || day(endsAt, "UTC") !== day(endsAt, timeZone);
  const utcStart = utcDays ? formatInZone(startsAt, "UTC") : formatClock(startsAt, "UTC");
  const utcEnd = utcSameDay ? formatClock(endsAt, "UTC") : formatInZone(endsAt, "UTC");
  return `${start} - ${end} ${zoneLabel} (${utcStart} - ${utcEnd} UTC)`;
}

/** "in 3h 20m", "12 min ago", "now". `now` is passed in so render stays pure. */
export function formatRelative(target: number, now: number): string {
  const diff = target - now;
  const abs = Math.abs(diff);
  if (abs < 45_000) return "now";
  const mins = Math.round(abs / 60_000);
  let text: string;
  if (mins < 60) text = `${mins} min`;
  else if (mins < 48 * 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    text = m ? `${h}h ${m}m` : `${h}h`;
  } else {
    const d = Math.floor(mins / 1440);
    const h = Math.round((mins % 1440) / 60);
    text = h === 0 ? `${d} days` : h === 24 ? `${d + 1} days` : `${d}d ${h}h`;
  }
  return diff > 0 ? `in ${text}` : `${text} ago`;
}

/** Browser's IANA zone, falling back to UTC. */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** All IANA zones the browser knows, with `current` guaranteed to be present. */
export function timeZoneOptions(current: string): string[] {
  let zones: string[] = [];
  try {
    zones = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.("timeZone") ?? [];
  } catch {
    zones = [];
  }
  const set = new Set(zones);
  set.add("UTC");
  if (current) set.add(current);
  return [...set].sort((a, b) => (a === "UTC" ? -1 : b === "UTC" ? 1 : a.localeCompare(b)));
}
