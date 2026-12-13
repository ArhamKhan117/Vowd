import { describe, expect, it } from "vitest";
import { runSeats } from "@/lib/server/jobs/seats";
import { makeTestEnv, seedEvent, seedHost, seedRsvp } from "../helpers/ctx";
import { emails, hold, lockOnly, rsvp } from "./helpers";

const MIN = 60_000;

describe("seat leases and waitlist", () => {
  it("frees a seat whose setup lease expired without a hold and offers it to the next in line", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 1 });
    const slow = seedRsvp(env, ev, { seat_lease_expires_at: env.clock.now() + 15 * MIN });
    const waiting = seedRsvp(env, ev, { state: "waitlisted", seat_lease_expires_at: null, waitlist_position: 1 });

    env.clock.advance(15 * MIN - 1);
    await runSeats(env.ctx);
    expect(rsvp(env, slow.id).state).toBe("reserved");

    env.clock.advance(2);
    const rep = await runSeats(env.ctx);
    expect(rep.changed).toBeGreaterThanOrEqual(1);
    const freed = rsvp(env, slow.id);
    expect(freed.state).toBe("waitlisted");
    expect(freed.waitlist_position).toBe(2);
    expect(freed.seat_lease_expires_at).toBeNull();
    const promoted = rsvp(env, waiting.id);
    expect(promoted.state).toBe("offered");
    expect(promoted.offer_expires_at).toBe(env.clock.now() + 2 * 60 * MIN);
    expect(emails(env)).toHaveLength(1);
  });

  it("keeps the seat while nobody is waiting, and never frees a seat with a live hold", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 3 });
    const alone = seedRsvp(env, ev, { seat_lease_expires_at: env.clock.now() + 15 * MIN });
    const locking = seedRsvp(env, ev, { seat_lease_expires_at: env.clock.now() + 15 * MIN });
    const plan = await lockOnly(env, locking.id);
    env.clock.advance(16 * MIN);
    await runSeats(env.ctx);
    expect(rsvp(env, alone.id).state).toBe("reserved");
    expect(rsvp(env, locking.id).state).toBe("locking");
    expect(hold(env, plan.holdId).state).toBe("invoice_open");
  });

  it("returns an RSVP stranded in locking after its lock attempt failed, then frees the seat", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 1 });
    const stuck = seedRsvp(env, ev, { seat_lease_expires_at: env.clock.now() + 15 * MIN });
    const plan = await lockOnly(env, stuck.id);
    // A failed attempt whose RSVP was never moved back (what a partial write would leave).
    env.ctx.db.prepare("UPDATE holds SET state = 'failed' WHERE id = ?").run(plan.holdId);
    const waiting = seedRsvp(env, ev, { state: "waitlisted", seat_lease_expires_at: null, waitlist_position: 1 });

    env.clock.advance(16 * MIN);
    await runSeats(env.ctx);
    expect(rsvp(env, stuck.id).state).toBe("waitlisted");
    expect(rsvp(env, waiting.id).state).toBe("offered");
  });

  it("expires unclaimed offers and offers any free seat a missed promotion left behind", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 1 });
    const offered = seedRsvp(env, ev, {
      state: "offered",
      seat_lease_expires_at: null,
      offer_expires_at: env.clock.now() + 2 * 60 * MIN,
      waitlist_position: 1,
    });
    const next = seedRsvp(env, ev, { state: "waitlisted", seat_lease_expires_at: null, waitlist_position: 2 });
    env.clock.advance(2 * 60 * MIN);
    await runSeats(env.ctx);
    expect(rsvp(env, offered.id).state).toBe("waitlisted");
    expect(rsvp(env, next.id).state).toBe("offered");

    // A second event with a free seat and a queue nobody promoted.
    const other = seedEvent(env, seedHost(env), { capacity: 2 });
    const queued = seedRsvp(env, other, { state: "waitlisted", seat_lease_expires_at: null, waitlist_position: 1 });
    await runSeats(env.ctx);
    expect(rsvp(env, queued.id).state).toBe("offered");
  });
});
