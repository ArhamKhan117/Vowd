// The landing page's live strip: network-wide totals and the next open events. Only events anyone
// may join are listed (never on mainnet, which is invite only), and never a demo host account's
// test events; Vowd's own standing demo events (judge and showcase, hold profile judge_sandbox) are.
// Nothing personal is exposed.
import type { PublicFeedDto } from "@/lib/shared/api";
import { isAssetId } from "@/lib/shared/assets";
import { networkOf } from "@/lib/shared/network";
import type { Ctx } from "../context";
import type { EventRow } from "../db/rows";
import { seatsTaken } from "./waitlist";

const UPCOMING_LIMIT = 6;

export function publicFeed(ctx: Pick<Ctx, "db" | "config" | "clock">): PublicFeedDto {
  const count = (sql: string): number => (ctx.db.prepare(sql).get() as { n: number }).n;
  const totals = {
    events: count("SELECT COUNT(*) AS n FROM events WHERE status != 'draft'"),
    rsvps: count("SELECT COUNT(*) AS n FROM rsvps WHERE state NOT IN ('waitlisted', 'offered', 'cancelled')"),
    holdsLive: count("SELECT COUNT(*) AS n FROM holds WHERE state = 'held'"),
    checkedIn: count("SELECT COUNT(*) AS n FROM rsvps WHERE state = 'checked_in'"),
    kept: count("SELECT COUNT(*) AS n FROM rsvps WHERE state = 'kept'"),
  };
  if (networkOf(ctx.config.FIBER_MODE) === "mainnet") return { totals, upcoming: [] };

  const rows = ctx.db
    .prepare(
      `SELECT e.* FROM events e JOIN hosts h ON h.id = e.host_id
       WHERE e.status = 'published' AND e.invite_code IS NULL AND e.ends_at > ?
         AND (h.email NOT LIKE '%@demo.vowd' OR e.hold_profile = 'judge_sandbox')
       ORDER BY e.starts_at ASC LIMIT ?`,
    )
    .all(ctx.clock.now(), UPCOMING_LIMIT) as EventRow[];
  return {
    totals,
    upcoming: rows.map((e) => ({
      slug: e.slug,
      title: e.title,
      startsAt: e.starts_at,
      endsAt: e.ends_at,
      timezone: e.timezone,
      kind: e.kind,
      place: e.kind === "in_person" ? e.place : "",
      capacity: e.capacity,
      seatsTaken: seatsTaken(ctx, e.id),
      bondShannons: e.bond_shannons,
      bondAsset: isAssetId(e.bond_asset) ? e.bond_asset : "ckb",
    })),
  };
}
