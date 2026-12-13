// Fixtures for driving the guest screens in a browser before the host UI exists. Writes straight
// into the guest-UI test database (never the main one) using the server's own services.
//   npx tsx tests/client/guest-ui-fixtures.ts seed            -> JSON with slugs, ids and a door token
//   npx tsx tests/client/guest-ui-fixtures.ts code <eventId>  -> the online code shown right now
//   npx tsx tests/client/guest-ui-fixtures.ts free-seat <eventId> -> releases one placeholder seat
// Run it with the same env as the dev server (FIBER_MODE=sim, VOWD_DB_PATH=./data/guest-ui.db).
import { existsSync } from "node:fs";

if (!process.env.VOWD_SECRET_KEY && existsSync(".env")) process.loadEnvFile(".env");
process.env.VOWD_DB_PATH ??= "./data/guest-ui.db";
process.env.FIBER_MODE ??= "sim";
if (!process.env.VOWD_DB_PATH.includes("guest-ui")) throw new Error("Refusing to write fixtures outside the guest-UI test database");

const HOUR = 3_600_000;
const MINUTE = 60_000;

async function main(): Promise<void> {
  const { createContext } = await import("@/lib/server/context");
  const { randomId, sha256Hex, ticketId } = await import("@/lib/server/crypto");
  const { createEvent, publishEvent } = await import("@/lib/server/services/events");
  const { currentOnlineCode } = await import("@/lib/server/services/codes");
  const { recordRelease } = await import("@/lib/server/services/holds");
  const { promoteWaitlist } = await import("@/lib/server/services/waitlist");
  const ctx = createContext({ role: "script" });
  const [cmd, arg] = process.argv.slice(2);
  const now = Date.now();

  if (cmd === "code") {
    console.log(JSON.stringify(currentOnlineCode(ctx, { id: String(arg) })));
    return;
  }

  if (cmd === "free-seat") {
    const row = ctx.db
      .prepare("SELECT r.id FROM rsvps r JOIN guests g ON g.id = r.guest_id WHERE r.event_id = ? AND g.email LIKE 'placeholder-%' AND r.state = 'held' LIMIT 1")
      .get(String(arg)) as { id: string } | undefined;
    if (!row) throw new Error("no placeholder seat left");
    const res = recordRelease(ctx, row.id, "system");
    const offered = promoteWaitlist(ctx, String(arg));
    console.log(JSON.stringify({ released: row.id, ok: res.ok, offered }));
    return;
  }

  if (cmd !== "seed") throw new Error("usage: seed | code <eventId> | free-seat <eventId>");
  // Each run starts with fresh rate-limit windows (every request here comes from one address).
  ctx.db.prepare("DELETE FROM rate_limits").run();

  const hostId = randomId();
  ctx.db
    .prepare("INSERT INTO hosts (id, email, name, mode, live_hold_cap, is_demo_node, created_at) VALUES (?, ?, ?, 'fallback', 100, 0, ?)")
    .run(hostId, `host-${hostId}@example.test`, "Ada Okafor", now);
  const host = ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(hostId) as Parameters<typeof createEvent>[1];

  const make = async (input: Parameters<typeof createEvent>[2]) => publishEvent(ctx, host, createEvent(ctx, host, input));
  const common = {
    timezone: "Africa/Lagos",
    bondCkb: 100,
    usdLabel: "about $0.12",
    costBasis: "Food and drinks are ordered per head the day before.",
    graceMinutes: 60,
  };
  const meetup = await make({
    ...common,
    title: "Fiber builders meetup",
    description: "Short talks on payment channels, then pizza.\nBring a laptop if you want to try a hold yourself.",
    startsAt: now + 26 * HOUR,
    endsAt: now + 28 * HOUR,
    kind: "in_person",
    place: "Workshop room 2, 14 Admiralty Way, Lagos",
    capacity: 12,
    releaseCutoffAt: now + 20 * HOUR,
  });
  const second = await make({
    ...common,
    title: "Channel liquidity clinic",
    startsAt: now + 30 * HOUR,
    endsAt: now + 31 * HOUR,
    kind: "in_person",
    place: "Workshop room 1, 14 Admiralty Way, Lagos",
    capacity: 20,
    releaseCutoffAt: now + 24 * HOUR,
  });
  const full = await make({
    ...common,
    title: "Hold invoices deep dive",
    startsAt: now + 40 * HOUR,
    endsAt: now + 42 * HOUR,
    kind: "in_person",
    place: "Auditorium, 14 Admiralty Way, Lagos",
    capacity: 3,
    releaseCutoffAt: now + 30 * HOUR,
  });
  const online = await make({
    ...common,
    title: "Online office hours",
    startsAt: now - 10 * MINUTE,
    endsAt: now + 2 * HOUR,
    kind: "online",
    callLink: "https://meet.jit.si/vowd-office-hours-test",
    capacity: 50,
    releaseCutoffAt: now - 20 * MINUTE,
  });

  // Placeholder guests so the seat counter and the waitlist look like a real event.
  const placeholders = (eventId: string, n: number) => {
    for (let i = 0; i < n; i++) {
      const gid = randomId();
      ctx.db.prepare("INSERT INTO guests (id, email, name, created_at) VALUES (?, ?, ?, ?)").run(gid, `placeholder-${gid}@example.test`, `Guest ${i + 1}`, now);
      ctx.db
        .prepare(
          `INSERT INTO rsvps (id, event_id, guest_id, ticket_id, secret_hash, ticket_pubkey, state, commitment_answered_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'placeholder', 'held', ?, ?, ?)`,
        )
        .run(randomId(), eventId, gid, ticketId(), sha256Hex(randomId(32)), now, now, now);
    }
  };
  placeholders(meetup.id, 8);
  placeholders(full.id, 3);

  const doorToken = randomId(24);
  ctx.db
    .prepare("INSERT INTO door_tokens (id, event_id, token_hash, label, created_at) VALUES (?, ?, ?, 'Door 1', ?)")
    .run(randomId(), meetup.id, sha256Hex(doorToken), now);
  const doorToken2 = randomId(24);
  ctx.db
    .prepare("INSERT INTO door_tokens (id, event_id, token_hash, label, created_at) VALUES (?, ?, ?, 'Door 1', ?)")
    .run(randomId(), second.id, sha256Hex(doorToken2), now);

  console.log(
    JSON.stringify({
      meetup: { id: meetup.id, slug: meetup.slug, doorToken },
      second: { id: second.id, slug: second.slug, doorToken: doorToken2 },
      full: { id: full.id, slug: full.slug },
      online: { id: online.id, slug: online.slug },
    }),
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
