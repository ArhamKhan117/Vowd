// Approval-required events: a request locks the bond like a seat but waits for the host. Approve
// confirms the seat (capacity enforced at approval); decline, an unanswered request at the
// decision time, and a withdrawal all release the hold for free. A pending request never takes a
// seat, is never admissible at the door, never settled and never counted toward the minimum.
import { describe, expect, it } from "vitest";
import { runGuard } from "@/lib/server/jobs/guard";
import { runReconcile } from "@/lib/server/jobs/reconcile";
import { runSeats } from "@/lib/server/jobs/seats";
import { runSettlement } from "@/lib/server/jobs/settle";
import type { EventRow } from "@/lib/server/db/rows";
import { approveRequest, declineRequest } from "@/lib/server/services/approvals";
import { cancelEvent, createEvent, getEvent, moveEvent, updateEvent } from "@/lib/server/services/events";
import { publicEventDto } from "@/lib/server/services/events-public";
import { getHold, latestHold, recordCheckin, requestSettle, releaseFreeUntil } from "@/lib/server/services/holds";
import { quorumCount } from "@/lib/server/services/quorum";
import { listReceipts, verifyLog } from "@/lib/server/services/receipts";
import { lockRsvp, releaseRsvp } from "@/lib/server/services/rsvps";
import { buildTicket } from "@/lib/server/services/tickets";
import { seatsTaken } from "@/lib/server/services/waitlist";
import { statusView } from "@/lib/client/ticket-status";
import { HttpError } from "@/lib/server/http";
import { apiRequest, httpError, lockAndHold, rsvpAs, type TestGuest } from "../api/guest/helpers";
import { hostEnv, rpcCount, rsvpState, seedEvent, type HostEnv } from "../api/host/helpers";
import { CKB, HOUR } from "../helpers/ctx";

const MIN = 60_000;

function approvalEvent(env: HostEnv, over: Partial<EventRow> = {}): EventRow {
  const start = env.clock.now() + 19 * HOUR;
  return seedEvent(env, env.host, {
    kind: "online",
    capacity: 1,
    starts_at: start,
    ends_at: start + HOUR,
    release_cutoff_at: start - 4 * HOUR,
    approval_required: 1,
    approval_decide_at: start - 2 * HOUR,
    ...over,
  });
}

function holdOf(env: HostEnv, rsvpId: string) {
  return latestHold(env.ctx, rsvpId)!;
}

function log(env: HostEnv, eventId: string): string[] {
  return listReceipts(env.ctx, eventId).map((r) => {
    const b = JSON.parse(r.body) as { method: string; outcome: string };
    return `${b.method}:${b.outcome}`;
  });
}

function emailKinds(env: HostEnv, to: string): string[] {
  return (env.ctx.db.prepare("SELECT kind FROM emails WHERE to_email = ? ORDER BY created_at, rowid").all(to) as { kind: string }[]).map((r) => r.kind);
}

async function requestWithBond(env: HostEnv, e: EventRow): Promise<TestGuest & { payer: string; hash: string }> {
  const g = await rsvpAs(env.ctx, e);
  const { payer, plan } = await lockAndHold(env, e, g);
  return { ...g, payer, hash: plan.paymentHash };
}

describe("approval: a request locks the bond but takes no seat", () => {
  it("requests may exceed capacity, show no QR or call link, and the door refuses them", async () => {
    const env = hostEnv();
    const e = approvalEvent(env);
    const a = await requestWithBond(env, e);
    const b = await requestWithBond(env, e);
    const c = await rsvpAs(env.ctx, e);
    expect([a.state, b.state, c.state]).toEqual(["requested", "requested", "requested"]);
    expect(seatsTaken(env.ctx, e.id)).toBe(0);
    expect((await publicEventDto(env.ctx, e.slug)).approval).toEqual({ decideAt: e.approval_decide_at });

    const ta = buildTicket(env.ctx, a.rsvpId);
    expect(rsvpState(env, a.rsvpId)).toBe("requested");
    expect(holdOf(env, a.rsvpId).state).toBe("held");
    expect(ta.status).toBe("requested");
    expect(ta.approval).toEqual({ state: "pending", decideAt: e.approval_decide_at, at: null, declinedBy: null });
    expect(ta.ticketQr).toBeNull();
    expect(ta.callLink).toBeNull();
    expect(statusView(ta).headline).toBe("The host is reviewing your request");
    // Not locked yet: the ticket asks for the bond with the request.
    const tc = buildTicket(env.ctx, c.rsvpId);
    expect(tc.status).toBe("needs_setup");
    expect(statusView(tc).headline).toBe("Hold your bond to send your request");

    const res = recordCheckin(env.ctx, { rsvpId: a.rsvpId, method: "name" }, "system");
    expect(res).toEqual({ ok: false, reason: "not_admissible" });
    expect(holdOf(env, a.rsvpId).state).toBe("held");
  });

  it("approve confirms the seat, enforces capacity at approval and needs the bond first", async () => {
    const env = hostEnv();
    const e = approvalEvent(env);
    const a = await requestWithBond(env, e);
    const b = await requestWithBond(env, e);
    const c = await rsvpAs(env.ctx, e);

    expect((await httpError(() => approveRequest(env.ctx, env.host, c.rsvpId))).code).toBe("no_bond");
    expect(approveRequest(env.ctx, env.host, a.rsvpId)).toEqual({ rsvpId: a.rsvpId, state: "held" });
    expect(seatsTaken(env.ctx, e.id)).toBe(1);
    // Capacity 1: the second approval is refused and the request stays pending with its hold.
    expect((await httpError(() => approveRequest(env.ctx, env.host, b.rsvpId))).code).toBe("full");
    expect(rsvpState(env, b.rsvpId)).toBe("requested");
    expect(holdOf(env, b.rsvpId).state).toBe("held");
    expect((await httpError(() => approveRequest(env.ctx, env.host, a.rsvpId))).code).toBe("not_pending");

    const ta = buildTicket(env.ctx, a.rsvpId);
    expect(ta.status).toBe("held");
    expect(ta.approval?.state).toBe("approved");
    expect(ta.callLink).toBe(e.call_link);
    expect(emailKinds(env, a.email)).toContain("request_approved");

    // Another host cannot touch these requests.
    const other = { ...env.host, id: "someone-else" };
    expect((await httpError(() => approveRequest(env.ctx, other, b.rsvpId))).status).toBe(404);
  });

  it("decline releases the hold: nothing moves, no fee, the guest is told and the log records it", async () => {
    const env = hostEnv();
    const e = approvalEvent(env);
    const a = await requestWithBond(env, e);
    const before = env.sim.payerBalance(a.payer) + BigInt(holdOf(env, a.rsvpId).amount_shannons);
    const cancels = rpcCount(env, "cancel_invoice");

    expect(await declineRequest(env.ctx, env.host, a.rsvpId)).toEqual({ rsvpId: a.rsvpId, state: "declined" });
    expect(rpcCount(env, "cancel_invoice")).toBe(cancels + 1);
    expect(holdOf(env, a.rsvpId)).toMatchObject({ state: "cancelled", cancel_reason: "declined" });
    expect(env.sim.payerBalance(a.payer)).toBe(before);
    expect(env.sim.payerPayment(a.payer, a.hash)?.status).toBe("Failed");
    expect(log(env, e.id)).toEqual(["declined:released"]);
    expect(verifyLog(env.ctx.log.publicKeyB64u, listReceipts(env.ctx, e.id)).ok).toBe(true);
    expect(emailKinds(env, a.email)).toContain("request_declined");
    const t = buildTicket(env.ctx, a.rsvpId);
    expect(t.status).toBe("declined");
    expect(t.approval).toMatchObject({ state: "declined", declinedBy: "host" });
    expect(statusView(t).body).toBe("Your hold was released. Nothing moved, and there is no fee.");
    expect((await httpError(() => declineRequest(env.ctx, env.host, a.rsvpId))).code).toBe("not_pending");
    expect((await httpError(() => approveRequest(env.ctx, env.host, a.rsvpId))).code).toBe("not_pending");
  });

  it("requests not answered by the decision time are declined and released for free", async () => {
    const env = hostEnv();
    const e = approvalEvent(env, { capacity: 3 });
    const a = await requestWithBond(env, e);
    const b = await requestWithBond(env, e);
    const c = await rsvpAs(env.ctx, e);
    approveRequest(env.ctx, env.host, b.rsvpId);

    env.clock.t = e.approval_decide_at! - 1;
    await runSeats(env.ctx);
    expect(rsvpState(env, a.rsvpId)).toBe("requested");

    env.clock.t = e.approval_decide_at!;
    const report = await runSeats(env.ctx);
    expect(report.notes).toContain("2 requests not answered in time, declined");
    expect(rsvpState(env, a.rsvpId)).toBe("declined");
    expect(rsvpState(env, c.rsvpId)).toBe("declined");
    expect(rsvpState(env, b.rsvpId)).toBe("held");
    expect(holdOf(env, a.rsvpId)).toMatchObject({ state: "cancelled", cancel_reason: "request_expired" });
    expect(env.sim.payerPayment(a.payer, a.hash)?.status).toBe("Failed");
    // Only the request that had a bond has a log entry.
    expect(log(env, e.id)).toEqual(["request_expired:released"]);
    expect(buildTicket(env.ctx, a.rsvpId).approval?.declinedBy).toBe("expired");
    expect(statusView(buildTicket(env.ctx, c.rsvpId)).body).toBe("Nothing was held, and nothing moved.");
    expect(emailKinds(env, c.email)).toContain("request_expired");

    // After the decision time no new request is taken and no bond can be locked for one.
    expect((await httpError(() => rsvpAs(env.ctx, e))).code).toBe("requests_closed");
  });

  it("a request cannot lock its bond after the decision time", async () => {
    const env = hostEnv();
    const e = approvalEvent(env);
    const g = await rsvpAs(env.ctx, e);
    env.clock.t = e.approval_decide_at!;
    const err = await httpError(() => lockRsvp(env.ctx, apiRequest(`/api/rsvps/${g.rsvpId}/lock`, { method: "POST", secret: g.rsvpSecret }), g.rsvpId));
    expect(err.code).toBe("requests_closed");
  });

  it("a pending request can be withdrawn for free, even after the release cutoff", async () => {
    const env = hostEnv();
    const e = approvalEvent(env);
    const a = await requestWithBond(env, e);
    env.clock.t = e.release_cutoff_at + MIN;
    const t = await releaseRsvp(env.ctx, apiRequest(`/api/rsvps/${a.rsvpId}/release`, { method: "POST", secret: a.rsvpSecret }), a.rsvpId);
    expect(t.status).toBe("released");
    expect(t.lateRelease).toBe(false);
    expect(holdOf(env, a.rsvpId)).toMatchObject({ state: "cancelled", cancel_reason: "free_release" });
    expect(log(env, e.id)).toEqual(["free_release:released"]);
  });

  it("a guest approved after the cutoff still has an hour to release for free", async () => {
    const env = hostEnv();
    const e = approvalEvent(env);
    const a = await requestWithBond(env, e);
    const approvedAt = e.release_cutoff_at + 10 * MIN;
    env.clock.t = approvedAt;
    approveRequest(env.ctx, env.host, a.rsvpId);
    const row = env.ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(a.rsvpId) as Parameters<typeof releaseFreeUntil>[1];
    expect(releaseFreeUntil(getEvent(env.ctx, e.id), row)).toBe(approvedAt + HOUR);
    env.clock.t = approvedAt + HOUR - 1;
    const t = await releaseRsvp(env.ctx, apiRequest(`/api/rsvps/${a.rsvpId}/release`, { method: "POST", secret: a.rsvpSecret }), a.rsvpId);
    expect(t.lateRelease).toBe(false);
    expect(holdOf(env, a.rsvpId).state).toBe("cancelled");
  });

  it("only approved seats count toward the minimum, from the moment of approval", async () => {
    const env = hostEnv();
    const e = approvalEvent(env, { capacity: 3, quorum_min: 1, quorum_decide_at: env.clock.now() + 19 * HOUR - 3 * HOUR });
    const a = await requestWithBond(env, e);
    expect(quorumCount(env.ctx, e.id, env.clock.now())).toBe(0);
    expect(getEvent(env.ctx, e.id).quorum_met_at).toBeNull();
    env.clock.advance(MIN);
    const approvedAt = env.clock.now();
    approveRequest(env.ctx, env.host, a.rsvpId);
    expect(quorumCount(env.ctx, e.id, approvedAt - 1)).toBe(0);
    expect(quorumCount(env.ctx, e.id, approvedAt)).toBe(1);
    expect(getEvent(env.ctx, e.id).quorum_met_at).toBe(approvedAt);
  });

  it("an event cancel releases pending requests' holds; the guard returns a request it reaches", async () => {
    const env = hostEnv();
    const e = approvalEvent(env, { capacity: 3 });
    const a = await requestWithBond(env, e);
    await cancelEvent(env.ctx, env.host, getEvent(env.ctx, e.id));
    expect(rsvpState(env, a.rsvpId)).toBe("cancelled");
    expect(holdOf(env, a.rsvpId)).toMatchObject({ state: "cancelled", cancel_reason: "event_cancelled" });
    expect(env.sim.payerPayment(a.payer, a.hash)?.status).toBe("Failed");

    // The guard never leaves a request's hold to fail back on its own.
    const e2 = approvalEvent(env, { capacity: 3, approval_decide_at: env.clock.now() + 19 * HOUR });
    const b = await requestWithBond(env, e2);
    env.clock.t = getHold(env.ctx, holdOf(env, b.rsvpId).id)!.guard_at!;
    await runGuard(env.ctx);
    expect(holdOf(env, b.rsvpId).state).toBe("cancelled");
    expect(rsvpState(env, b.rsvpId)).toBe("returned");
  });

  it("a pending request is never settled, even when the event took place", async () => {
    const env = hostEnv();
    const e = approvalEvent(env, { capacity: 3, approval_decide_at: env.clock.now() + 19 * HOUR });
    const a = await requestWithBond(env, e);
    const res = await requestSettle(env.ctx, holdOf(env, a.rsvpId).id, "worker");
    expect(res).toMatchObject({ ok: false, reason: "rsvp_not_settleable" });
    env.ctx.db.prepare("UPDATE events SET host_confirmed_at = ? WHERE id = ?").run(e.starts_at, e.id);
    env.clock.t = e.ends_at + e.grace_minutes * MIN + MIN;
    await runSettlement(env.ctx);
    expect(holdOf(env, a.rsvpId).state).toBe("held");
    expect(rpcCount(env, "settle_invoice")).toBe(0);
  });

  it("a decline interrupted before its cancel reached the node is finished on restart", async () => {
    const env = hostEnv();
    const e = approvalEvent(env);
    const a = await requestWithBond(env, e);
    env.sim.faults.set("host", { unreachable: true });
    await declineRequest(env.ctx, env.host, a.rsvpId);
    expect(holdOf(env, a.rsvpId).state).toBe("cancel_requested");
    expect(rsvpState(env, a.rsvpId)).toBe("declined");
    env.sim.faults.delete("host");
    await runReconcile(env.ctx);
    expect(holdOf(env, a.rsvpId).state).toBe("cancelled");
    expect(rsvpState(env, a.rsvpId)).toBe("declined");
    expect(log(env, e.id)).toEqual(["declined:released"]);
  });
});

describe("approval: host settings", () => {
  const input = (env: HostEnv, over: Record<string, unknown> = {}) => {
    const start = env.clock.now() + 19 * HOUR;
    return {
      title: "Approval night",
      startsAt: start,
      endsAt: start + HOUR,
      timezone: "UTC",
      kind: "in_person" as const,
      place: "iHub",
      capacity: 10,
      bondCkb: 10,
      releaseCutoffAt: start - 4 * HOUR,
      graceMinutes: 30,
      ...over,
    };
  };

  it("defaults the decision time to 2 hours before the start and validates it", async () => {
    const env = hostEnv();
    const ev = createEvent(env.ctx, env.host, input(env, { approvalRequired: true }));
    expect(ev.approval_required).toBe(1);
    expect(ev.approval_decide_at).toBe(ev.starts_at - 2 * HOUR);
    const start = env.clock.now() + 19 * HOUR;
    expect(() => createEvent(env.ctx, env.host, input(env, { approvalRequired: true, approvalDecideAt: start + MIN }))).toThrow(/no later than the start/);
    expect(() => createEvent(env.ctx, env.host, input(env, { approvalRequired: true, approvalDecideAt: env.clock.now() - MIN }))).toThrow(/already passed/);
    expect(() => createEvent(env.ctx, env.host, input(env, { approvalRequired: true, holdProfile: "expiry_demo" }))).toThrow(/standard hold profile/);
    const off = createEvent(env.ctx, env.host, input(env));
    expect(off.approval_decide_at).toBeNull();
  });

  it("approval cannot be switched once guests have RSVPed; the decision time moves with the event", async () => {
    const env = hostEnv();
    const e = approvalEvent(env, { capacity: 3 });
    await rsvpAs(env.ctx, e);
    const err = await updateEvent(env.ctx, env.host, getEvent(env.ctx, e.id), { approvalRequired: false }).then(
      () => null,
      (x: unknown) => x as HttpError,
    );
    expect(err?.code).toBe("terms_frozen");
    const later = await updateEvent(env.ctx, env.host, getEvent(env.ctx, e.id), { approvalDecideAt: e.approval_decide_at! + 30 * MIN });
    expect(later.approval_decide_at).toBe(e.approval_decide_at! + 30 * MIN);

    const moved = await moveEvent(env.ctx, env.host, getEvent(env.ctx, e.id), { startsAt: e.starts_at + 48 * HOUR, endsAt: e.ends_at + 48 * HOUR });
    expect(moved.event.approval_decide_at).toBe(later.approval_decide_at! + 48 * HOUR);
  });
});

describe("approval: amounts and balances", () => {
  it("the bond of an approved request is the event bond", async () => {
    const env = hostEnv();
    const e = approvalEvent(env);
    const a = await requestWithBond(env, e);
    approveRequest(env.ctx, env.host, a.rsvpId);
    expect(holdOf(env, a.rsvpId).amount_shannons).toBe(String(100n * CKB));
  });
});
