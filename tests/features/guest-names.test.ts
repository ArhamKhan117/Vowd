// Opt-in first names on the public event page: "Ada, Grace and 9 others hold a seat".
import { describe, expect, it } from "vitest";
import { anonymizeGuest, PERSONAL_DATA_KEEP_MS, runPurge } from "@/lib/server/jobs/purge";
import { attendanceLog } from "@/lib/server/services/attendance-log";
import { publicEventDto } from "@/lib/server/services/events-public";
import { publicFirstName } from "@/lib/server/services/guest-names";
import { flushCheckinCancels, recordCheckin, recordRelease } from "@/lib/server/services/holds";
import { createRsvp } from "@/lib/server/services/rsvps";
import type { EventRow } from "@/lib/server/db/rows";
import { apiRequest, lockAndHold, makeGuestKeys, type TestGuest } from "../api/guest/helpers";
import { makeTestEnv, seedEvent, seedHost, type TestEnv } from "../helpers/ctx";

let n = 0;
async function rsvp(env: TestEnv, ev: EventRow, name: string, showFirstName?: boolean): Promise<TestGuest> {
  const keys = await makeGuestKeys();
  const email = `names${++n}@example.org`;
  const deviceId = `device-names-${n}`;
  const body: Record<string, unknown> = { name, email, commitment: true, ticketPubkey: keys.spki, deviceId };
  if (showFirstName !== undefined) body.showFirstName = showFirstName;
  const res = await createRsvp(env.ctx, apiRequest(`/api/events/${ev.slug}/rsvps`, { body }), ev.slug);
  return { ...res, keys, email, name, deviceId };
}

function stored(env: TestEnv, rsvpId: string): string | null {
  return (env.ctx.db.prepare("SELECT public_first_name AS n FROM rsvps WHERE id = ?").get(rsvpId) as { n: string | null }).n;
}

function setup() {
  const env = makeTestEnv();
  const ev = seedEvent(env, seedHost(env), { capacity: 10 });
  return { env, ev };
}

describe("first names: normalising", () => {
  it("keeps the first word only, letters, marks, apostrophes and hyphens, capped", () => {
    expect(publicFirstName("Ada Lovelace")).toBe("Ada");
    expect(publicFirstName("   grace \t hopper ")).toBe("grace");
    expect(publicFirstName("Jean-Luc Picard")).toBe("Jean-Luc");
    expect(publicFirstName("O'Brien")).toBe("O'Brien");
    expect(publicFirstName("Zoé")).toBe("Zoé");
    expect(publicFirstName("Ａｄａ")).toBe("Ada"); // full-width letters fold under NFKC
    expect(publicFirstName("‮ada")).toBe("ada"); // a bidi override is dropped
    expect(publicFirstName("Ada\u{1F600}")).toBe("Ada");
    expect(publicFirstName("Wolfeschlegelsteinhausenbergerdorff")).toBe("Wolfeschlegelsteinha");
    expect([...publicFirstName("Wolfeschlegelsteinhausenbergerdorff")!]).toHaveLength(20);
  });

  it("refuses anything that is not a name rather than trimming it into one", () => {
    expect(publicFirstName("ada@example.org")).toBeNull();
    expect(publicFirstName("<script>x</script>")).toBeNull();
    expect(publicFirstName("R2D2")).toBeNull();
    expect(publicFirstName("https://spam.example")).toBeNull();
    expect(publicFirstName("---")).toBeNull();
    expect(publicFirstName("")).toBeNull();
    expect(publicFirstName("\u{1F600}")).toBeNull();
  });
});

describe("first names: shown only when opted in and while the seat is held", () => {
  it("is off by default, shows opted-in first names of held guests and counts everyone else", async () => {
    const { env, ev } = setup();
    const ada = await rsvp(env, ev, "Ada Lovelace", true);
    const grace = await rsvp(env, ev, "Grace Hopper", true);
    const quiet = await rsvp(env, ev, "Quiet Person");
    const notYet = await rsvp(env, ev, "Linus Torvalds", true);
    const declined = await rsvp(env, ev, "Barbara Liskov", false);
    expect(stored(env, quiet.rsvpId)).toBeNull();
    expect(stored(env, declined.rsvpId)).toBeNull();
    expect(stored(env, ada.rsvpId)).toBe("Ada");
    // Reserved but not held yet: nobody holds a seat.
    expect((await publicEventDto(env.ctx, ev.slug)).guestsPreview).toEqual({ names: [], others: 0 });

    for (const g of [ada, grace, quiet, declined]) await lockAndHold(env, ev, g);
    expect((await publicEventDto(env.ctx, ev.slug)).guestsPreview).toEqual({ names: ["Ada", "Grace"], others: 2 });
    expect(stored(env, notYet.rsvpId)).toBe("Linus");

    // A check-in keeps the name; a release removes it at once.
    const c = recordCheckin(env.ctx, { rsvpId: grace.rsvpId, method: "name" }, "system");
    if (c.ok && !c.duplicate) await flushCheckinCancels(env.ctx, c.holdIds, "system");
    const r = recordRelease(env.ctx, ada.rsvpId, "system");
    if (r.ok) await flushCheckinCancels(env.ctx, r.holdIds, "system");
    expect(stored(env, ada.rsvpId)).toBeNull();
    expect((await publicEventDto(env.ctx, ev.slug)).guestsPreview).toEqual({ names: ["Grace"], others: 2 });
  });

  it("never appears on the public attendance log", async () => {
    const { env, ev } = setup();
    const ada = await rsvp(env, ev, "Ada Lovelace", true);
    await lockAndHold(env, ev, ada);
    const c = recordCheckin(env.ctx, { rsvpId: ada.rsvpId, method: "name" }, "system");
    if (c.ok && !c.duplicate) await flushCheckinCancels(env.ctx, c.holdIds, "system");
    const json = JSON.stringify(attendanceLog(env.ctx, ev.slug));
    expect(json).not.toContain("Ada");
    expect(json).not.toContain("Lovelace");
    expect(json).not.toContain(ada.email);
    // The public event page carries the first name only, never the full name or email.
    const page = JSON.stringify(await publicEventDto(env.ctx, ev.slug));
    expect(page).toContain('"Ada"');
    expect(page).not.toContain("Lovelace");
    expect(page).not.toContain(ada.email);
  });

  it("is cleared whenever the seat ends: released, returned, kept or cancelled", () => {
    const { env, ev } = setup();
    for (const state of ["released", "returned", "kept", "cancelled"] as const) {
      const id = `r-${state}`;
      env.ctx.db
        .prepare(
          `INSERT INTO guests (id, email, name, created_at) VALUES (?, ?, 'Ada', 0)`,
        )
        .run(`g-${state}`, `${state}@example.org`);
      env.ctx.db
        .prepare(
          `INSERT INTO rsvps (id, event_id, guest_id, ticket_id, secret_hash, ticket_pubkey, state, public_first_name, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'h', 'k', 'held', 'Ada', 0, 0)`,
        )
        .run(id, ev.id, `g-${state}`, `T${state}`);
      env.ctx.db.prepare("UPDATE rsvps SET state = ? WHERE id = ?").run(state, id);
      expect(stored(env, id)).toBeNull();
    }
    // Moving to a state that still holds the seat keeps it.
    env.ctx.db.prepare("INSERT INTO guests (id, email, name, created_at) VALUES ('g-ci', 'ci@example.org', 'Ada', 0)").run();
    env.ctx.db
      .prepare(
        `INSERT INTO rsvps (id, event_id, guest_id, ticket_id, secret_hash, ticket_pubkey, state, public_first_name, created_at, updated_at)
         VALUES ('r-ci', ?, 'g-ci', 'TCI', 'h', 'k', 'held', 'Ada', 0, 0)`,
      )
      .run(ev.id);
    env.ctx.db.prepare("UPDATE rsvps SET state = 'checked_in' WHERE id = 'r-ci'").run();
    expect(stored(env, "r-ci")).toBe("Ada");
  });

  it("is deleted with the guest's personal data: on request and by the 90-day purge", async () => {
    const { env, ev } = setup();
    const ada = await rsvp(env, ev, "Ada Lovelace", true);
    await lockAndHold(env, ev, ada);
    const guestId = (env.ctx.db.prepare("SELECT guest_id FROM rsvps WHERE id = ?").get(ada.rsvpId) as { guest_id: string }).guest_id;
    anonymizeGuest(env.ctx, guestId);
    expect(stored(env, ada.rsvpId)).toBeNull();
    expect((await publicEventDto(env.ctx, ev.slug)).guestsPreview).toEqual({ names: [], others: 1 });

    const grace = await rsvp(env, ev, "Grace Hopper", true);
    await lockAndHold(env, ev, grace);
    expect(stored(env, grace.rsvpId)).toBe("Grace");
    env.clock.t = ev.ends_at + PERSONAL_DATA_KEEP_MS + 1;
    await runPurge(env.ctx);
    expect(stored(env, grace.rsvpId)).toBeNull();
  });
});
