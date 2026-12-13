// Late-arrival cutoff: a check-in recorded after the doors close admits the guest and keeps the
// hold. It is its own state (admitted_late), never a check-in, and its hold is settled through its
// own guarded path; "a hash with a check-in is never settled" stays exactly as strict.
import { describe, expect, it, vi } from "vitest";
import type { Ctx } from "@/lib/server/context";
import type { DoorLinkDto, ScanResultDto } from "@/lib/shared/api";
import { runGuard } from "@/lib/server/jobs/guard";
import { runReconcile } from "@/lib/server/jobs/reconcile";
import { runSettlement } from "@/lib/server/jobs/settle";
import { cancelEvent, createEvent, getEvent } from "@/lib/server/services/events";
import { getHold, recordCheckin, recordRelease, requestLateSettle, requestSettle } from "@/lib/server/services/holds";
import { listReceipts, verifyLog } from "@/lib/server/services/receipts";
import { buildTicket, reliability } from "@/lib/server/services/tickets";
import { body, heldGuest, holdState, hostEnv, hostRequest, params, plainRequest, rpcCount, rsvpState, seedEvent, seedRsvp, type HostEnv } from "../api/host/helpers";
import { HOUR } from "../helpers/ctx";

const holder = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/server/context", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/server/context")>();
  return { ...mod, getContext: () => holder.ctx as Ctx };
});

const doorLinks = await import("@/app/api/host/events/[id]/door-links/route");
const doorInfo = await import("@/app/api/door/[token]/route");
const scan = await import("@/app/api/door/[token]/scan/route");
const byName = await import("@/app/api/door/[token]/checkin-by-name/route");

const MIN = 60_000;

async function setup(over: { doorsAfterStartMs?: number } = {}) {
  const env = hostEnv();
  holder.ctx = env.ctx;
  const start = env.clock.now() + 19 * HOUR;
  const ev = seedEvent(env, env.host, {
    capacity: 20,
    kind: "in_person",
    place: "iHub",
    starts_at: start,
    ends_at: start + 2 * HOUR,
    doors_close_at: start + (over.doorsAfterStartMs ?? 30 * MIN),
  });
  const res = await doorLinks.POST(hostRequest(env, `/api/host/events/${ev.id}/door-links`, { body: { label: "Main door" } }), params({ id: ev.id }));
  const link = await body<DoorLinkDto>(res);
  const token = link.url.split("/door/")[1]!;
  return { env, ev, token };
}

async function doScan(token: string, qr: string): Promise<ScanResultDto> {
  const res = await scan.POST(plainRequest(`/api/door/${token}/scan`, { body: { qr } }), params({ token }));
  expect(res.status).toBe(200);
  return body<ScanResultDto>(res);
}

function at(env: HostEnv, t: number): void {
  env.clock.t = t;
}

function count(env: HostEnv, sql: string, ...args: unknown[]): number {
  return (env.ctx.db.prepare(sql).get(...args) as { n: number }).n;
}

describe("late arrivals: on time or late is decided by server time at the moment of check-in", () => {
  it("1 ms before and exactly at the doors time is a check-in; 1 ms after admits late and keeps the hold", async () => {
    const { env, ev, token } = await setup();
    const early = await heldGuest(env, ev, { name: "Early" });
    const exact = await heldGuest(env, ev, { name: "Exact" });
    const late = await heldGuest(env, ev, { name: "Late" });
    const doors = ev.doors_close_at!;

    at(env, doors - 1);
    expect(await doScan(token, early.qr)).toMatchObject({ result: "checked_in", releaseStatus: "released" });
    at(env, doors);
    expect(await doScan(token, exact.qr)).toMatchObject({ result: "checked_in", releaseStatus: "released" });
    at(env, doors + 1);
    const cancelsBefore = rpcCount(env, "cancel_invoice");
    expect(await doScan(token, late.qr)).toEqual({ result: "admitted_late", name: "Late", ticketId: late.rsvp.ticket_id, at: doors + 1, holdKept: true });

    expect(rsvpState(env, late.rsvp.id)).toBe("admitted_late");
    expect(holdState(env, late.holdId)).toBe("held");
    expect(rpcCount(env, "cancel_invoice")).toBe(cancelsBefore);
    // Not a check-in: no checkins row, its own late_admits row.
    expect(count(env, "SELECT COUNT(*) AS n FROM checkins WHERE rsvp_id = ?", late.rsvp.id)).toBe(0);
    expect(count(env, "SELECT COUNT(*) AS n FROM late_admits WHERE rsvp_id = ?", late.rsvp.id)).toBe(1);
    expect(holdState(env, early.holdId)).toBe("cancelled");
    expect(holdState(env, exact.holdId)).toBe("cancelled");

    const t = buildTicket(env.ctx, late.rsvp.id);
    expect(t).toMatchObject({ status: "admitted_late", checkin: null, lateAdmit: { method: "door_scan", at: doors + 1 }, doorsCloseAt: doors });
    const log = listReceipts(env.ctx, ev.id).map((r) => JSON.parse(r.body) as { method: string; outcome: string; ticket_id: string });
    expect(log.map((e) => [e.ticket_id, e.method, e.outcome])).toEqual([
      [early.rsvp.ticket_id, "door_scan", "released"],
      [exact.rsvp.ticket_id, "door_scan", "released"],
      [late.rsvp.ticket_id, "door_scan", "admitted_late"],
    ]);
  });

  it("every entry point uses the same rule: name, online code and venue code after the doors close", async () => {
    const { env, ev, token } = await setup();
    const a = await heldGuest(env, ev, { name: "Ada" });
    const b = await heldGuest(env, ev);
    const c = await heldGuest(env, ev);
    at(env, ev.doors_close_at! + MIN);
    const res = await byName.POST(plainRequest(`/api/door/${token}/checkin-by-name`, { body: { rsvpId: a.rsvp.id } }), params({ token }));
    expect(await body(res)).toMatchObject({ result: "admitted_late", name: "Ada", holdKept: true });
    expect(recordCheckin(env.ctx, { rsvpId: b.rsvp.id, method: "online_code" }, "system")).toMatchObject({ ok: true, late: true, holdKept: true });
    expect(recordCheckin(env.ctx, { rsvpId: c.rsvp.id, method: "self_code" }, "system")).toMatchObject({ ok: true, late: true });
    for (const g of [a, b, c]) {
      expect(rsvpState(env, g.rsvp.id)).toBe("admitted_late");
      expect(holdState(env, g.holdId)).toBe("held");
    }
  });

  it("concurrent scans of one late ticket admit it once; the rest are duplicates and nothing is cancelled", async () => {
    const { env, ev, token } = await setup();
    const g = await heldGuest(env, ev, { name: "Grace" });
    at(env, ev.doors_close_at! + 5 * MIN);
    const results = await Promise.all([
      doScan(token, g.qr),
      doScan(token, g.qr),
      byName.POST(plainRequest(`/api/door/${token}/checkin-by-name`, { body: { rsvpId: g.rsvp.id } }), params({ token })).then((r) => body<ScanResultDto>(r)),
    ]);
    expect(results.filter((r) => r.result === "admitted_late")).toHaveLength(1);
    const dups = results.filter((r) => r.result === "duplicate");
    expect(dups).toHaveLength(2);
    for (const d of dups) expect(d).toMatchObject({ late: true, byDoor: "Main door" });
    expect(count(env, "SELECT COUNT(*) AS n FROM late_admits")).toBe(1);
    expect(listReceipts(env.ctx, ev.id)).toHaveLength(1);
    expect(rpcCount(env, "cancel_invoice")).toBe(0);
  });

  it("a scan sent before the doors close but recorded after is late: the time the check-in is recorded decides", async () => {
    const { env, ev, token } = await setup();
    const a = await heldGuest(env, ev);
    const b = await heldGuest(env, ev);
    const doors = ev.doors_close_at!;
    at(env, doors - 1);
    const sentEarly = doScan(token, a.qr);
    // The request is still being read when the clock passes the doors time.
    at(env, doors + 1);
    expect(await sentEarly).toMatchObject({ result: "admitted_late", at: doors + 1 });
    // And the other way round: sent "late" by the phone's clock, recorded on time by the server's.
    at(env, doors);
    expect(await doScan(token, b.qr)).toMatchObject({ result: "checked_in", at: doors });
    expect(holdState(env, a.holdId)).toBe("held");
    expect(holdState(env, b.holdId)).toBe("cancelled");
  });

  it("a check-in and a late admit never both exist for one ticket", async () => {
    const { env, ev, token } = await setup();
    const g = await heldGuest(env, ev);
    at(env, ev.doors_close_at! - MIN);
    expect(await doScan(token, g.qr)).toMatchObject({ result: "checked_in" });
    at(env, ev.doors_close_at! + MIN);
    expect(await doScan(token, g.qr)).toMatchObject({ result: "duplicate" });
    expect(rsvpState(env, g.rsvp.id)).toBe("checked_in");
    expect(count(env, "SELECT COUNT(*) AS n FROM late_admits")).toBe(0);

    const h = await heldGuest(env, ev);
    expect(await doScan(token, h.qr)).toMatchObject({ result: "admitted_late" });
    // A later entry by name is a duplicate, not a check-in that would release the hold.
    expect(recordCheckin(env.ctx, { rsvpId: h.rsvp.id, method: "name" }, "system")).toMatchObject({ ok: true, duplicate: true, late: true });
    expect(count(env, "SELECT COUNT(*) AS n FROM checkins WHERE rsvp_id = ?", h.rsvp.id)).toBe(0);
  });

  it("no doors time: every arrival is a normal check-in, however late", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = seedEvent(env, env.host, { kind: "in_person", place: "iHub", capacity: 5 });
    const g = await heldGuest(env, ev);
    at(env, ev.ends_at - MIN);
    expect(recordCheckin(env.ctx, { rsvpId: g.rsvp.id, method: "name" }, "system")).toMatchObject({ ok: true, late: false });
    expect(rsvpState(env, g.rsvp.id)).toBe("checked_in");
  });

  it("a guest without a hold is admitted late with nothing kept; a free-released guest is not admitted; a late release keeps its hold", async () => {
    const { env, ev, token } = await setup();
    const noHold = seedRsvp(env, ev, { state: "reserved" });
    const freed = await heldGuest(env, ev);
    expect(recordRelease(env.ctx, freed.rsvp.id, "system")).toMatchObject({ ok: true, late: false });
    const lateRel = await heldGuest(env, ev);
    at(env, ev.release_cutoff_at + MIN);
    expect(recordRelease(env.ctx, lateRel.rsvp.id, "system")).toMatchObject({ ok: true, late: true });
    at(env, ev.doors_close_at! + MIN);
    expect(recordCheckin(env.ctx, { rsvpId: noHold.id, method: "name" }, "system")).toMatchObject({ ok: true, late: true, holdKept: false });
    expect(recordCheckin(env.ctx, { rsvpId: freed.rsvp.id, method: "name" }, "system")).toEqual({ ok: false, reason: "not_admissible" });
    expect(await doScan(token, lateRel.qr)).toMatchObject({ result: "admitted_late", holdKept: true });
    expect(holdState(env, lateRel.holdId)).toBe("held");
  });
});

describe("late arrivals: the kept hold settles through its own guarded path", () => {
  it("settles at end plus grace with a late_arrival log entry; the guest stays admitted late and showed up", async () => {
    const { env, ev, token } = await setup();
    const late = await heldGuest(env, ev);
    const noShow = await heldGuest(env, ev);
    at(env, ev.doors_close_at! + MIN);
    await doScan(token, late.qr);
    // Nobody checked in on time: the late admit alone is evidence the event took place.
    at(env, ev.ends_at + ev.grace_minutes * MIN);
    const report = await runSettlement(env.ctx);
    expect(report.errors).toBe(0);
    expect(holdState(env, late.holdId)).toBe("settled");
    expect(holdState(env, noShow.holdId)).toBe("settled");
    expect(rsvpState(env, late.rsvp.id)).toBe("admitted_late");
    expect(rsvpState(env, noShow.rsvp.id)).toBe("kept");
    const log = listReceipts(env.ctx, ev.id);
    expect(verifyLog(env.ctx.log.publicKeyB64u, log).ok).toBe(true);
    const entries = log.map((r) => JSON.parse(r.body) as { method: string; outcome: string; ticket_id: string; payment_hash: string });
    expect(entries.filter((e) => e.ticket_id === late.rsvp.ticket_id).map((e) => [e.method, e.outcome])).toEqual([
      ["door_scan", "admitted_late"],
      ["late_arrival", "kept"],
    ]);
    expect(entries.filter((e) => e.ticket_id === noShow.rsvp.ticket_id).map((e) => [e.method, e.outcome])).toEqual([["no_show", "kept"]]);
    // The simulated receiver starts with 100 CKB; two holds of 100 CKB were kept.
    expect(env.sim.receiverBalance("host")).toBe(300n * 100_000_000n);
    expect(buildTicket(env.ctx, late.rsvp.id)).toMatchObject({ status: "admitted_late", hold: { state: "settled" } });
    // A late arrival showed up; a no-show did not.
    expect(reliability(env.ctx, late.rsvp.guest_id)).toEqual({ attended: 1, total: 1 });
    expect(reliability(env.ctx, noShow.rsvp.guest_id)).toEqual({ attended: 0, total: 1 });
    expect((env.ctx.db.prepare("SELECT status FROM events WHERE id = ?").get(ev.id) as { status: string }).status).toBe("completed");
  });

  it("the no-show settle refuses an admitted-late guest, and the late settle refuses anyone else", async () => {
    const { env, ev, token } = await setup();
    const late = await heldGuest(env, ev);
    const held = await heldGuest(env, ev);
    at(env, ev.doors_close_at! + MIN);
    await doScan(token, late.qr);
    expect(await requestSettle(env.ctx, late.holdId, "worker")).toMatchObject({ ok: false, reason: "rsvp_not_settleable" });
    expect(await requestLateSettle(env.ctx, held.holdId, "worker")).toMatchObject({ ok: false, reason: "rsvp_not_settleable" });
    expect(holdState(env, late.holdId)).toBe("held");
    expect(holdState(env, held.holdId)).toBe("held");
  });

  it("never settles a hash with a check-in, even if a late admit row exists for it", async () => {
    const { env, ev, token } = await setup();
    const g = await heldGuest(env, ev);
    at(env, ev.doors_close_at! + MIN);
    await doScan(token, g.qr);
    // A corrupted database with both rows: the invariant still wins.
    env.ctx.db.prepare("INSERT INTO checkins (id, rsvp_id, method, at) VALUES ('x', ?, 'name', ?)").run(g.rsvp.id, env.clock.now());
    expect(await requestLateSettle(env.ctx, g.holdId, "worker")).toMatchObject({ ok: false, reason: "has_checkin" });
    expect(await requestSettle(env.ctx, g.holdId, "worker")).toMatchObject({ ok: false, reason: "has_checkin" });
    expect(holdState(env, g.holdId)).toBe("held");
  });

  it("a late admit racing the no-show settle: the settle that commits first wins, with exactly one kept entry", async () => {
    // Order 1: the no-show settle commits first; the late scan is then refused.
    {
      const { env, ev, token } = await setup();
      const g = await heldGuest(env, ev);
      at(env, ev.ends_at + ev.grace_minutes * MIN);
      const settle = requestSettle(env.ctx, g.holdId, "worker");
      const scanned = doScan(token, g.qr);
      const [s, r] = await Promise.all([settle, scanned]);
      expect(s.ok).toBe(true);
      expect(r).toMatchObject({ result: "not_admissible", reason: "This hold was already kept as a no-show." });
      expect(rsvpState(env, g.rsvp.id)).toBe("kept");
      expect(count(env, "SELECT COUNT(*) AS n FROM late_admits")).toBe(0);
      const kept = listReceipts(env.ctx, ev.id).filter((x) => x.outcome === "kept");
      expect(kept.map((x) => (JSON.parse(x.body) as { method: string }).method)).toEqual(["no_show"]);
    }
    // Order 2: the late admit commits first; the no-show path refuses and the late path keeps it.
    {
      const { env, ev, token } = await setup();
      const g = await heldGuest(env, ev);
      at(env, ev.ends_at + ev.grace_minutes * MIN);
      expect(await doScan(token, g.qr)).toMatchObject({ result: "admitted_late" });
      // The no-show path on its own refuses this hold.
      expect(await requestSettle(env.ctx, g.holdId, "worker")).toMatchObject({ ok: false, reason: "rsvp_not_settleable" });
      await runSettlement(env.ctx);
      expect(holdState(env, g.holdId)).toBe("settled");
      expect(rsvpState(env, g.rsvp.id)).toBe("admitted_late");
      const kept = listReceipts(env.ctx, ev.id).filter((x) => x.outcome === "kept");
      expect(kept.map((x) => (JSON.parse(x.body) as { method: string }).method)).toEqual(["late_arrival"]);
    }
    // Truly interleaved, scan and settle job started together, then the next settle run: one
    // consistent outcome and one kept entry, whichever way the interleaving fell.
    for (let i = 0; i < 4; i++) {
      const { env, ev, token } = await setup();
      const g = await heldGuest(env, ev);
      at(env, ev.ends_at + ev.grace_minutes * MIN);
      const jobs = i % 2 === 0 ? [doScan(token, g.qr), runSettlement(env.ctx)] : [runSettlement(env.ctx), doScan(token, g.qr)];
      await Promise.all(jobs);
      await runSettlement(env.ctx);
      expect(holdState(env, g.holdId)).toBe("settled");
      const state = rsvpState(env, g.rsvp.id);
      const lateRows = count(env, "SELECT COUNT(*) AS n FROM late_admits");
      expect(state === "admitted_late" ? lateRows : 1 - lateRows).toBe(1);
      expect(["admitted_late", "kept"]).toContain(state);
      const kept = listReceipts(env.ctx, ev.id).filter((x) => x.outcome === "kept");
      expect(kept.map((x) => (JSON.parse(x.body) as { method: string }).method)).toEqual([state === "kept" ? "no_show" : "late_arrival"]);
      expect(count(env, "SELECT COUNT(*) AS n FROM checkins")).toBe(0);
    }
  });

  it("the late settle job and a direct late settle at once send one settle", async () => {
    const { env, ev, token } = await setup();
    const g = await heldGuest(env, ev);
    at(env, ev.doors_close_at! + MIN);
    await doScan(token, g.qr);
    at(env, ev.ends_at + ev.grace_minutes * MIN);
    const settlesBefore = rpcCount(env, "settle_invoice");
    const [a, b] = await Promise.all([requestLateSettle(env.ctx, g.holdId, "worker"), requestLateSettle(env.ctx, g.holdId, "worker")]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect(rpcCount(env, "settle_invoice") - settlesBefore).toBe(1);
    expect(listReceipts(env.ctx, ev.id).filter((x) => x.outcome === "kept")).toHaveLength(1);
  });

  it("reconciliation after a restart leaves an admitted-late hold held (it is not a stranded check-in)", async () => {
    const { env, ev, token } = await setup();
    const g = await heldGuest(env, ev);
    at(env, ev.doors_close_at! + MIN);
    await doScan(token, g.qr);
    const rec = await runReconcile(env.ctx);
    expect(rec.summary?.checkinCancels).toBe(0);
    expect(getHold(env.ctx, g.holdId)!.state).toBe("held");
  });

  it("door info shows the doors time and the late count", async () => {
    const { env, ev, token } = await setup();
    const g = await heldGuest(env, ev);
    at(env, ev.doors_close_at! + MIN);
    await doScan(token, g.qr);
    const info = await body(await doorInfo.GET(plainRequest(`/api/door/${token}`), params({ token })));
    expect(info).toMatchObject({ doorsCloseAt: ev.doors_close_at, counts: { held: 0, checkedIn: 0, admittedLate: 1 } });
  });
});

describe("late arrivals: a kept hold that is released after all", () => {
  it("a host cancel after the doors closed releases it, logs it and tells the guest; they stay admitted late", async () => {
    const { env, ev, token } = await setup();
    const g = await heldGuest(env, ev);
    const noHold = seedRsvp(env, ev, { state: "reserved" });
    at(env, ev.doors_close_at! + MIN);
    await doScan(token, g.qr);
    recordCheckin(env.ctx, { rsvpId: noHold.id, method: "name" }, "system");
    await cancelEvent(env.ctx, env.host, getEvent(env.ctx, ev.id));
    expect(holdState(env, g.holdId)).toBe("cancelled");
    expect(rsvpState(env, g.rsvp.id)).toBe("admitted_late");
    expect(rsvpState(env, noHold.id)).toBe("admitted_late");
    const entries = listReceipts(env.ctx, ev.id).map((r) => JSON.parse(r.body) as { ticket_id: string; method: string; outcome: string });
    expect(entries.filter((e) => e.ticket_id === g.rsvp.ticket_id).map((e) => [e.method, e.outcome])).toEqual([
      ["door_scan", "admitted_late"],
      ["event_cancelled", "returned"],
    ]);
    const email = (env.ctx.db.prepare("SELECT email FROM guests WHERE id = ?").get(g.rsvp.guest_id) as { email: string }).email;
    expect(env.ctx.db.prepare("SELECT COUNT(*) AS n FROM emails WHERE to_email = ? AND kind = 'event_cancelled'").get(email)).toEqual({ n: 1 });
    expect(buildTicket(env.ctx, g.rsvp.id)).toMatchObject({ status: "admitted_late", hold: { state: "cancelled" } });
  });

  it("the guard returning it before the settle logs it as returned", async () => {
    const { env, ev, token } = await setup();
    const g = await heldGuest(env, ev);
    at(env, ev.doors_close_at! + MIN);
    await doScan(token, g.qr);
    at(env, getHold(env.ctx, g.holdId)!.guard_at! + 1);
    await runGuard(env.ctx);
    expect(holdState(env, g.holdId)).toBe("cancelled");
    expect(rsvpState(env, g.rsvp.id)).toBe("admitted_late");
    const last = JSON.parse(listReceipts(env.ctx, ev.id).at(-1)!.body) as { method: string; outcome: string };
    expect([last.method, last.outcome]).toEqual(["guard", "returned"]);
  });
});

describe("late arrivals: host rules", () => {
  it("doors must close between the start and the end, on the standard profile only", async () => {
    const env = hostEnv();
    const start = env.clock.now() + 30 * HOUR;
    const base = {
      title: "Doors",
      startsAt: start,
      endsAt: start + 2 * HOUR,
      timezone: "UTC",
      kind: "in_person" as const,
      place: "iHub",
      capacity: 10,
      bondCkb: 50,
      releaseCutoffAt: start - 2 * HOUR,
      graceMinutes: 60,
    };
    expect(() => createEvent(env.ctx, env.host, { ...base, doorsCloseAt: start - 1 })).toThrow(/between the start and the end/);
    expect(() => createEvent(env.ctx, env.host, { ...base, doorsCloseAt: start + 2 * HOUR })).toThrow(/between the start and the end/);
    expect(() => createEvent(env.ctx, env.host, { ...base, doorsCloseAt: start + HOUR, holdProfile: "judge_sandbox" })).toThrow(/standard hold profile/);
    expect(createEvent(env.ctx, env.host, { ...base, doorsCloseAt: start }).doors_close_at).toBe(start);
    expect(createEvent(env.ctx, env.host, { ...base }).doors_close_at).toBeNull();
  });
});
