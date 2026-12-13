// Recurring series: weekly / every 2 weeks / monthly copies that keep the wall-clock time in the
// event's zone across daylight-saving changes; drafts by default; grouped by series id.
import { describe, expect, it, vi } from "vitest";
import type { Ctx } from "@/lib/server/context";
import type { DashboardDto, HostEventDto, RepeatEventResponse } from "@/lib/shared/api";
import { seriesTimes, shiftWallTime } from "@/lib/shared/series";
import { utcToWallTime } from "@/components/host/time";
import { createEvent, getEvent } from "@/lib/server/services/events";
import { reliability } from "@/lib/server/services/tickets";
import { body, hostEnv, hostRequest, params, seedEvent, seedRsvp, type HostEnv } from "../api/host/helpers";
import { HOUR } from "../helpers/ctx";

const holder = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/server/context", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/server/context")>();
  return { ...mod, getContext: () => holder.ctx as Ctx };
});

const repeat = await import("@/app/api/host/events/[id]/repeat/route");
const seriesPublish = await import("@/app/api/host/events/[id]/series-publish/route");
const eventsRoute = await import("@/app/api/host/events/route");
const dashboard = await import("@/app/api/host/events/[id]/dashboard/route");

const DAY = 24 * HOUR;

describe("series: wall-clock maths", () => {
  it("steps weekly, every 2 weeks and monthly, clamping the 31st to the end of shorter months", () => {
    expect(shiftWallTime("2026-12-16T18:00", "weekly", 1)).toBe("2026-12-23T18:00");
    expect(shiftWallTime("2026-12-16T18:00", "weekly", 3)).toBe("2027-01-06T18:00");
    expect(shiftWallTime("2026-12-16T18:00", "biweekly", 2)).toBe("2027-01-13T18:00");
    expect(shiftWallTime("2027-01-31T19:30", "monthly", 1)).toBe("2027-02-28T19:30");
    // Each copy comes from the original, so March is back on the 31st.
    expect(shiftWallTime("2027-01-31T19:30", "monthly", 2)).toBe("2027-03-31T19:30");
    expect(shiftWallTime("2027-01-31T19:30", "monthly", 3)).toBe("2027-04-30T19:30");
    expect(shiftWallTime("2028-01-30T10:00", "monthly", 1)).toBe("2028-02-29T10:00");
    expect(shiftWallTime("2026-11-15T09:00", "monthly", 12)).toBe("2027-11-15T09:00");
  });

  it("keeps 18:00 in Berlin across the end of summer time (25 Oct 2026)", () => {
    const tz = "Europe/Berlin";
    const start = Date.parse("2026-10-17T16:00:00Z"); // Sat 18:00 CEST
    const cutoff = start - DAY; // Fri 18:00 CEST
    const doors = start + 30 * 60_000;
    const k2 = seriesTimes(start, { endsAt: start + 2 * HOUR, releaseCutoffAt: cutoff, doorsCloseAt: doors, quorumDecideAt: null }, tz, "weekly", 2);
    expect(utcToWallTime(k2.startsAt, tz)).toBe("2026-10-31T18:00");
    expect(k2.startsAt).toBe(Date.parse("2026-10-31T17:00:00Z")); // now CET, UTC+1
    expect(utcToWallTime(k2.endsAt!, tz)).toBe("2026-10-31T20:00");
    expect(utcToWallTime(k2.releaseCutoffAt!, tz)).toBe("2026-10-30T18:00");
    expect(utcToWallTime(k2.doorsCloseAt!, tz)).toBe("2026-10-31T18:30");
    expect(k2.quorumDecideAt).toBeNull();
  });

  it("keeps wall-clock distances when the change falls between the cutoff and the start", () => {
    const tz = "Europe/Berlin";
    const start = Date.parse("2026-10-18T16:00:00Z"); // Sun 18 Oct 18:00 CEST
    const cutoff = Date.parse("2026-10-17T16:00:00Z"); // Sat 17 Oct 18:00 CEST
    const k1 = seriesTimes(start, { releaseCutoffAt: cutoff }, tz, "weekly", 1);
    expect(utcToWallTime(k1.startsAt, tz)).toBe("2026-10-25T18:00");
    expect(utcToWallTime(k1.releaseCutoffAt!, tz)).toBe("2026-10-24T18:00");
    // 24 hours on the wall clock, 25 real hours: the clocks went back in between.
    expect(k1.startsAt - k1.releaseCutoffAt!).toBe(25 * HOUR);
  });

  it("keeps 19:00 in New York monthly across the start of daylight time (8 Mar 2026)", () => {
    const tz = "America/New_York";
    const start = Date.parse("2026-02-11T00:00:00Z"); // Tue 10 Feb 19:00 EST
    const k1 = seriesTimes(start, { endsAt: start + HOUR }, tz, "monthly", 1);
    expect(utcToWallTime(k1.startsAt, tz)).toBe("2026-03-10T19:00");
    expect(k1.startsAt).toBe(Date.parse("2026-03-10T23:00:00Z")); // EDT, UTC-4
    expect(utcToWallTime(k1.endsAt!, tz)).toBe("2026-03-10T20:00");
  });

  it("keeps seconds that a seeded event carries", () => {
    const start = Date.parse("2026-12-16T18:00:07Z");
    expect(seriesTimes(start, {}, "UTC", "weekly", 1).startsAt).toBe(start + 7 * DAY);
  });
});

describe("series: repeat", () => {
  function source(env: HostEnv) {
    holder.ctx = env.ctx;
    const tz = "Europe/Berlin";
    // Sat 17 Oct 2026 18:00 CEST; the clock (T0, 15 Dec 2026) is moved back so it is in the future.
    env.clock.t = Date.parse("2026-10-15T10:00:00Z");
    const start = Date.parse("2026-10-17T16:00:00Z");
    return createEvent(env.ctx, env.host, {
      title: "Builders night",
      description: "Bring a laptop",
      startsAt: start,
      endsAt: start + 2 * HOUR,
      timezone: tz,
      kind: "in_person",
      place: "iHub",
      capacity: 12,
      bondCkb: 50,
      costBasis: "Pizza",
      releaseCutoffAt: start - DAY,
      graceMinutes: 30,
      lumaUrl: "https://lu.ma/builders",
      quorumMin: 5,
      quorumDecideAt: start - DAY,
      doorsCloseAt: start + 30 * 60_000,
    });
  }

  it("creates drafts with the same settings at shifted wall-clock times, sharing a series id", async () => {
    const env = hostEnv();
    const src = source(env);
    const res = await repeat.POST(hostRequest(env, `/api/host/events/${src.id}/repeat`, { body: { frequency: "weekly", count: 3, publish: false } }), params({ id: src.id }));
    expect(res.status).toBe(201);
    const out = await body<RepeatEventResponse>(res);
    expect(out.created).toHaveLength(3);
    expect(out.notPublished).toEqual([]);
    expect(getEvent(env.ctx, src.id).series_id).toBe(out.seriesId);
    const walls = out.created.map((c) => utcToWallTime(c.startsAt, "Europe/Berlin"));
    expect(walls).toEqual(["2026-10-24T18:00", "2026-10-31T18:00", "2026-11-07T18:00"]);
    for (const c of out.created) {
      const row = getEvent(env.ctx, c.id);
      expect(row).toMatchObject({
        status: "draft",
        series_id: out.seriesId,
        title: "Builders night",
        description: "Bring a laptop",
        capacity: 12,
        bond_shannons: src.bond_shannons,
        cost_basis: "Pizza",
        grace_minutes: 30,
        quorum_min: 5,
        quorum_met_at: null,
        quorum_failed_at: null,
        luma_url: "",
        code_secret_enc: null,
        venue_code_enc: null,
      });
      expect(row.slug).not.toBe(src.slug);
      expect(utcToWallTime(row.release_cutoff_at, "Europe/Berlin").slice(11)).toBe("18:00");
      expect(row.quorum_decide_at).toBe(row.release_cutoff_at);
      expect(row.doors_close_at! - row.starts_at).toBe(30 * 60_000);
      expect(row.ends_at - row.starts_at).toBe(2 * HOUR);
    }
    // Repeating again skips starts the series already has.
    const again = await body<RepeatEventResponse>(
      await repeat.POST(hostRequest(env, `/api/host/events/${src.id}/repeat`, { body: { frequency: "weekly", count: 4, publish: false } }), params({ id: src.id })),
    );
    expect(again.seriesId).toBe(out.seriesId);
    expect(again.created.map((c) => utcToWallTime(c.startsAt, "Europe/Berlin"))).toEqual(["2026-11-14T18:00"]);
  });

  it("publishes the copies when asked, or later all at once from the series", async () => {
    const env = hostEnv();
    const src = source(env);
    const published = await body<RepeatEventResponse>(
      await repeat.POST(hostRequest(env, `/api/host/events/${src.id}/repeat`, { body: { frequency: "biweekly", count: 2, publish: true } }), params({ id: src.id })),
    );
    expect(published.created.map((c) => c.status)).toEqual(["published", "published"]);
    const drafts = await body<RepeatEventResponse>(
      await repeat.POST(hostRequest(env, `/api/host/events/${src.id}/repeat`, { body: { frequency: "monthly", count: 2, publish: false } }), params({ id: src.id })),
    );
    expect(drafts.created.map((c) => c.status)).toEqual(["draft", "draft"]);
    const res = await seriesPublish.POST(hostRequest(env, `/api/host/events/${src.id}/series-publish`, { body: {} }), params({ id: src.id }));
    // The source itself is a draft too, so three drafts are published.
    expect(await body(res)).toEqual({ published: 3, notPublished: [] });
    const list = await body<HostEventDto[]>(await eventsRoute.GET(hostRequest(env, "/api/host/events")));
    expect(list.filter((e) => e.seriesId === published.seriesId)).toHaveLength(5);
    expect(list.every((e) => e.status === "published")).toBe(true);
    const dash = await body<DashboardDto>(await dashboard.GET(hostRequest(env, `/api/host/events/${src.id}/dashboard`), params({ id: src.id })));
    expect(dash.series?.map((s) => s.id)[0]).toBe(src.id);
    expect(dash.series).toHaveLength(5);
  });

  it("refuses more than 12 copies, an unknown frequency and a cancelled event", async () => {
    const env = hostEnv();
    const src = source(env);
    const call = (b: unknown) => repeat.POST(hostRequest(env, `/api/host/events/${src.id}/repeat`, { body: b }), params({ id: src.id }));
    expect((await call({ frequency: "weekly", count: 13, publish: false })).status).toBe(400);
    expect((await call({ frequency: "daily", count: 2, publish: false })).status).toBe(400);
    expect((await call({ frequency: "weekly", count: 0, publish: false })).status).toBe(400);
    env.clock.t = src.starts_at + 8 * DAY;
    const past = await call({ frequency: "weekly", count: 1, publish: false });
    expect(past.status).toBe(409);
    expect(((await past.json()) as { error: { message: string } }).error.message).toMatch(/start in the past/);
    env.clock.t = src.starts_at - DAY;
    env.ctx.db.prepare("UPDATE events SET status = 'cancelled' WHERE id = ?").run(src.id);
    expect((await call({ frequency: "weekly", count: 1, publish: false })).status).toBe(409);
    expect(env.ctx.db.prepare("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 1 });
  });

  it("the guest's 'showed up N of M' spans every event of a series", () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const a = seedEvent(env, env.host, { series_id: "s1" });
    const b = seedEvent(env, env.host, { series_id: "s1" });
    const c = seedEvent(env, env.host, { series_id: "s1" });
    const first = seedRsvp(env, a, { state: "checked_in" });
    seedRsvp(env, b, { state: "kept", guest_id: first.guest_id });
    seedRsvp(env, c, { state: "admitted_late", guest_id: first.guest_id });
    expect(reliability(env.ctx, first.guest_id)).toEqual({ attended: 2, total: 3 });
  });
});
