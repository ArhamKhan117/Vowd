// The console summary returns every non-draft event's dashboard, with the same counts as the
// per-event dashboard, in one request.
import { describe, expect, it } from "vitest";
import { buildDashboard, hostSummary } from "@/lib/server/services/dashboard";
import { makeTestEnv, seedEvent, seedHost, seedRsvp } from "../helpers/ctx";

describe("host summary", () => {
  it("covers published events, skips drafts, and matches the event dashboard", async () => {
    const env = makeTestEnv();
    const host = seedHost(env);
    const other = seedHost(env);
    const ev = seedEvent(env, host, { status: "published" });
    seedRsvp(env, ev, { state: "checked_in" });
    seedRsvp(env, ev, { state: "reserved" });
    seedEvent(env, host, { status: "draft" });
    seedEvent(env, other, { status: "published" });

    const summary = await hostSummary(env.ctx, host);
    expect(summary.skipped).toBe(0);
    expect(summary.dashboards.map((d) => d.event.id)).toEqual([ev.id]);
    const single = await buildDashboard(env.ctx, host, ev);
    expect(summary.dashboards[0]!.counts).toEqual(single.counts);
    expect(summary.dashboards[0]!.rows.length).toBe(2);
  });

  it("answers for a host with no events", async () => {
    const env = makeTestEnv();
    const host = seedHost(env);
    expect(await hostSummary(env.ctx, host)).toMatchObject({ dashboards: [], skipped: 0 });
  });
});
