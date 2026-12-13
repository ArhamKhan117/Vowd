import { describe, expect, it, vi } from "vitest";
import type { Ctx } from "@/lib/server/context";
import type { AdminOverviewDto, DashboardDto, OnlineCodeDto } from "@/lib/shared/api";
import { recordCheckin, recordRelease } from "@/lib/server/services/holds";
import { csvField, toCsv } from "@/lib/server/services/csv";
import { DASHBOARD_STREAMS_PER_SESSION, openDashboardStreams } from "@/lib/server/services/dashboard";
import { sha256Hex } from "@/lib/server/crypto";
import { body, heldGuest, hostEnv, hostRequest, params, plainRequest, seedEvent, seedRsvp } from "./helpers";

const holder = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/server/context", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/server/context")>();
  return { ...mod, getContext: () => holder.ctx as Ctx };
});

const dashboard = await import("@/app/api/host/events/[id]/dashboard/route");
const stream = await import("@/app/api/host/events/[id]/stream/route");
const csv = await import("@/app/api/host/events/[id]/export.csv/route");
const onlineCode = await import("@/app/api/host/events/[id]/online-code/route");
const overview = await import("@/app/api/admin/overview/route");

function setState(ctx: Ctx, key: string, value: string): void {
  ctx.db
    .prepare("INSERT INTO system_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at")
    .run(key, value, ctx.clock.now());
}

describe("dashboard", () => {
  it("counts held, released, checked in, waitlisted and no-shows, with host-only names and emails", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = seedEvent(env, env.host, { capacity: 10 });
    const held = await heldGuest(env, ev, { name: "Held Guest" });
    const arrived = await heldGuest(env, ev, { name: "Arrived Guest" });
    const leaving = await heldGuest(env, ev, { name: "Leaving Guest" });
    seedRsvp(env, ev, { state: "waitlisted", waitlist_position: 1, seat_lease_expires_at: null });
    seedRsvp(env, ev, { state: "reserved" });
    recordCheckin(env.ctx, { rsvpId: arrived.rsvp.id, method: "door_scan" }, "door:x");
    recordRelease(env.ctx, leaving.rsvp.id, "system");
    setState(env.ctx, "hub_ok", "1");
    setState(env.ctx, "last_reconciliation", JSON.stringify({ at: env.clock.now(), rebuilt: 3, message: "Rebuilt 3 holds from node state" }));

    const res = await dashboard.GET(hostRequest(env, `/api/host/events/${ev.id}/dashboard`), params({ id: ev.id }));
    expect(res.status).toBe(200);
    const d = await body<DashboardDto>(res);
    expect(d.counts).toEqual({ rsvps: 5, held: 1, released: 1, checkedIn: 1, noShows: 0, kept: 0, returned: 0, waitlisted: 1, admittedLate: 0, requests: 0, waived: 0 });
    const row = d.rows.find((r) => r.rsvpId === held.rsvp.id)!;
    expect(row).toMatchObject({ name: "Held Guest", ticketStatus: "held", hold: { paymentHash: held.paymentHash, state: "held", statusSource: "get_invoice on host node" } });
    expect(row.email).toMatch(/@example\.org$/);
    expect(d.rows.find((r) => r.rsvpId === arrived.rsvp.id)!.checkin?.method).toBe("door_scan");
    // The check-in and the release only queued their cancels (no flush here), so all three TLCs
    // are still pending on the hub-to-host channel.
    expect(d.nodes).toEqual({ hubOk: true, receiverOk: true, pendingTlcs: 3, tlcCap: 125 });
    expect(d.reconciliation).toEqual({ at: env.clock.now(), rebuilt: 3, message: "Rebuilt 3 holds from node state" });
    expect(d.paymentsPaused).toBe(false);
    expect(d.event.id).toBe(ev.id);

    // After the end, a seat still held without a check-in is a no-show.
    env.clock.advance(ev.ends_at - env.clock.now() + 1);
    const later = await body<DashboardDto>(await dashboard.GET(hostRequest(env, `/api/host/events/${ev.id}/dashboard`), params({ id: ev.id })));
    expect(later.counts.noShows).toBe(1);
  });

  it("shows alarms for this event's holds and the payments-paused flag", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = seedEvent(env, env.host);
    const g = await heldGuest(env, ev);
    const { raiseAlarm } = await import("@/lib/server/audit");
    raiseAlarm(env.ctx, "hold", g.holdId, "warn", "Hold is close to its deadline");
    raiseAlarm(env.ctx, "hold", "someone-elses-hold", "critical", "Not this event");
    setState(env.ctx, "payments_paused", "true");
    const d = await body<DashboardDto>(await dashboard.GET(hostRequest(env, `/api/host/events/${ev.id}/dashboard`), params({ id: ev.id })));
    expect(d.alarms.map((a) => a.message)).toEqual(["Hold is close to its deadline"]);
    expect(d.paymentsPaused).toBe(true);
  });

  it("streams a dashboard event at once and again when something changes", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = seedEvent(env, env.host);
    const ac = new AbortController();
    const res = await stream.GET(hostRequest(env, `/api/host/events/${ev.id}/stream`, { signal: ac.signal }), params({ id: ev.id }));
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const nextDashboard = async (): Promise<DashboardDto> => {
      for (;;) {
        const idx = buf.indexOf("event: dashboard\n");
        if (idx >= 0) {
          const end = buf.indexOf("\n\n", idx);
          if (end >= 0) {
            const chunk = buf.slice(idx, end);
            buf = buf.slice(end + 2);
            return JSON.parse(chunk.split("\ndata: ")[1]!) as DashboardDto;
          }
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("stream ended");
        buf += decoder.decode(value);
      }
    };
    const first = await nextDashboard();
    expect(first.counts.rsvps).toBe(0);
    await heldGuest(env, ev);
    const second = await nextDashboard();
    expect(second.counts.held).toBe(1);
    expect(second.version).toBeGreaterThan(first.version);
    ac.abort();
    const { done } = await reader.read();
    expect(done).toBe(true);
  });

  it("keeps at most 5 dashboard streams per session open: a new one closes the oldest", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = seedEvent(env, env.host);
    const sessionKey = sha256Hex(env.cookie.split("=")[1]!);
    const open = async () => {
      const ac = new AbortController();
      const res = await stream.GET(hostRequest(env, `/api/host/events/${ev.id}/stream`, { signal: ac.signal }), params({ id: ev.id }));
      return { ac, reader: res.body!.getReader() };
    };
    const streams = [];
    for (let i = 0; i <= DASHBOARD_STREAMS_PER_SESSION; i++) streams.push(await open());
    expect(openDashboardStreams(sessionKey)).toBe(DASHBOARD_STREAMS_PER_SESSION);
    let done = false;
    for (let i = 0; i < 50 && !done; i++) done = (await streams[0]!.reader.read()).done;
    expect(done).toBe(true);
    expect((await streams.at(-1)!.reader.read()).done).toBe(false);
    for (const s of streams) s.ac.abort();
    expect(openDashboardStreams(sessionKey)).toBe(0);
  });
});

describe("CSV export", () => {
  it("quotes per RFC 4180 and defuses spreadsheet formulas", () => {
    expect(csvField("plain")).toBe("plain");
    expect(csvField("Smith, Jo")).toBe('"Smith, Jo"');
    expect(csvField('Say "hi"')).toBe('"Say ""hi"""');
    expect(csvField("two\nlines")).toBe('"two\nlines"');
    expect(csvField("=HYPERLINK(\"http://x\")")).toBe("\"'=HYPERLINK(\"\"http://x\"\")\"");
    expect(csvField("+254700")).toBe("'+254700");
    expect(csvField("-1")).toBe("'-1");
    expect(csvField("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(csvField("\tcmd")).toBe("'\tcmd");
    expect(csvField(null)).toBe("");
    expect(toCsv([["a", "b"], ["c", "d"]])).toBe("a,b\r\nc,d\r\n");
  });

  it("exports names, emails, ticket, status, payment hash, check-in and outcome for the host only", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    // A fixed slug: the shared seed helper's random slugs may hold characters real slugs never do.
    const ev = seedEvent(env, env.host, { capacity: 10, slug: "csv-export-test" });
    const evil = await heldGuest(env, ev, { name: '=cmd|"/c calc"!A1' });
    const comma = await heldGuest(env, ev, { name: "Okafor, Chidi" });
    recordCheckin(env.ctx, { rsvpId: comma.rsvp.id, method: "name" }, "door:x");
    const res = await csv.GET(hostRequest(env, `/api/host/events/${ev.id}/export.csv`), params({ id: ev.id }));
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8");
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="vowd-csv-export-test-guests.csv"');
    const text = (await res.text()).replace(/^﻿/, "");
    const lines = text.split("\r\n");
    expect(lines[0]).toBe("name,email,ticket_id,status,payment_hash,checkin_method,checkin_at_utc,outcome");
    expect(text).toContain(`"'=cmd|""/c calc""!A1",`);
    expect(text).toContain(`${evil.rsvp.ticket_id},held,${evil.paymentHash},,,held`);
    expect(text).toContain(`"Okafor, Chidi",`);
    expect(text).toMatch(new RegExp(`${comma.rsvp.ticket_id},checked_in,${comma.paymentHash},name,\\d{4}-\\d{2}-\\d{2}T`));
    expect(lines.at(-1)).toBe("");
    expect((await csv.GET(hostRequest(env, `/api/host/events/${ev.id}/export.csv`, { cookie: null }), params({ id: ev.id }))).status).toBe(401);
  });
});

describe("online code", () => {
  it("shows the rotating code with joined and stayed counts for online events only", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = seedEvent(env, env.host, { kind: "online" });
    const g = await heldGuest(env, ev);
    // Before the start the minute counts down instead of reading 0.
    env.clock.advance(ev.starts_at - env.clock.now() - 90 * 60_000);
    const early = await body<OnlineCodeDto>(await onlineCode.GET(hostRequest(env, `/api/host/events/${ev.id}/online-code`), params({ id: ev.id })));
    expect(early.minuteOfEvent).toBe(-90);
    recordCheckin(env.ctx, { rsvpId: g.rsvp.id, method: "online_code" }, `guest:${g.rsvp.id}`);
    env.clock.advance(ev.starts_at - env.clock.now() + 5 * 60_000 + 10_000);
    const res = await onlineCode.GET(hostRequest(env, `/api/host/events/${ev.id}/online-code`), params({ id: ev.id }));
    expect(res.status).toBe(200);
    const c = await body<OnlineCodeDto>(res);
    expect(c.code).toMatch(/^\d{6}$/);
    expect(c.rotatesAt - c.windowStartedAt).toBe(60_000);
    expect(c).toMatchObject({ minuteOfEvent: 5, joined: 1, stayed: 0 });

    const inPerson = seedEvent(env, env.host, { kind: "in_person", place: "Hall" });
    expect((await onlineCode.GET(hostRequest(env, `/api/host/events/${inPerson.id}/online-code`), params({ id: inPerson.id }))).status).toBe(409);
  });
});

describe("admin overview", () => {
  it("shows hub and demo node health, channels, holds by state and audit rows without detail", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = seedEvent(env, env.host);
    await heldGuest(env, ev);
    setState(env.ctx, "treasury_balance", "123400000000");
    const res = await overview.GET(plainRequest("/api/admin/overview", { headers: { "x-admin-secret": env.ctx.config.VOWD_ADMIN_SECRET } }));
    const o = await body<AdminOverviewDto>(res);
    expect(o.nodes[0]).toMatchObject({ name: "Vowd hub", ok: true, pubkey: env.sim.hubPubkey });
    expect(o.nodes[1]).toMatchObject({ ok: true, pubkey: env.hostNodePubkey });
    expect(o.nodes[1]!.channels[0]).toMatchObject({ peer: env.sim.hubPubkey, state: "ChannelReady", pendingTlcs: 1 });
    expect(o.holdsByState).toEqual({ held: 1 });
    expect(o.treasury).toMatchObject({ balanceShannons: "123400000000", floorShannons: "500000000000" });
    expect(o.recentAudit.length).toBeGreaterThan(0);
    expect(Object.keys(o.recentAudit[0]!)).toEqual(["at", "actor", "entity", "entityId", "action"]);
    expect(JSON.stringify(o)).not.toContain("preimage");
  });
});
