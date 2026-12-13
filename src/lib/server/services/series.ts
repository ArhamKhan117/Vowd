// Recurring series. "Repeat" copies an event weekly, every 2 weeks or monthly with the same
// settings at shifted times (wall-clock time kept in the event's zone, see shared/series.ts).
// Copies are drafts unless the host publishes them; every event of a series shares series_id, so
// the host console can group them. A guest's "showed up N of M" counts RSVPs across all events,
// so it spans a series with no extra work.
import { z } from "zod";
import type { RepeatEventResponse, SeriesEventDto } from "@/lib/shared/api";
import { MAX_REPEAT_COUNT, seriesTimes } from "@/lib/shared/series";
import { audit } from "../audit";
import type { Ctx } from "../context";
import { randomId } from "../crypto";
import { tx } from "../db";
import type { EventRow, HostRow } from "../db/rows";
import { HttpError } from "../http";
import { createEvent, getEvent, publishEvent, rowToInput } from "./events";

export const repeatSchema = z.object({
  frequency: z.enum(["weekly", "biweekly", "monthly"]),
  count: z.number().int().min(1, "Repeat at least once").max(MAX_REPEAT_COUNT, `Repeat at most ${MAX_REPEAT_COUNT} times`),
  publish: z.boolean(),
});
export type RepeatInput = z.infer<typeof repeatSchema>;

function seriesDto(ev: Pick<EventRow, "id" | "slug" | "title" | "starts_at" | "ends_at" | "timezone" | "status">): SeriesEventDto {
  return { id: ev.id, slug: ev.slug, title: ev.title, startsAt: ev.starts_at, endsAt: ev.ends_at, timezone: ev.timezone, status: ev.status };
}

/** Every event of a series, earliest first. */
export function seriesEvents(ctx: Pick<Ctx, "db">, seriesId: string): SeriesEventDto[] {
  const rows = ctx.db
    .prepare("SELECT id, slug, title, starts_at, ends_at, timezone, status FROM events WHERE series_id = ? ORDER BY starts_at, id")
    .all(seriesId) as Pick<EventRow, "id" | "slug" | "title" | "starts_at" | "ends_at" | "timezone" | "status">[];
  return rows.map(seriesDto);
}

/**
 * Creates `count` copies of the event. All copies are created in one transaction (all or none);
 * a copy that would start at the same moment as an event already in the series is skipped.
 */
export async function repeatEvent(ctx: Ctx, host: HostRow, ev: EventRow, input: RepeatInput): Promise<RepeatEventResponse> {
  if (ev.status === "cancelled") throw new HttpError(409, "event_closed", "A cancelled event can't be repeated.");
  const created = tx(ctx.db, (): EventRow[] => {
    const seriesId = ev.series_id ?? randomId();
    if (!ev.series_id) {
      ctx.db.prepare("UPDATE events SET series_id = ?, version = version + 1, updated_at = ? WHERE id = ? AND series_id IS NULL").run(seriesId, ctx.clock.now(), ev.id);
    }
    const taken = new Set(seriesEvents(ctx, seriesId).map((e) => e.startsAt));
    const out: EventRow[] = [];
    for (let k = 1; k <= input.count; k++) {
      const t = seriesTimes(
        ev.starts_at,
        { endsAt: ev.ends_at, releaseCutoffAt: ev.release_cutoff_at, quorumDecideAt: ev.quorum_decide_at, doorsCloseAt: ev.doors_close_at },
        ev.timezone,
        input.frequency,
        k,
      );
      if (taken.has(t.startsAt)) continue;
      if (t.startsAt <= ctx.clock.now()) {
        throw new HttpError(409, "copy_in_past", "Some copies would start in the past. Repeat from a more recent event of the series.");
      }
      const copy = createEvent(ctx, host, {
        ...rowToInput(ev),
        startsAt: t.startsAt,
        endsAt: t.endsAt!,
        releaseCutoffAt: t.releaseCutoffAt!,
        quorumDecideAt: t.quorumDecideAt,
        doorsCloseAt: t.doorsCloseAt,
        // A Luma link names one Luma event; copies are new events.
        lumaUrl: "",
      });
      ctx.db.prepare("UPDATE events SET series_id = ? WHERE id = ?").run(seriesId, copy.id);
      taken.add(t.startsAt);
      out.push(getEvent(ctx, copy.id));
    }
    audit(ctx, `host:${host.id}`, "event", ev.id, "repeated", { series: seriesId, frequency: input.frequency, copies: out.length });
    return out;
  });
  const notPublished = input.publish ? await publishAll(ctx, host, created) : [];
  const seriesId = getEvent(ctx, ev.id).series_id!;
  return { seriesId, created: created.map((c) => seriesDto(getEvent(ctx, c.id))), notPublished };
}

async function publishAll(ctx: Ctx, host: HostRow, events: EventRow[]): Promise<RepeatEventResponse["notPublished"]> {
  const failed: RepeatEventResponse["notPublished"] = [];
  for (const e of events) {
    try {
      await publishEvent(ctx, host, getEvent(ctx, e.id));
    } catch (err) {
      failed.push({ id: e.id, reason: err instanceof Error ? err.message : "Could not publish" });
    }
  }
  return failed;
}

/** Publishes every draft in the event's series. */
export async function publishSeries(ctx: Ctx, host: HostRow, ev: EventRow): Promise<{ published: number; notPublished: RepeatEventResponse["notPublished"] }> {
  if (!ev.series_id) throw new HttpError(409, "not_in_series", "This event is not part of a series.");
  const drafts = ctx.db.prepare("SELECT * FROM events WHERE series_id = ? AND host_id = ? AND status = 'draft' ORDER BY starts_at").all(ev.series_id, host.id) as EventRow[];
  const notPublished = await publishAll(ctx, host, drafts);
  return { published: drafts.length - notPublished.length, notPublished };
}
