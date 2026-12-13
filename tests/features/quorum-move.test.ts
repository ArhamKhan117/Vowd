// Moving an event close to now must not put an undecided minimum-seats decision in the past.
import { describe, expect, it } from "vitest";
import { createEvent, getEvent, moveEvent } from "@/lib/server/services/events";
import { HOUR, makeTestEnv, seedHost } from "../helpers/ctx";


describe("moving an event with a minimum", () => {
  it("refuses a move that leaves no time for the decision, and changes nothing", async () => {
    const env = makeTestEnv();
    const host = seedHost(env, { mode: "fallback" });
    const now = env.clock.now();
    const created = createEvent(env.ctx, host, {
      title: "Minimum move",
      description: "",
      startsAt: now + 10 * HOUR,
      endsAt: now + 11 * HOUR,
      timezone: "UTC",
      kind: "in_person",
      place: "Room",
      capacity: 10,
      bondCkb: 10,
      releaseCutoffAt: now + 8 * HOUR,
      graceMinutes: 30,
      quorumMin: 3,
      quorumDecideAt: now + 9 * HOUR,
    } as Parameters<typeof createEvent>[2]);
    const ev = getEvent(env.ctx, created.id)!;
    await expect(moveEvent(env.ctx, host, ev, { startsAt: now + 90_000, endsAt: now + HOUR })).rejects.toThrow(/no time to decide/);
    expect(getEvent(env.ctx, created.id)!.quorum_decide_at).toBe(ev.quorum_decide_at);
    expect(getEvent(env.ctx, created.id)!.starts_at).toBe(ev.starts_at);
  });

  it("still allows a move with room for the decision", async () => {
    const env = makeTestEnv();
    const host = seedHost(env, { mode: "fallback" });
    const now = env.clock.now();
    const created = createEvent(env.ctx, host, {
      title: "Minimum move later",
      description: "",
      startsAt: now + 10 * HOUR,
      endsAt: now + 11 * HOUR,
      timezone: "UTC",
      kind: "in_person",
      place: "Room",
      capacity: 10,
      bondCkb: 10,
      releaseCutoffAt: now + 8 * HOUR,
      graceMinutes: 30,
      quorumMin: 3,
      quorumDecideAt: now + 9 * HOUR,
    } as Parameters<typeof createEvent>[2]);
    const ev = getEvent(env.ctx, created.id)!;
    await moveEvent(env.ctx, host, ev, { startsAt: now + 12 * HOUR, endsAt: now + 13 * HOUR });
    expect(getEvent(env.ctx, created.id)!.quorum_decide_at).toBe(ev.quorum_decide_at! + 2 * HOUR);
  });
});
