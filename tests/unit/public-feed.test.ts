// The landing page's feed lists only open events from real hosts (plus the judge event), and
// nothing on mainnet.
import { describe, expect, it } from "vitest";
import { publicFeed } from "@/lib/server/services/public-feed";
import { HOUR, makeTestEnv, seedEvent, seedHost, seedRsvp } from "../helpers/ctx";

describe("public feed", () => {
  it("lists published, open, future events in start order and counts seats", () => {
    const env = makeTestEnv();
    const host = seedHost(env);
    const later = seedEvent(env, host, { status: "published", title: "Later", starts_at: env.clock.now() + 48 * HOUR, ends_at: env.clock.now() + 49 * HOUR });
    const sooner = seedEvent(env, host, { status: "published", title: "Sooner" });
    seedRsvp(env, sooner, { state: "held" });
    seedEvent(env, host, { status: "draft", title: "Draft" });
    seedEvent(env, host, { status: "published", title: "Invite", invite_code: "abc" });
    seedEvent(env, host, { status: "published", title: "Past", starts_at: env.clock.now() - 3 * HOUR, ends_at: env.clock.now() - 2 * HOUR });

    const feed = publicFeed(env.ctx);
    expect(feed.upcoming.map((e) => e.title)).toEqual(["Sooner", "Later"]);
    expect(feed.upcoming[0]!.seatsTaken).toBe(1);
    expect(later.slug).toBe(feed.upcoming[1]!.slug);
    expect(feed.totals.rsvps).toBe(1);
  });

  it("hides demo host accounts' events but lists Vowd's own sandbox events", () => {
    const env = makeTestEnv();
    const demo = seedHost(env, { email: "visitor-1@demo.vowd" });
    seedEvent(env, demo, { status: "published", title: "Someone's test" });
    seedEvent(env, demo, { status: "published", title: "Judge", slug: "judge-demo", hold_profile: "judge_sandbox" });
    expect(publicFeed(env.ctx).upcoming.map((e) => e.title)).toEqual(["Judge"]);
  });

  it("lists nothing on mainnet", () => {
    const env = makeTestEnv();
    const host = seedHost(env);
    seedEvent(env, host, { status: "published" });
    const mainnet = { ...env.ctx, config: { ...env.ctx.config, FIBER_MODE: "mainnet" as const } };
    expect(publicFeed(mainnet).upcoming).toEqual([]);
    expect(publicFeed(mainnet).totals.events).toBe(1);
  });
});
