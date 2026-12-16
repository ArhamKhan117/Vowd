// The standing showcase events on testnet: created once, kept one to three days ahead, open to
// holds (inside the 72-hour lock window), and listed on the landing page.
import { describe, expect, it } from "vitest";
import type { EventRow } from "@/lib/server/db/rows";
import { SHOWCASE_EVENTS, ensureShowcaseEvents } from "@/lib/server/services/judge";
import { publicFeed } from "@/lib/server/services/public-feed";
import { LOCK_WINDOW_LEAD_MS } from "@/lib/shared/timing";
import { HOUR, makeTestEnv, seedHost } from "../helpers/ctx";

function rows(env: ReturnType<typeof makeTestEnv>): EventRow[] {
  return SHOWCASE_EVENTS.map((s) => env.ctx.db.prepare("SELECT * FROM events WHERE slug = ?").get(s.slug) as EventRow);
}

describe("showcase events", () => {
  it("creates each once as a published sandbox event inside the lock window", () => {
    const env = makeTestEnv();
    const host = seedHost(env, { email: "demo-host@vowd.local" });
    expect(ensureShowcaseEvents(env.ctx, host)).toBe(SHOWCASE_EVENTS.length);
    expect(ensureShowcaseEvents(env.ctx, host)).toBe(0);
    for (const e of rows(env)) {
      expect(e.status).toBe("published");
      expect(e.hold_profile).toBe("judge_sandbox");
      expect(e.starts_at - env.clock.now()).toBeLessThan(LOCK_WINDOW_LEAD_MS);
      expect(e.release_cutoff_at).toBeLessThan(e.starts_at);
    }
    expect(publicFeed(env.ctx).upcoming.map((e) => e.slug)).toEqual(expect.arrayContaining(SHOWCASE_EVENTS.map((s) => s.slug)));
  });

  it("moves an event forward a day before it gets close, so it is always ahead", () => {
    const env = makeTestEnv();
    const host = seedHost(env, { email: "demo-host@vowd.local" });
    ensureShowcaseEvents(env.ctx, host);
    for (let i = 0; i < 10; i++) {
      env.clock.advance(12 * HOUR);
      ensureShowcaseEvents(env.ctx, host);
      for (const e of rows(env)) {
        const ahead = e.starts_at - env.clock.now();
        expect(ahead).toBeGreaterThanOrEqual(6 * HOUR);
        expect(ahead).toBeLessThan(LOCK_WINDOW_LEAD_MS);
      }
    }
  });
});
