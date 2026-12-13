// Time formatting for guest screens. Event times are stored in UTC with the host's IANA zone;
// guests see their own local time first and the host's zone in brackets. One convention on every
// guest screen: spaced ranges ("16:00 - 18:00") and short zone labels ("GMT+3"), never IANA names. Pure functions: the
// viewer zone is passed in so tests (and server-offset clocks) stay deterministic.

const LOCALE = "en-GB";

export function viewerTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function parts(ms: number, tz: string, opts: Intl.DateTimeFormatOptions): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat(LOCALE, { timeZone: tz, ...opts }).formatToParts(ms)) out[p.type] = p.value;
  return out;
}

/** "Wed 16 Dec" */
export function formatDay(ms: number, tz: string): string {
  const p = parts(ms, tz, { weekday: "short", day: "numeric", month: "short" });
  return `${p.weekday} ${p.day} ${p.month}`;
}

/** "16:00" (24-hour clock) */
export function formatClock(ms: number, tz: string): string {
  const p = parts(ms, tz, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return `${p.hour}:${p.minute}`;
}

/** "UTC", "GMT+3", "CET" */
export function zoneLabel(ms: number, tz: string): string {
  return parts(ms, tz, { timeZoneName: "short" }).timeZoneName ?? tz;
}

/** "Wed 16 Dec, 16:00" */
export function formatDayTime(ms: number, tz: string): string {
  return `${formatDay(ms, tz)}, ${formatClock(ms, tz)}`;
}

/** "Wed 16 Dec, 16:00 UTC" */
export function formatDayTimeZone(ms: number, tz: string): string {
  return `${formatDayTime(ms, tz)} ${zoneLabel(ms, tz)}`;
}

function offsetKey(ms: number, tz: string): string {
  return `${formatDay(ms, tz)} ${formatClock(ms, tz)}`;
}

function range(startsAt: number, endsAt: number, tz: string): string {
  const sameDay = formatDay(startsAt, tz) === formatDay(endsAt, tz);
  return sameDay
    ? `${formatDayTime(startsAt, tz)} - ${formatClock(endsAt, tz)}`
    : `${formatDayTime(startsAt, tz)} to ${formatDayTime(endsAt, tz)}`;
}

export interface EventTimeText {
  /** "Wed 16 Dec, 16:00 - 18:00 GMT+3" */
  viewer: string;
  /** "(13:00 - 15:00 UTC)", or null when the viewer is in the host's zone. */
  host: string | null;
}

/** "Wed 16 Dec, 16:00 - 18:00 GMT+3" and the host's "(13:00 - 15:00 UTC)". */
export function describeEventTime(a: { startsAt: number; endsAt: number; hostZone: string; viewerZone: string }): EventTimeText {
  const sameZone =
    offsetKey(a.startsAt, a.hostZone) === offsetKey(a.startsAt, a.viewerZone) &&
    offsetKey(a.endsAt, a.hostZone) === offsetKey(a.endsAt, a.viewerZone);
  const viewer = `${range(a.startsAt, a.endsAt, a.viewerZone)} ${zoneLabel(a.startsAt, a.viewerZone)}`;
  if (sameZone) return { viewer, host: null };
  const sameHostDay = formatDay(a.startsAt, a.hostZone) === formatDay(a.startsAt, a.viewerZone);
  const hostStart = sameHostDay ? formatClock(a.startsAt, a.hostZone) : formatDayTime(a.startsAt, a.hostZone);
  // An event that crosses midnight in the host's zone names both days: "23:00 to Sun 13 Dec, 22:00".
  const endsSameDay = formatDay(a.startsAt, a.hostZone) === formatDay(a.endsAt, a.hostZone);
  const hostEnd = endsSameDay ? ` - ${formatClock(a.endsAt, a.hostZone)}` : ` to ${formatDayTime(a.endsAt, a.hostZone)}`;
  return { viewer, host: `(${hostStart}${hostEnd} ${zoneLabel(a.startsAt, a.hostZone)})` };
}

/** "1:59:59" style countdown with hours, for the 2-hour claim window. */
export function formatCountdown(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(sec).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${m}:${ss}`;
}
