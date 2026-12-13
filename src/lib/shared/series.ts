// Recurring series: when each copy of an event happens. Copies keep the event's wall-clock time in
// its own time zone, so a weekly 18:00 meetup stays at 18:00 across a daylight-saving change.
// Copy k is always computed from the original (never from the copy before it), and a monthly
// event on the 31st falls on the last day of shorter months. Pure: no clock reads.
import { utcToWallTime, wallTimeToUtc } from "@/components/host/time";
import type { RepeatFrequency } from "./api";
import { MINUTE_MS } from "./units";

export const MAX_REPEAT_COUNT = 12;

const WALL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

/** "2026-12-16T18:00" read as if it were UTC, so wall-clock arithmetic is plain addition. */
function wallMs(local: string): number {
  const m = WALL_RE.exec(local);
  if (!m) throw new Error(`bad wall time ${local}`);
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
}

function wallString(ms: number): string {
  return new Date(ms).toISOString().slice(0, 16);
}

/** The wall-clock start of copy `k` (1 = the first copy). */
export function shiftWallTime(local: string, frequency: RepeatFrequency, k: number): string {
  const base = new Date(wallMs(local));
  if (frequency === "weekly" || frequency === "biweekly") {
    const days = (frequency === "weekly" ? 7 : 14) * k;
    return wallString(base.getTime() + days * 24 * 60 * MINUTE_MS);
  }
  const y = base.getUTCFullYear();
  const month = base.getUTCMonth() + k;
  const lastDay = new Date(Date.UTC(y, month + 1, 0)).getUTCDate();
  const day = Math.min(base.getUTCDate(), lastDay);
  return wallString(Date.UTC(y, month, day, base.getUTCHours(), base.getUTCMinutes()));
}

/**
 * Moves a set of instants to copy `k`: the start moves by the calendar step in `timeZone`, and
 * every other instant keeps its wall-clock distance from the start (a cutoff "the day before at
 * 18:00" stays the day before at 18:00). Null entries stay null.
 */
export function seriesTimes<K extends string>(
  startsAt: number,
  others: Record<K, number | null>,
  timeZone: string,
  frequency: RepeatFrequency,
  k: number,
): { startsAt: number } & Record<K, number | null> {
  const startWall = utcToWallTime(startsAt, timeZone);
  const newStartWall = wallMs(shiftWallTime(startWall, frequency, k));
  const toUtc = (wall: number, original: number): number => {
    const utc = wallTimeToUtc(wallString(wall), timeZone);
    if (utc === null) throw new Error(`cannot place ${wallString(wall)} in ${timeZone}`);
    // Wall-clock strings drop seconds; zone offsets are whole minutes, so add them back as they were.
    return utc + (((original % MINUTE_MS) + MINUTE_MS) % MINUTE_MS);
  };
  const out = { startsAt: toUtc(newStartWall, startsAt) } as { startsAt: number } & Record<K, number | null>;
  for (const key of Object.keys(others) as K[]) {
    const v = others[key];
    if (v === null) {
      (out as Record<K, number | null>)[key] = null;
      continue;
    }
    const offset = wallMs(utcToWallTime(v, timeZone)) - wallMs(startWall);
    (out as Record<K, number | null>)[key] = toUtc(newStartWall + offset, v);
  }
  return out;
}
