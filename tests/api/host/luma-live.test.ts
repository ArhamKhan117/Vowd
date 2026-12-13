// Live Luma sync through the host routes, against the fake Luma server: connect (key validated,
// sealed, never returned), event picker, link with a first sync, the live match, Sync now,
// unlink and disconnect (key, webhook and snapshots gone).
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "@/lib/server/context";
import type { LumaConnectionDto, LumaEventsDto, LumaPanelDto } from "@/lib/shared/api";
import { connectLuma, disconnectLuma, getLumaConnection, linkLumaEvent } from "@/lib/server/services/luma-sync";
import { lumaEnv, lumaRows, ticketFor, type LumaEnv } from "../../helpers/luma-env";
import { body, hostRequest, params } from "./helpers";

const holder = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/server/context", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/server/context")>();
  return { ...mod, getContext: () => holder.ctx as Ctx };
});

const connRoute = await import("@/app/api/host/luma/route");
const eventsRoute = await import("@/app/api/host/luma/events/route");
const panelRoute = await import("@/app/api/host/events/[id]/luma/route");
const syncRoute = await import("@/app/api/host/events/[id]/luma/sync/route");

type Err = { error: { code: string; message: string } };

function setup(o: Parameters<typeof lumaEnv>[0] = {}): LumaEnv {
  const env = lumaEnv(o);
  holder.ctx = env.ctx;
  vi.stubGlobal("fetch", env.fake.fetch);
  return env;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

async function connect(env: LumaEnv, apiKey = env.key) {
  return connRoute.POST(hostRequest(env, "/api/host/luma", { body: { apiKey } }));
}

describe("Luma connection", () => {
  it("validates the key with Luma, seals it, and never returns or stores it in clear", async () => {
    const env = setup();
    const res = await connect(env, `  ${env.key}\n`);
    expect(res.status).toBe(200);
    const { connection } = await body<{ connection: LumaConnectionDto }>(res);
    expect(connection).toMatchObject({ calendarName: "Nairobi Builders", status: "active", webhook: "off" });
    expect(connection.maskedKey).toBe(`luma_sk_...${env.key.slice(-4)}`);
    expect(connection.webhookNote).toMatch(/every 5 minutes/);
    expect(env.fake.log.map((l) => l.path)).toEqual(["/v1/api-keys/get-self"]);

    const row = getLumaConnection(env.ctx, env.host.id)!;
    expect(row.api_key_enc).toMatch(/^v1\./);
    expect(env.ctx.box.open(row.api_key_enc, `luma-key:${env.host.id}`)).toBe(env.key);
    const dump = JSON.stringify(env.ctx.db.prepare("SELECT * FROM luma_connections").all()) + JSON.stringify(env.ctx.db.prepare("SELECT * FROM audit_log").all());
    expect(dump).not.toContain(env.key);

    const get = await connRoute.GET(hostRequest(env, "/api/host/luma"));
    expect(JSON.stringify(await body(get))).not.toContain(env.key);
  });

  it("refuses bad, revoked, organization and non-Plus keys with clear copy", async () => {
    const env = setup();
    let res = await connect(env, "not a key");
    expect(res.status).toBe(400);
    expect((await body<Err>(res)).error.code).toBe("bad_luma_key");

    env.fake.revokeKey(env.key);
    res = await connect(env);
    expect(res.status).toBe(400);
    const refused = await body<Err>(res);
    expect(refused.error.code).toBe("luma_key_refused");
    expect(refused.error.message).toContain("Luma Plus");

    res = await connect(env, env.fake.addKey(null, { orgId: "org-1" }));
    expect((await body<Err>(res)).error.code).toBe("luma_org_key");

    const free = env.fake.addCalendar("Free calendar", false);
    res = await connect(env, env.fake.addKey(free.id));
    expect((await body<Err>(res)).error.message).toMatch(/Luma refused that key.*Luma Plus/);
    expect(getLumaConnection(env.ctx, env.host.id)).toBeNull();
  });

  it("needs a signed-in host and the CSRF token", async () => {
    const env = setup();
    expect((await connRoute.POST(hostRequest(env, "/api/host/luma", { body: { apiKey: env.key }, csrf: null }))).status).toBe(403);
    expect((await connRoute.GET(hostRequest(env, "/api/host/luma", { cookie: null }))).status).toBe(401);
    expect((await panelRoute.GET(hostRequest(env, `/api/host/events/${env.ev.id}/luma`, { cookie: null }), params({ id: env.ev.id }))).status).toBe(401);
    expect(env.fake.log).toHaveLength(0);
  });

  it("registers a signed webhook only when Vowd has a public https address, and removes it on disconnect", async () => {
    const pub = lumaEnv({ publicUrl: "https://vowd.example.org" });
    const dto = await connectLuma(pub.ctx, pub.host, pub.key, pub.opts);
    expect(dto).toMatchObject({ webhook: "active", webhookNote: null });
    const [hook] = [...pub.fake.webhooks.values()];
    const row = getLumaConnection(pub.ctx, pub.host.id)!;
    expect(hook!.url).toBe(`https://vowd.example.org/api/luma/webhook/${row.hook_id}`);
    expect(hook!.eventTypes).toEqual(["guest.registered", "guest.updated", "event.updated", "event.canceled"]);
    expect(pub.ctx.box.open(row.webhook_secret_enc!, `luma-hook:${row.hook_id}`)).toBe(hook!.secret);
    expect(JSON.stringify(row)).not.toContain(hook!.secret);

    // Reconnecting replaces the webhook rather than piling them up.
    await connectLuma(pub.ctx, pub.host, pub.key, pub.opts);
    expect(pub.fake.webhooks.size).toBe(1);
    await disconnectLuma(pub.ctx, pub.host, pub.opts);
    expect(pub.fake.webhooks.size).toBe(0);

    const local = lumaEnv({ publicUrl: "https://vowd.test" });
    expect(await connectLuma(local.ctx, local.host, local.key, local.opts)).toMatchObject({ webhook: "off" });
    expect(local.fake.webhooks.size).toBe(0);
  });
});

describe("Luma event link and live match", () => {
  it("lists the calendar's events and suggests the one from the saved Luma link", async () => {
    const env = setup();
    await connect(env);
    env.ctx.db.prepare("UPDATE events SET luma_url = ? WHERE id = ?").run(`https://lu.ma/${env.lumaEv.slug}`, env.ev.id);
    const other = env.fake.addEvent(env.cal.id, "Another", env.clock.now() + 3_600_000, env.clock.now() + 7_200_000);
    const res = await eventsRoute.GET(hostRequest(env, `/api/host/luma/events?eventId=${env.ev.id}`));
    expect(res.status).toBe(200);
    const list = await body<LumaEventsDto>(res);
    expect(list.events.map((e) => e.id)).toEqual([other.id, env.lumaEv.id]);
    expect(list.suggestedId).toBe(env.lumaEv.id);

    // A custom link only Luma can resolve goes through entities/lookup.
    env.lumaEv.aliases.push("fiber-night-2026");
    env.ctx.db.prepare("UPDATE events SET luma_url = ? WHERE id = ?").run("https://lu.ma/fiber-night-2026", env.ev.id);
    const viaLookup = await body<LumaEventsDto>(await eventsRoute.GET(hostRequest(env, `/api/host/luma/events?eventId=${env.ev.id}`)));
    expect(viaLookup.suggestedId).toBe(env.lumaEv.id);
    expect(env.fake.requests("/v1/entities/lookup")).toBe(1);
  });

  it("links, syncs once, and sorts guests into bonded, Luma only and Vowd only", async () => {
    const env = setup({ maxPageSize: 2 });
    await connect(env);
    env.fake.addGuest(env.lumaEv.id, { email: "Amina@Example.org", name: "Amina Njeri" });
    env.fake.addGuest(env.lumaEv.id, { email: "kofi@example.org", name: "Kofi Mensah", checkedInAt: env.clock.now() });
    env.fake.addGuest(env.lumaEv.id, { email: "ada@example.org", name: "Ada Okafor", status: "waitlist" });
    env.fake.addGuest(env.lumaEv.id, { email: "rel@example.org", name: "Rel Eased" });
    env.fake.addGuest(env.lumaEv.id, { email: "nope@example.org", status: "declined" });
    ticketFor(env, env.ev, "amina@example.org", "Amina N.", "held");
    ticketFor(env, env.ev, "rel@example.org", "Rel", "released");
    ticketFor(env, env.ev, "zed@example.org", "Zed Only", "checked_in");

    const res = await panelRoute.POST(hostRequest(env, `/api/host/events/${env.ev.id}/luma`, { body: { lumaEventId: env.lumaEv.id } }), params({ id: env.ev.id }));
    expect(res.status).toBe(200);
    const panel = await body<LumaPanelDto>(res);
    expect(panel.link).toMatchObject({ lumaEventId: env.lumaEv.id, name: "Fiber night on Luma", syncState: "ok", autoSync: true, url: `https://luma.com/${env.lumaEv.slug}` });
    expect(panel.match).toMatchObject({ lumaGuests: 4, bonded: 1, lumaOnly: 3, vowdOnly: 1, lumaCheckedIn: 1 });
    expect(panel.match!.bondedRows).toEqual([{ name: "Amina Njeri", email: "amina@example.org", lumaStatus: "approved", lumaCheckedIn: false, vowd: "held", ticketId: expect.any(String) }]);
    expect(panel.match!.lumaOnlyRows.map((r) => [r.email, r.lumaStatus, r.lumaCheckedIn, r.vowd])).toEqual([
      ["ada@example.org", "waitlist", false, null],
      ["kofi@example.org", "approved", true, null],
      ["rel@example.org", "approved", false, "released"],
    ]);
    expect(panel.match!.vowdOnlyRows).toEqual([{ name: "Zed Only", email: "zed@example.org", status: "checked_in", ticketId: expect.any(String) }]);
    // Only the dashboard's columns are stored.
    expect(lumaRows(env, env.ev.id)).toHaveLength(4);
    expect(Object.keys(env.ctx.db.prepare("SELECT * FROM luma_guests LIMIT 1").get() as object).sort()).toEqual(["approval_status", "checked_in_at", "email", "event_id", "name"]);

    // The Vowd side is read live: a new ticket shows without touching Luma.
    const before = env.fake.log.length;
    ticketFor(env, env.ev, "kofi@example.org", "Kofi", "held");
    const live = await body<LumaPanelDto>(await panelRoute.GET(hostRequest(env, `/api/host/events/${env.ev.id}/luma`), params({ id: env.ev.id })));
    expect(live.match).toMatchObject({ bonded: 2, lumaOnly: 2 });
    expect(env.fake.log.length).toBe(before);
  });

  it("Sync now picks up new Luma registrations and reports a refused key", async () => {
    const env = setup();
    await connect(env);
    await panelRoute.POST(hostRequest(env, `/api/host/events/${env.ev.id}/luma`, { body: { lumaEventId: env.lumaEv.id } }), params({ id: env.ev.id }));
    env.fake.addGuest(env.lumaEv.id, { email: "new@example.org", name: "New Person" });
    env.clock.advance(30_000);
    let res = await syncRoute.POST(hostRequest(env, `/api/host/events/${env.ev.id}/luma/sync`, { method: "POST" }), params({ id: env.ev.id }));
    expect(res.status).toBe(200);
    expect((await body<LumaPanelDto & { outcome: string }>(res)).match).toMatchObject({ lumaGuests: 1, lumaOnly: 1 });

    env.fake.revokeKey(env.key);
    res = await syncRoute.POST(hostRequest(env, `/api/host/events/${env.ev.id}/luma/sync`, { method: "POST" }), params({ id: env.ev.id }));
    const after = await body<LumaPanelDto & { outcome: string }>(res);
    expect(after.outcome).toBe("failed");
    expect(after.connection).toMatchObject({ status: "refused" });
    expect(after.match).toMatchObject({ lumaGuests: 1 }); // the last snapshot stays
    res = await syncRoute.POST(hostRequest(env, `/api/host/events/${env.ev.id}/luma/sync`, { method: "POST" }), params({ id: env.ev.id }));
    expect((await body<Err>(res)).error.code).toBe("luma_key_refused");
  });

  it("refuses an event another calendar manages, and unknown events", async () => {
    const env = setup();
    await connect(env);
    const elsewhere = env.fake.addCalendar("Someone else");
    const theirs = env.fake.addEvent(elsewhere.id, "Theirs", env.clock.now() + 3_600_000, env.clock.now() + 7_200_000);
    let res = await panelRoute.POST(hostRequest(env, `/api/host/events/${env.ev.id}/luma`, { body: { lumaEventId: theirs.id } }), params({ id: env.ev.id }));
    expect((await body<Err>(res)).error.code).toBe("luma_not_managed");
    res = await panelRoute.POST(hostRequest(env, `/api/host/events/${env.ev.id}/luma`, { body: { lumaEventId: "evt-nope" } }), params({ id: env.ev.id }));
    expect(res.status).toBe(404);
    res = await panelRoute.POST(hostRequest(env, `/api/host/events/${env.ev.id}/luma`, { body: { lumaEventId: "../../v1/x" } }), params({ id: env.ev.id }));
    expect(res.status).toBe(400);
  });

  it("unlink and disconnect delete the Luma guest data", async () => {
    const env = setup();
    await connectLuma(env.ctx, env.host, env.key, env.opts);
    env.fake.addGuest(env.lumaEv.id, { email: "a@example.org", name: "A" });
    await linkLumaEvent(env.ctx, env.host, env.ev, env.lumaEv.id, env.opts);
    expect(lumaRows(env, env.ev.id)).toHaveLength(1);
    let res = await panelRoute.DELETE(hostRequest(env, `/api/host/events/${env.ev.id}/luma`, { method: "DELETE" }), params({ id: env.ev.id }));
    expect((await body<LumaPanelDto>(res)).link).toBeNull();
    expect(lumaRows(env, env.ev.id)).toHaveLength(0);

    await linkLumaEvent(env.ctx, env.host, env.ev, env.lumaEv.id, env.opts);
    res = await connRoute.DELETE(hostRequest(env, "/api/host/luma", { method: "DELETE" }));
    expect(res.status).toBe(200);
    for (const t of ["luma_connections", "luma_event_links", "luma_guests"]) {
      expect((env.ctx.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n, t).toBe(0);
    }
    const panel = await body<LumaPanelDto>(await panelRoute.GET(hostRequest(env, `/api/host/events/${env.ev.id}/luma`), params({ id: env.ev.id })));
    expect(panel).toEqual({ connection: null, link: null, match: null });
  });

  it("only the event's own host sees or changes its Luma link", async () => {
    const env = setup();
    await connect(env);
    const { seedEvent, seedHost } = await import("../../helpers/ctx");
    const stranger = seedEvent(env, seedHost(env));
    const res = await panelRoute.GET(hostRequest(env, `/api/host/events/${stranger.id}/luma`), params({ id: stranger.id }));
    expect(res.status).toBe(404);
  });
});
