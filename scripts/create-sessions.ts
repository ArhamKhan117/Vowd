// Creates Vowd's two bonded online sessions for real use this week, hosted by the team's host
// account on the receiving node Vowd operates. Idempotent by title. Prints the RSVP links.
//   npm run sessions -- --host-email team@example.org --call-link https://meet.jit.si/<room> [--title "<topic>"] [--publish]
// The call link appears only on a guest's ticket after the hold locks.
import { getContext } from "../src/lib/server/context";
import type { HostRow } from "../src/lib/server/db/rows";
import { createEvent, eventInputSchema, publishEvent } from "../src/lib/server/services/events";
import { ensureDemoHost } from "../src/lib/server/services/judge";
import { randomId } from "../src/lib/server/crypto";

// The team picks the session topic: --title "<topic>" (default: the onboarding session).
const TOPIC = (() => {
  const i = process.argv.indexOf("--title");
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1]! : "Fiber onboarding in two minutes";
})();
const SESSIONS = [
  { title: `${TOPIC}: session 1`, startsAt: Date.parse("2026-12-16T13:00:00Z") },
  { title: `${TOPIC}: session 2`, startsAt: Date.parse("2026-12-17T09:00:00Z") },
];

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const ctx = getContext("script");
  const email = arg("--host-email");
  const callLink = arg("--call-link");
  if (!email || !callLink) throw new Error("usage: --host-email <email> --call-link <url> [--publish]");
  const demo = await ensureDemoHost(ctx);
  let host = ctx.db.prepare("SELECT * FROM hosts WHERE email = ?").get(email.toLowerCase()) as HostRow | undefined;
  if (!host) {
    const id = randomId();
    ctx.db.prepare("INSERT INTO hosts (id, email, name, created_at) VALUES (?, ?, ?, ?)").run(id, email.toLowerCase(), "Vowd team", ctx.clock.now());
    host = ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(id) as HostRow;
  }
  // Vowd hosts its own sessions, so the node Vowd runs is the host's own node here (not a demo stand-in).
  ctx.db
    .prepare("UPDATE hosts SET mode = 'host_node', node_rpc_url = ?, node_pubkey = ?, node_token_enc = ?, hub_channel_id = ?, hub_channel_outpoint = ?, is_demo_node = 0 WHERE id = ?")
    .run(demo.node_rpc_url, demo.node_pubkey, demo.node_token_enc ? ctx.box.seal(ctx.box.open(demo.node_token_enc, `host-token:${demo.id}`), `host-token:${host.id}`) : null, demo.hub_channel_id, demo.hub_channel_outpoint, host.id);
  host = ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(host.id) as HostRow;

  const description =
    "A 45-minute hands-on session for hackathon builders: give your users a browser Fiber node and a channel in about two minutes, then lock and release a hold. Seats are reserved with a refundable 100 test CKB hold, sponsored by Vowd's treasury and released the moment you join. Nobody is paid or rewarded for attending. Best on desktop Chrome.";
  for (const s of SESSIONS) {
    let ev = ctx.db.prepare("SELECT * FROM events WHERE title = ? AND host_id = ?").get(s.title, host.id) as { id: string; slug: string; status: string; description: string } | undefined;
    if (ev && ev.description !== description) {
      // Only the wording changes; times, seats and the bond of a published session stay as they are.
      ctx.db.prepare("UPDATE events SET description = ?, version = version + 1, updated_at = ? WHERE id = ?").run(description, ctx.clock.now(), ev.id);
    }
    if (!ev) {
      const input = eventInputSchema.parse({
        title: s.title,
        description,
        startsAt: s.startsAt,
        endsAt: s.startsAt + 45 * 60_000,
        timezone: "UTC",
        kind: "online",
        callLink,
        capacity: 12,
        bondCkb: 100,
        costBasis: "A seat in a 12-person live session; an empty seat costs another builder a place",
        releaseCutoffAt: s.startsAt - 2 * 60 * 60_000,
        graceMinutes: 60,
      });
      ev = createEvent(ctx, host, input);
    }
    if (process.argv.includes("--publish") && ev.status === "draft") {
      const full = ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(ev.id) as Parameters<typeof publishEvent>[2];
      await publishEvent(ctx, host, full);
    }
    const status = (ctx.db.prepare("SELECT status FROM events WHERE id = ?").get(ev.id) as { status: string }).status;
    console.log(`${s.title}: ${ctx.config.VOWD_PUBLIC_URL}/e/${ev.slug} (${status})`);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
