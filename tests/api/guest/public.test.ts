import { describe, expect, it, vi } from "vitest";
import { attendanceLog } from "@/lib/server/services/attendance-log";
import { publicEventDto, recordFunnel } from "@/lib/server/services/events-public";
import { buildIcs } from "@/lib/server/services/ics";
import { recordCheckin } from "@/lib/server/services/holds";
import { releaseRsvp } from "@/lib/server/services/rsvps";
import { LogSigner } from "@/lib/server/crypto";
import { TICKET_STREAMS_PER_RSVP, openTicketStreams, streamTicket } from "@/lib/server/services/tickets";
import { HOUR, makeTestEnv, seedEvent, seedHost } from "../../helpers/ctx";
import { apiRequest, httpError, lockAndHold, rsvpAs } from "./helpers";

describe("GET /api/events/[slug]", () => {
  it("returns the public event with the seat counter and how to reach the hub", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 2, description: "Bring a laptop" });
    await rsvpAs(env.ctx, ev);
    await rsvpAs(env.ctx, ev);
    await rsvpAs(env.ctx, ev);
    const dto = await publicEventDto(env.ctx, ev.slug);
    expect(dto).toMatchObject({
      id: ev.id,
      slug: ev.slug,
      title: "Fiber onboarding",
      description: "Bring a laptop",
      hostName: "Test Host",
      capacity: 2,
      seatsHeld: 2,
      waitlistCount: 1,
      bondShannons: "10000000000",
      receiver: "host",
      receiverLabel: "host_node_demo",
      lockWindowOpensAt: ev.starts_at - 72 * HOUR,
      hubPubkey: env.sim.hubPubkey,
      fiberMode: "sim",
      guestChannelCkb: 500,
      serverTime: env.clock.now(),
      status: "published",
    });
    expect(dto.hubMultiaddr).toMatch(/^\/ip4\/127\.0\.0\.1\/tcp\/41010\/ws\/p2p\/Qm[1-9A-HJ-NP-Za-km-z]{44}$/);
    expect(JSON.stringify(dto)).not.toContain("meet.jit.si");
  });

  it("labels custodial fallback and a real host node, and hides drafts", async () => {
    const env = makeTestEnv();
    const fallback = seedEvent(env, seedHost(env, { mode: "fallback", is_demo_node: 0 }));
    expect(await publicEventDto(env.ctx, fallback.slug)).toMatchObject({ receiver: "hub", receiverLabel: "custodial_fallback" });
    const own = seedEvent(env, seedHost(env, { is_demo_node: 0 }));
    expect((await publicEventDto(env.ctx, own.slug)).receiverLabel).toBe("host_node");
    const draft = seedEvent(env, seedHost(env), { status: "draft" });
    expect((await httpError(() => publicEventDto(env.ctx, draft.slug))).status).toBe(404);
    const done = seedEvent(env, seedHost(env), { status: "completed" });
    expect((await publicEventDto(env.ctx, done.slug)).status).toBe("completed");
  });

  it("still renders when the hub is down (empty hub fields)", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    env.sim.faults.set("hub", { unreachable: true });
    const dto = await publicEventDto(env.ctx, ev.slug);
    expect(dto.hubPubkey).toBe("");
    expect(dto.hubMultiaddr).toBe("");
    expect(dto.seatsHeld).toBe(0);
  });
});

describe("GET /api/events/[slug]/ics", () => {
  it("writes UTC times, folds long lines, escapes text and carries no personal data", async () => {
    const env = makeTestEnv();
    const longTitle = "Fiber onboarding; hands-on, with a long title that keeps going well past seventy-five octets éé";
    const ev = seedEvent(env, seedHost(env), { title: longTitle, kind: "in_person", place: "Room 4, Level 2" });
    await rsvpAs(env.ctx, ev, { name: "Private Person", email: "private@example.org" });
    const ics = buildIcs(ev, { publicUrl: "http://localhost:41041/", now: env.clock.now() });
    expect(ics.startsWith("BEGIN:VCALENDAR\r\n")).toBe(true);
    expect(ics.endsWith("END:VCALENDAR\r\n")).toBe(true);
    expect(ics).toContain("DTSTART:20261216T130000Z\r\n");
    expect(ics).toContain("DTEND:20261216T134500Z\r\n");
    expect(ics).toContain("DTSTAMP:20261215T180000Z\r\n");
    expect(ics).toContain(`UID:${ev.id}@vowd`);
    expect(ics).toContain("LOCATION:Room 4\\, Level 2");
    expect(ics).toContain(`URL:http://localhost:41041/e/${ev.slug}`);
    for (const line of ics.split("\r\n")) expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(75);
    const unfolded = ics.replace(/\r\n /g, "");
    expect(unfolded).toContain("SUMMARY:Fiber onboarding\\; hands-on\\, with a long title");
    expect(unfolded).toContain("éé");
    expect(unfolded).toContain("Refundable hold of 100 CKB (test CKB).");
    expect(ics).not.toContain("Private Person");
    expect(ics).not.toContain("private@example.org");
  });

  it("hides the call link of online events and marks cancelled events", () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { status: "cancelled" });
    const ics = buildIcs(ev, { publicUrl: "http://x", now: env.clock.now() });
    expect(ics).toContain("STATUS:CANCELLED");
    expect(ics).toContain("LOCATION:Online: the call link is on your ticket");
    expect(ics).not.toContain("meet.jit.si");
  });
});

describe("GET /api/log/[slug]", () => {
  it("lists signed outcomes without names or emails and verifies the chain", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 5 });
    const a = await rsvpAs(env.ctx, ev, { name: "Alice Visible", email: "alice@example.org" });
    const b = await rsvpAs(env.ctx, ev, { name: "Bob Visible", email: "bob@example.org" });
    const la = await lockAndHold(env, ev, a);
    await lockAndHold(env, ev, b);
    recordCheckin(env.ctx, { rsvpId: a.rsvpId, method: "name" }, "door:test");
    await releaseRsvp(env.ctx, apiRequest(`/api/rsvps/${b.rsvpId}/release`, { method: "POST", secret: b.rsvpSecret }), b.rsvpId);
    const log = attendanceLog(env.ctx, `${ev.slug}.json`);
    expect(log.verified).toBe(true);
    expect(log.algorithm).toBe("Ed25519");
    expect(log.logPublicKey).toBe(env.ctx.log.publicKeyB64u);
    expect(log.counts).toEqual({ released: 2, kept: 0, returned: 0, stayed: 0, admitted_late: 0, no_bond: 0 });
    expect(log.entries.map((e) => [e.seq, e.ticketId, e.method])).toEqual([
      [1, a.ticketId, "name"],
      [2, b.ticketId, "free_release"],
    ]);
    expect(log.entries[0]?.paymentHash).toBe(la.plan.paymentHash);
    expect(log.entries[1]?.prevHash).not.toBe("genesis");
    const text = JSON.stringify(log);
    for (const secret of ["Visible", "alice@", "bob@", "example.org"]) expect(text).not.toContain(secret);

    env.ctx.db.prepare("UPDATE receipts SET body = replace(body, '\"name\"', '\"door_scan\"') WHERE seq = 1 AND event_id = ?").run(ev.id);
    expect(attendanceLog(env.ctx, ev.slug).verified).toBe(false);
  });
});

describe("attendance log verification", () => {
  it("verifies each signature once per change to the log, and still catches an edit in place", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 5 });
    const a = await rsvpAs(env.ctx, ev);
    const b = await rsvpAs(env.ctx, ev);
    await lockAndHold(env, ev, a);
    await lockAndHold(env, ev, b);
    recordCheckin(env.ctx, { rsvpId: a.rsvpId, method: "name" }, "door:test");
    const verify = vi.spyOn(LogSigner, "verify");
    try {
      expect(attendanceLog(env.ctx, ev.slug).verified).toBe(true);
      const once = verify.mock.calls.length;
      expect(once).toBe(1);
      for (let i = 0; i < 5; i++) expect(attendanceLog(env.ctx, ev.slug).verified).toBe(true);
      expect(verify.mock.calls.length).toBe(once); // unchanged log: no new verification
      recordCheckin(env.ctx, { rsvpId: b.rsvpId, method: "name" }, "door:test");
      expect(attendanceLog(env.ctx, ev.slug).verified).toBe(true);
      expect(verify.mock.calls.length).toBe(once + 2);
      env.ctx.db.prepare("UPDATE receipts SET signature = ? WHERE seq = 2 AND event_id = ?").run("A".repeat(86), ev.id);
      expect(attendanceLog(env.ctx, ev.slug).verified).toBe(false);
    } finally {
      verify.mockRestore();
    }
  });
});

describe("POST /api/events/[slug]/funnel", () => {
  it("stores allow-listed kinds with an anonymous session only", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const send = (body: unknown) => recordFunnel(env.ctx, apiRequest(`/api/events/${ev.slug}/funnel`, { body }), ev.slug);
    await send({ kind: "page_open", session: "s_abcdefgh" });
    await send({ kind: "setup_done", session: "s_abcdefgh", durationMs: 95_000 });
    expect((await httpError(() => send({ kind: "email_seen", session: "s_abcdefgh" }))).code).toBe("invalid");
    expect((await httpError(() => send({ kind: "page_open", session: "a@b.c" }))).code).toBe("invalid");
    const rows = env.ctx.db.prepare("SELECT kind, session, duration_ms FROM funnel_events WHERE event_id = ? ORDER BY id").all(ev.id);
    expect(rows).toEqual([
      { kind: "page_open", session: "s_abcdefgh", duration_ms: null },
      { kind: "setup_done", session: "s_abcdefgh", duration_ms: 95_000 },
    ]);
  });
});

describe("GET /api/rsvps/[id]/stream", () => {
  it("sends the ticket at once, again on every change, heartbeats, and stops on abort", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const g = await rsvpAs(env.ctx, ev);
    const ac = new AbortController();
    const req = new Request(`http://localhost/api/rsvps/${g.rsvpId}/stream?s=${g.rsvpSecret}`, { signal: ac.signal });
    const res = streamTicket(env.ctx, req, g.rsvpId, { pollMs: 10, heartbeatMs: 30 });
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    const body = res.body;
    if (!body) throw new Error("no body");
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const tickets = () =>
      [...buffer.matchAll(/event: ticket\ndata: (.*)\n\n/g)].map((m) => JSON.parse(m[1] ?? "{}") as { status: string; version: number });
    const readUntil = async (pred: () => boolean) => {
      const deadline = Date.now() + 3_000;
      while (!pred()) {
        if (Date.now() > deadline) throw new Error(`stream timed out; got: ${buffer}`);
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
    };
    await readUntil(() => tickets().length === 1);
    expect(buffer.startsWith("retry: 2000\n\n")).toBe(true);
    expect(tickets()[0]?.status).toBe("needs_setup");
    await lockAndHold(env, ev, g);
    await readUntil(() => tickets().some((t) => t.status === "held"));
    await readUntil(() => buffer.includes(": keep-alive\n\n"));
    const count = tickets().length;
    // No change, no new event (heartbeats only).
    await new Promise((r) => setTimeout(r, 60));
    await readUntil(() => buffer.split(": keep-alive").length > 2);
    expect(tickets().length).toBe(count);
    ac.abort();
    let done = false;
    for (let i = 0; i < 50 && !done; i++) done = (await reader.read()).done;
    expect(done).toBe(true);
  });

  it("keeps at most 3 streams per ticket open: a new one closes the oldest", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const g = await rsvpAs(env.ctx, ev);
    const open = () => {
      const ac = new AbortController();
      const res = streamTicket(env.ctx, new Request(`http://localhost/api/rsvps/${g.rsvpId}/stream`, { signal: ac.signal }), g.rsvpId, { pollMs: 10 });
      return { ac, reader: res.body!.getReader() };
    };
    const streams = Array.from({ length: TICKET_STREAMS_PER_RSVP + 1 }, open);
    expect(openTicketStreams(g.rsvpId)).toBe(TICKET_STREAMS_PER_RSVP);
    // The oldest ends; the newest is live.
    let done = false;
    for (let i = 0; i < 50 && !done; i++) done = (await streams[0]!.reader.read()).done;
    expect(done).toBe(true);
    expect((await streams.at(-1)!.reader.read()).done).toBe(false);
    for (const s of streams) s.ac.abort();
    expect(openTicketStreams(g.rsvpId)).toBe(0);
  });
});
