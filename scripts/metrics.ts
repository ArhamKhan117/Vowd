// Real-use metrics per event, straight from the database, for reporting what happened at a
// session (no names or emails). Prints Markdown, or JSON with --json.
//   npx tsx scripts/metrics.ts [slug ...] [--json]
// Show-up is reported as a description only: the bonds are test CKB from Vowd's treasury.
import { getContext } from "../src/lib/server/context";
import type { EventRow } from "../src/lib/server/db/rows";

interface Metrics {
  slug: string;
  title: string;
  startsAt: string;
  capacity: number;
  pageOpens: number;
  rsvpStarts: number;
  rsvps: number;
  waitlisted: number;
  locksCompleted: number;
  lockShareOfStarts: string;
  medianSecondsToLock: number | null;
  freeReleases: number;
  lateReleases: number;
  waitlistPromotions: number;
  checkIns: Record<string, number>;
  stayed: number;
  noShowsKept: number;
  returned: number;
  medianReleaseLatencyMs: number | null;
  repeatGuests: number;
  failures: { holdsFailed: number; stuckPayments: number; alarms: number };
}

function median(xs: number[]): number | null {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
}

function metricsFor(ctx: ReturnType<typeof getContext>, ev: EventRow): Metrics {
  const one = (sql: string, ...p: unknown[]) => (ctx.db.prepare(sql).get(...p) as { n: number }).n;
  const funnel = (kind: string) => one("SELECT COUNT(DISTINCT session) AS n FROM funnel_events WHERE event_id = ? AND kind = ?", ev.id, kind);
  const rsvps = one("SELECT COUNT(*) AS n FROM rsvps WHERE event_id = ?", ev.id);
  const lockTimes = (
    ctx.db
      .prepare(
        `SELECT MIN(h.received_at) - r.created_at AS ms FROM holds h JOIN rsvps r ON r.id = h.rsvp_id
         WHERE r.event_id = ? AND h.received_at IS NOT NULL GROUP BY r.id`,
      )
      .all(ev.id) as { ms: number }[]
  ).map((r) => r.ms);
  const checkIns = Object.fromEntries(
    (ctx.db.prepare("SELECT c.method, COUNT(*) AS n FROM checkins c JOIN rsvps r ON r.id = c.rsvp_id WHERE r.event_id = ? GROUP BY c.method").all(ev.id) as { method: string; n: number }[]).map(
      (r) => [r.method, r.n],
    ),
  );
  const latencies = (
    ctx.db
      .prepare("SELECT h.release_latency_ms AS ms FROM holds h JOIN rsvps r ON r.id = h.rsvp_id WHERE r.event_id = ? AND h.release_latency_ms IS NOT NULL")
      .all(ev.id) as { ms: number }[]
  ).map((r) => r.ms);
  const starts = funnel("rsvp_start") || rsvps;
  return {
    slug: ev.slug,
    title: ev.title,
    startsAt: new Date(ev.starts_at).toISOString(),
    capacity: ev.capacity,
    pageOpens: funnel("page_open"),
    rsvpStarts: starts,
    rsvps,
    waitlisted: one("SELECT COUNT(*) AS n FROM rsvps WHERE event_id = ? AND (state = 'waitlisted' OR waitlist_position IS NOT NULL)", ev.id),
    locksCompleted: lockTimes.length,
    lockShareOfStarts: starts ? `${Math.round((lockTimes.length / starts) * 100)}%` : "n/a",
    medianSecondsToLock: median(lockTimes) === null ? null : Math.round(median(lockTimes)! / 1000),
    freeReleases: one("SELECT COUNT(*) AS n FROM rsvps WHERE event_id = ? AND state = 'released' AND late_release = 0", ev.id),
    lateReleases: one("SELECT COUNT(*) AS n FROM rsvps WHERE event_id = ? AND late_release = 1", ev.id),
    waitlistPromotions: one("SELECT COUNT(*) AS n FROM audit_log a JOIN rsvps r ON r.id = a.entity_id WHERE a.entity = 'rsvp' AND r.event_id = ? AND a.action LIKE '%offer%'", ev.id),
    checkIns,
    stayed: one("SELECT COUNT(*) AS n FROM checkins c JOIN rsvps r ON r.id = c.rsvp_id WHERE r.event_id = ? AND c.stayed_at IS NOT NULL", ev.id),
    noShowsKept: one("SELECT COUNT(*) AS n FROM rsvps WHERE event_id = ? AND state = 'kept'", ev.id),
    returned: one("SELECT COUNT(*) AS n FROM rsvps WHERE event_id = ? AND state = 'returned'", ev.id),
    medianReleaseLatencyMs: median(latencies),
    repeatGuests: one(
      "SELECT COUNT(*) AS n FROM rsvps r WHERE r.event_id = ? AND EXISTS (SELECT 1 FROM rsvps o WHERE o.guest_id = r.guest_id AND o.event_id != r.event_id AND o.created_at < r.created_at)",
      ev.id,
    ),
    failures: {
      holdsFailed: one("SELECT COUNT(*) AS n FROM holds h JOIN rsvps r ON r.id = h.rsvp_id WHERE r.event_id = ? AND h.state = 'failed'", ev.id),
      stuckPayments: one("SELECT COUNT(*) AS n FROM holds h JOIN rsvps r ON r.id = h.rsvp_id WHERE r.event_id = ? AND h.cancel_reason = 'stuck_payment'", ev.id),
      alarms: one("SELECT COUNT(*) AS n FROM alarms WHERE (scope = 'event' AND scope_id = ?) OR (scope = 'hold' AND scope_id IN (SELECT h.id FROM holds h JOIN rsvps r ON r.id = h.rsvp_id WHERE r.event_id = ?))", ev.id, ev.id),
    },
  };
}

const ctx = getContext("script");
const slugs = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const events = (slugs.length
  ? slugs.map((s) => ctx.db.prepare("SELECT * FROM events WHERE slug = ?").get(s))
  : ctx.db.prepare("SELECT * FROM events WHERE status IN ('published', 'completed') ORDER BY starts_at").all()
).filter(Boolean) as EventRow[];
const all = events.map((ev) => metricsFor(ctx, ev));
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(all, null, 2));
} else {
  for (const m of all) {
    console.log(`## ${m.title} (${m.slug}), ${m.startsAt}`);
    console.log(`- Page opens ${m.pageOpens}; RSVP starts ${m.rsvpStarts}; RSVPs ${m.rsvps} for ${m.capacity} seats; waitlisted ${m.waitlisted}`);
    console.log(`- Locks completed ${m.locksCompleted} (${m.lockShareOfStarts} of starts); median time from RSVP to held ${m.medianSecondsToLock ?? "n/a"} s`);
    console.log(`- Free releases ${m.freeReleases}; late releases ${m.lateReleases}; waitlist promotions ${m.waitlistPromotions}`);
    console.log(`- Check-ins ${JSON.stringify(m.checkIns)}; stayed ${m.stayed}; no-shows kept ${m.noShowsKept}; returned ${m.returned}`);
    console.log(`- Median release latency on the guest's screen ${m.medianReleaseLatencyMs ?? "n/a"} ms; repeat guests ${m.repeatGuests}`);
    console.log(`- Failures: holds failed ${m.failures.holdsFailed}, stuck payments ${m.failures.stuckPayments}, alarms ${m.failures.alarms}`);
    console.log("");
  }
}
