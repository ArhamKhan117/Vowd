import { describe, expect, it } from "vitest";
import { dueReminder, runReminders } from "@/lib/server/jobs/reminders";
import { HOUR, makeTestEnv, seedEvent, seedHost, seedRsvp } from "../helpers/ctx";
import { emails, lockAndPay, rsvp } from "./helpers";

describe("reminders", () => {
  it("picks the latest due reminder, only for RSVPs that existed at that moment", () => {
    const start = 1_000 * HOUR;
    expect(dueReminder(start, 0, start - 73 * HOUR)).toBeNull();
    expect(dueReminder(start, 0, start - 72 * HOUR)).toBe(72);
    expect(dueReminder(start, 0, start - 23 * HOUR)).toBe(24);
    expect(dueReminder(start, 0, start - 1 * HOUR)).toBe(2);
    expect(dueReminder(start, 0, start)).toBeNull();
    // RSVP'd at T-30h: no "3 days to go" email, but the T-24h one.
    expect(dueReminder(start, start - 30 * HOUR, start - 30 * HOUR)).toBeNull();
    expect(dueReminder(start, start - 30 * HOUR, start - 24 * HOUR)).toBe(24);
  });

  it("sends T-72h, T-24h and T-2h once each, deduplicated through the jobs table", async () => {
    const env = makeTestEnv();
    const t0 = env.clock.now();
    const ev = seedEvent(env, seedHost(env), { starts_at: t0 + 72 * HOUR, ends_at: t0 + 73 * HOUR, release_cutoff_at: t0 + 70 * HOUR });
    const held = seedRsvp(env, ev, { created_at: t0 - HOUR, seat_lease_expires_at: null });
    const reserved = seedRsvp(env, ev, { created_at: t0 - HOUR, seat_lease_expires_at: null });
    const waitlisted = seedRsvp(env, ev, { created_at: t0 - HOUR, state: "waitlisted", waitlist_position: 1, seat_lease_expires_at: null });
    await lockAndPay(env, held.id);
    expect(rsvp(env, held.id).state).toBe("held");

    const first = await runReminders(env.ctx);
    expect(first.changed).toBe(2);
    await runReminders(env.ctx);
    let sent = emails(env).filter((m) => m.kind.startsWith("reminder_"));
    expect(sent.map((m) => m.kind)).toEqual(["reminder_72h", "reminder_72h"]);
    expect(sent.some((m) => m.subject.startsWith("Hold your seat"))).toBe(true);
    expect(sent.some((m) => m.subject.startsWith("Reminder"))).toBe(true);
    expect(sent.every((m) => m.text_body.includes("?release=1"))).toBe(true);
    expect(emails(env).some((m) => m.text_body.includes(waitlisted.id))).toBe(false);

    env.clock.advance(48 * HOUR);
    await runReminders(env.ctx);
    await runReminders(env.ctx);
    env.clock.advance(22 * HOUR);
    await runReminders(env.ctx);
    await runReminders(env.ctx);
    sent = emails(env).filter((m) => m.kind.startsWith("reminder_"));
    // The reserved RSVP never locked while someone was waiting, so 24 h after its window opened it
    // went back to the queue; only the held guest got the later reminders.
    expect(rsvp(env, reserved.id).state).not.toBe("reserved");
    expect(sent.map((m) => m.kind)).toEqual(["reminder_72h", "reminder_72h", "reminder_24h", "reminder_2h"]);
    const keys = env.ctx.db.prepare("SELECT dedupe_key FROM jobs WHERE kind LIKE 'reminder_%' ORDER BY created_at").all() as {
      dedupe_key: string;
    }[];
    expect(keys.map((k) => k.dedupe_key)).toEqual([
      expect.stringMatching(new RegExp(`^reminder:(${held.id}|${reserved.id}):72$`)),
      expect.stringMatching(new RegExp(`^reminder:(${held.id}|${reserved.id}):72$`)),
      `reminder:${held.id}:24`,
      `reminder:${held.id}:2`,
    ]);
  });

  it("returns an RSVP still not locked 24 h after its lock window opened to the end of the waitlist", async () => {
    const env = makeTestEnv();
    const t0 = env.clock.now();
    const ev = seedEvent(env, seedHost(env), { capacity: 1, starts_at: t0 + 72 * HOUR, ends_at: t0 + 73 * HOUR, release_cutoff_at: t0 + 70 * HOUR });
    const idle = seedRsvp(env, ev, { created_at: t0 - HOUR, seat_lease_expires_at: null });
    const queued = seedRsvp(env, ev, { created_at: t0, state: "waitlisted", waitlist_position: 4, seat_lease_expires_at: null });

    env.clock.advance(24 * HOUR - 1);
    await runReminders(env.ctx);
    expect(rsvp(env, idle.id).state).toBe("reserved");

    env.clock.advance(1);
    await runReminders(env.ctx);
    const moved = rsvp(env, idle.id);
    expect(moved.state).toBe("waitlisted");
    expect(moved.waitlist_position).toBe(5);
    expect(rsvp(env, queued.id).state).toBe("offered");
  });

  it("leaves an unlocked RSVP alone while nobody else wants the seat", async () => {
    const env = makeTestEnv();
    const t0 = env.clock.now();
    const ev = seedEvent(env, seedHost(env), { starts_at: t0 + 72 * HOUR, ends_at: t0 + 73 * HOUR, release_cutoff_at: t0 + 70 * HOUR });
    const idle = seedRsvp(env, ev, { created_at: t0 - HOUR, seat_lease_expires_at: null });
    env.clock.advance(30 * HOUR);
    await runReminders(env.ctx);
    expect(rsvp(env, idle.id).state).toBe("reserved");
  });
});
