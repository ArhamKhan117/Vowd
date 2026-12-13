import { describe, expect, it } from "vitest";
import { sha256Hex } from "@/lib/server/crypto";
import { recordRelease } from "@/lib/server/services/holds";
import { createRsvp, getTicket, lockRsvp, releaseRsvp } from "@/lib/server/services/rsvps";
import { guestNodeDto, requireGuestNode } from "@/lib/server/services/guest-nodes";
import { authRsvp, buildTicket, streamTicket } from "@/lib/server/services/tickets";
import { makeTestEnv, seedEvent, seedHost } from "../../helpers/ctx";
import { TESTNET_ADDRESS, apiRequest, httpError, makeGuestKeys, rsvpAs, rsvpRow } from "./helpers";
import { registerGuestNode } from "@/lib/server/services/guest-nodes";

describe("POST /api/events/[slug]/rsvps", () => {
  it("reserves a seat with a 15-minute lease, stores only the secret's hash and emails the ticket link", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const g = await rsvpAs(env.ctx, ev, { email: "  Ada.Lovelace@Example.ORG " });
    expect(g.state).toBe("reserved");
    expect(g.waitlistPosition).toBeNull();
    expect(g.seatLeaseExpiresAt).toBe(env.clock.now() + 15 * 60_000);
    expect(g.rsvpSecret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(g.ticketId).toMatch(/^[0-9A-Z]{10}$/);
    const row = env.ctx.db.prepare("SELECT secret_hash, ticket_pubkey FROM rsvps WHERE id = ?").get(g.rsvpId) as {
      secret_hash: string;
      ticket_pubkey: string;
    };
    expect(row.secret_hash).toBe(sha256Hex(g.rsvpSecret));
    expect(row.ticket_pubkey).toBe(g.keys.spki);
    const guest = env.ctx.db.prepare("SELECT email FROM guests WHERE email = ?").get("ada.lovelace@example.org");
    expect(guest).toBeDefined();
    const mail = env.ctx.db.prepare("SELECT to_email, text_body FROM emails WHERE kind = 'rsvp_reserved'").get() as {
      to_email: string;
      text_body: string;
    };
    expect(mail.to_email).toBe("ada.lovelace@example.org");
    expect(mail.text_body).toContain(`http://localhost:41041/t/${g.rsvpId}#s=${g.rsvpSecret}`);
    expect(mail.text_body).not.toMatch(/stake|bet|pool|\u2014/i);
    const ev2 = env.ctx.db.prepare("SELECT version FROM events WHERE id = ?").get(ev.id) as { version: number };
    expect(ev2.version).toBeGreaterThan(0);
  });

  it("capacity race: two RSVPs for the last seat, exactly one gets it and the other is waitlisted", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 1 });
    const [a, b] = await Promise.all([rsvpAs(env.ctx, ev), rsvpAs(env.ctx, ev)]);
    expect([a.state, b.state].sort()).toEqual(["reserved", "waitlisted"]);
    const loser = a.state === "waitlisted" ? a : b;
    expect(loser.waitlistPosition).toBe(1);
    expect(loser.seatLeaseExpiresAt).toBeNull();
    const seats = env.ctx.db.prepare("SELECT COUNT(*) AS n FROM rsvps WHERE event_id = ? AND state = 'reserved'").get(ev.id) as { n: number };
    expect(seats.n).toBe(1);
    const mail = env.ctx.db.prepare("SELECT text_body FROM emails WHERE kind = 'rsvp_waitlisted'").get() as { text_body: string };
    expect(mail.text_body).toContain("number 1 on the waitlist");
  });

  it("allows one RSVP per guest per event (409 already_rsvped, email case does not matter)", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    await rsvpAs(env.ctx, ev, { email: "sam@example.org" });
    const err = await httpError(() => rsvpAs(env.ctx, ev, { email: "SAM@example.org" }));
    expect(err.status).toBe(409);
    expect(err.code).toBe("already_rsvped");
  });

  it("rate limits by email and by IP", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 100 });
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const e = await rsvpAs(env.ctx, ev, { email: "same@example.org" }).then(
        () => 201,
        (err: { status: number }) => err.status,
      );
      statuses.push(e);
    }
    expect(statuses).toEqual([201, ...Array<number>(9).fill(409), 429]);
    // A fresh database: without a trusted proxy header every request shares the "direct" bucket.
    const env2 = makeTestEnv();
    const ev2 = seedEvent(env2, seedHost(env2), { capacity: 100 });
    const byIp: number[] = [];
    for (let i = 0; i < 61; i++) {
      byIp.push(await rsvpAs(env2.ctx, ev2, { ip: "192.0.2.50" }).then(() => 201, (err: { status: number }) => err.status));
    }
    expect(byIp.filter((s) => s === 201)).toHaveLength(60);
    expect(byIp.at(-1)).toBe(429);
  });

  it("404 for drafts and unknown slugs, 409 for cancelled or finished events", async () => {
    const env = makeTestEnv();
    const host = seedHost(env);
    const draft = seedEvent(env, host, { status: "draft" });
    const cancelled = seedEvent(env, host, { status: "cancelled" });
    const over = seedEvent(env, host, { starts_at: env.clock.now() - 3 * 3_600_000, ends_at: env.clock.now() - 3_600_000 });
    expect((await httpError(() => rsvpAs(env.ctx, draft))).status).toBe(404);
    expect((await httpError(() => rsvpAs(env.ctx, { slug: "no-such-event" }))).status).toBe(404);
    expect((await httpError(() => rsvpAs(env.ctx, { slug: "../etc" }))).status).toBe(404);
    expect((await httpError(() => rsvpAs(env.ctx, cancelled))).code).toBe("event_closed");
    expect((await httpError(() => rsvpAs(env.ctx, over))).code).toBe("event_closed");
  });

  it("validates the body: commitment must be true and the ticket key must be P-256", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const keys = await makeGuestKeys();
    const base = { name: "Lin", email: "lin@example.org", commitment: true, ticketPubkey: keys.spki, deviceId: "device-abcdef12" };
    const send = (body: unknown) => createRsvp(env.ctx, apiRequest(`/api/events/${ev.slug}/rsvps`, { body }), ev.slug);
    expect((await httpError(() => send({ ...base, commitment: false }))).code).toBe("invalid");
    expect((await httpError(() => send({ ...base, email: "not-an-email" }))).code).toBe("invalid");
    expect((await httpError(() => send({ ...base, name: "  " }))).code).toBe("invalid");
    const ed = globalThis.crypto.subtle;
    const edPair = (await ed.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const edSpki = Buffer.from(await ed.exportKey("spki", edPair.publicKey)).toString("base64url");
    const err = await httpError(() => send({ ...base, ticketPubkey: edSpki }));
    expect(err.status).toBe(400);
    expect(err.message).toContain("P-256");
  });

  it("refuses with setup_busy while the treasury is low unless this guest already has a ready wallet", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 10 });
    const first = await rsvpAs(env.ctx, ev, { deviceId: "device-ready-1" });
    await registerGuestNode(
      env.ctx,
      apiRequest("/api/guest-nodes", { body: { rsvpId: first.rsvpId, nodePubkey: env.sim.addPayer(), ckbAddress: TESTNET_ADDRESS }, secret: first.rsvpSecret }),
    );
    env.ctx.db.prepare("INSERT INTO system_state (key, value, updated_at) VALUES ('treasury_low', '1', 0)").run();
    const ev2 = seedEvent(env, seedHost(env));
    const busy = await httpError(() => rsvpAs(env.ctx, ev2));
    expect(busy.status).toBe(503);
    expect(busy.code).toBe("setup_busy");
    expect(busy.message).toBe("Setup is busy, try again in a few minutes.");
    // Same browser (device) with a ready wallet: no gift needed, so the RSVP goes through.
    const ok = await rsvpAs(env.ctx, ev2, { deviceId: "device-ready-1" });
    expect(ok.state).toBe("reserved");
    // Same person by email, new browser: also fine.
    const ok2 = await rsvpAs(env.ctx, seedEvent(env, seedHost(env)), { email: first.email });
    expect(ok2.state).toBe("reserved");
  });

  it("a newcomer does not jump the queue when a seat frees before the waitlist moved", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 1 });
    const a = await rsvpAs(env.ctx, ev);
    const b = await rsvpAs(env.ctx, ev);
    expect(b.state).toBe("waitlisted");
    // Free A's seat without running the promotion, as a worker crash in between would.
    recordRelease(env.ctx, a.rsvpId, "system");
    const c = await rsvpAs(env.ctx, ev);
    expect(rsvpRow(env.ctx, b.rsvpId).state).toBe("offered");
    expect(c.state).toBe("waitlisted");
    expect(c.waitlistPosition).toBe(1);
  });
});

describe("guest auth", () => {
  it("missing, wrong or foreign secrets all look like a missing ticket (404)", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const a = await rsvpAs(env.ctx, ev);
    const b = await rsvpAs(env.ctx, ev);
    const path = `/api/rsvps/${a.rsvpId}`;
    for (const secret of [undefined, "", "wrong-secret", b.rsvpSecret]) {
      const err = await httpError(() => getTicket(env.ctx, apiRequest(path, { secret }), a.rsvpId));
      expect(err.status).toBe(404);
      expect(err.code).toBe("not_found");
    }
    expect((await httpError(() => getTicket(env.ctx, apiRequest("/api/rsvps/nope", { secret: a.rsvpSecret }), "nope"))).status).toBe(404);
    expect(getTicket(env.ctx, apiRequest(path, { secret: a.rsvpSecret }), a.rsvpId).ticketId).toBe(a.ticketId);
    const lockErr = await httpError(() => lockRsvp(env.ctx, apiRequest(`${path}/lock`, { method: "POST" }), a.rsvpId));
    expect(lockErr.status).toBe(404);
    const relErr = await httpError(() => releaseRsvp(env.ctx, apiRequest(`${path}/release`, { method: "POST", secret: b.rsvpSecret }), a.rsvpId));
    expect(relErr.status).toBe(404);
    expect(rsvpRow(env.ctx, a.rsvpId).state).toBe("reserved");
  });

  it("the stream accepts the secret as ?s= (EventSource cannot send headers) and checks it", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const a = await rsvpAs(env.ctx, ev);
    const bad = new Request(`http://localhost/api/rsvps/${a.rsvpId}/stream?s=nope`);
    expect((await httpError(() => authRsvp(env.ctx, bad, a.rsvpId, { allowQuery: true }))).status).toBe(404);
    const empty = new Request(`http://localhost/api/rsvps/${a.rsvpId}/stream?s=`);
    expect((await httpError(() => authRsvp(env.ctx, empty, a.rsvpId, { allowQuery: true }))).status).toBe(404);
    const good = new Request(`http://localhost/api/rsvps/${a.rsvpId}/stream?s=${encodeURIComponent(a.rsvpSecret)}`);
    expect(authRsvp(env.ctx, good, a.rsvpId, { allowQuery: true }).id).toBe(a.rsvpId);
    // Query secrets are only for the stream.
    expect((await httpError(() => authRsvp(env.ctx, good, a.rsvpId))).status).toBe(404);
    const ac = new AbortController();
    const res = streamTicket(env.ctx, new Request(good.url, { signal: ac.signal }), a.rsvpId, { pollMs: 10 });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    ac.abort();
  });

  it("wallet endpoints need a secret of an RSVP linked to that wallet", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const a = await rsvpAs(env.ctx, ev);
    const b = await rsvpAs(env.ctx, ev);
    const node = await registerGuestNode(
      env.ctx,
      apiRequest("/api/guest-nodes", { body: { rsvpId: a.rsvpId, nodePubkey: env.sim.addPayer(), ckbAddress: TESTNET_ADDRESS }, secret: a.rsvpSecret }),
    );
    const get = (secret?: string) => requireGuestNode(env.ctx, apiRequest(`/api/guest-nodes/${node.id}`, { secret }), node.id);
    expect(guestNodeDto(env.ctx, get(a.rsvpSecret).node).id).toBe(node.id);
    for (const secret of [undefined, "nope", b.rsvpSecret]) expect((await httpError(() => get(secret))).status).toBe(404);
    // Registering against someone else's RSVP needs that RSVP's secret.
    const err = await httpError(() =>
      registerGuestNode(env.ctx, apiRequest("/api/guest-nodes", { body: { rsvpId: b.rsvpId, nodePubkey: env.sim.addPayer(), ckbAddress: TESTNET_ADDRESS }, secret: a.rsvpSecret })),
    );
    expect(err.status).toBe(404);
    expect(buildTicket(env.ctx, b.rsvpId).status).toBe("needs_setup");
  });
});
