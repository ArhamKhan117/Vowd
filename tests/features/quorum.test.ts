// Minimum seats (quorum): confirmed once N seats are held; cancelled by the worker at the decision
// time when fewer were held, through the same path as a host cancel. Server time decides.
import { describe, expect, it } from "vitest";
import { runGuard } from "@/lib/server/jobs/guard";
import { decideQuorum, runQuorum } from "@/lib/server/jobs/quorum";
import { runReconcile } from "@/lib/server/jobs/reconcile";
import { cancelEvent, createEvent, getEvent, moveEvent, updateEvent } from "@/lib/server/services/events";
import { publicEventDto } from "@/lib/server/services/events-public";
import { markPaymentSent, observeHold, recordCheckin, recordRelease, startLock } from "@/lib/server/services/holds";
import { quorumCount } from "@/lib/server/services/quorum";
import { listReceipts, verifyLog } from "@/lib/server/services/receipts";
import { buildTicket, ticketFingerprint } from "@/lib/server/services/tickets";
import { statusView } from "@/lib/client/ticket-status";
import type { EventRow } from "@/lib/server/db/rows";
import { heldGuest, holdState, hostEnv, rpcCount, rsvpState, seedEvent, seedRsvp, type HostEnv } from "../api/host/helpers";
import { HOUR } from "../helpers/ctx";

const MIN = 60_000;

function quorumEvent(env: HostEnv, min: number, over: Partial<EventRow> = {}): EventRow {
  const start = env.clock.now() + 19 * HOUR;
  return seedEvent(env, env.host, {
    kind: "in_person",
    place: "iHub",
    capacity: 4,
    starts_at: start,
    ends_at: start + 2 * HOUR,
    release_cutoff_at: start - 2 * HOUR,
    quorum_min: min,
    quorum_decide_at: start - 2 * HOUR,
    ...over,
  });
}

function ev(env: HostEnv, id: string): EventRow {
  return getEvent(env.ctx, id);
}

function emails(env: HostEnv, kind: string): string[] {
  return (env.ctx.db.prepare("SELECT to_email FROM emails WHERE kind = ? ORDER BY to_email").all(kind) as { to_email: string }[]).map((r) => r.to_email);
}

/** Locks a reserved RSVP and sends the payment, without letting Vowd observe it yet. */
async function sendLock(env: HostEnv, rsvpId: string): Promise<{ holdId: string; payer: string; hash: string }> {
  const res = await startLock(env.ctx, rsvpId, "system");
  if (!res.ok || !("plan" in res)) throw new Error(`lock failed: ${JSON.stringify(res)}`);
  const payer = env.sim.addPayer({ online: true });
  env.sim.pay(payer, res.plan.invoice, res.plan.tlcExpiryLimitMs);
  markPaymentSent(env.ctx, rsvpId, res.plan.paymentHash, "system");
  return { holdId: res.plan.holdId, payer, hash: res.plan.paymentHash };
}

describe("quorum: confirmed once the minimum is held", () => {
  it("confirms the moment the minimum is held and stays confirmed; the decision then changes nothing", async () => {
    const env = hostEnv();
    const e = quorumEvent(env, 2);
    const a = await heldGuest(env, e);
    expect(ev(env, e.id).quorum_met_at).toBeNull();
    expect(buildTicket(env.ctx, a.rsvp.id).quorum).toEqual({ min: 2, decideAt: e.quorum_decide_at, held: 1, metAt: null, failedAt: null });
    env.clock.advance(MIN);
    await heldGuest(env, e);
    const confirmedAt = env.clock.now();
    expect(ev(env, e.id).quorum_met_at).toBe(confirmedAt);
    // Sticky: a release afterwards does not undo it.
    expect(recordRelease(env.ctx, a.rsvp.id, "system")).toMatchObject({ ok: true, late: false });
    env.clock.t = e.quorum_decide_at! + MIN;
    const report = await runQuorum(env.ctx);
    expect(report.examined).toBe(0);
    expect(ev(env, e.id)).toMatchObject({ status: "published", quorum_met_at: confirmedAt, quorum_failed_at: null });
    expect((await publicEventDto(env.ctx, e.slug)).quorum).toMatchObject({ min: 2, metAt: confirmedAt, failedAt: null });
  });

  it("new holds are refused after the decision time without the minimum, and allowed once it is met", async () => {
    const env = hostEnv();
    const e = quorumEvent(env, 1);
    const r = seedRsvp(env, e);
    env.clock.t = e.quorum_decide_at!;
    expect(await startLock(env.ctx, r.id, "system")).toEqual({ ok: false, reason: "event_not_open" });

    const env2 = hostEnv();
    const e2 = quorumEvent(env2, 1);
    await heldGuest(env2, e2);
    const r2 = seedRsvp(env2, e2);
    env2.clock.t = e2.quorum_decide_at! + MIN;
    expect((await startLock(env2.ctx, r2.id, "system")).ok).toBe(true);
  });
});

describe("quorum: cancelled at the decision time when too few seats are held", () => {
  it("releases every hold (nothing moves), ends RSVPs and the waitlist, logs it and tells everyone", async () => {
    const env = hostEnv();
    const e = quorumEvent(env, 3, { capacity: 3 });
    const a = await heldGuest(env, e);
    const b = await heldGuest(env, e);
    const reserved = seedRsvp(env, e, { state: "reserved" });
    const waiting = seedRsvp(env, e, { state: "waitlisted", waitlist_position: 1, seat_lease_expires_at: null });
    const balanceA = env.sim.payerBalance(a.payer);

    env.clock.t = e.quorum_decide_at! - 1;
    expect((await runQuorum(env.ctx)).examined).toBe(0);
    env.clock.t = e.quorum_decide_at!;
    const report = await runQuorum(env.ctx);
    expect(report).toMatchObject({ examined: 1, changed: 1, errors: 0 });

    const after = ev(env, e.id);
    expect(after).toMatchObject({ status: "cancelled", quorum_failed_at: e.quorum_decide_at, quorum_met_at: null });
    for (const g of [a, b]) {
      expect(holdState(env, g.holdId)).toBe("cancelled");
      expect(rsvpState(env, g.rsvp.id)).toBe("cancelled");
      expect(env.sim.payerPayment(g.payer, g.paymentHash)?.status).toBe("Failed");
    }
    expect(env.sim.payerBalance(a.payer)).toBe(balanceA + 100n * 100_000_000n);
    expect(rsvpState(env, reserved.id)).toBe("cancelled");
    expect(rsvpState(env, waiting.id)).toBe("cancelled");
    expect(rpcCount(env, "settle_invoice")).toBe(0);

    const log = listReceipts(env.ctx, e.id);
    expect(verifyLog(env.ctx.log.publicKeyB64u, log).ok).toBe(true);
    expect(log.map((r) => JSON.parse(r.body) as { method: string; outcome: string }).map((x) => [x.method, x.outcome])).toEqual([
      ["quorum_not_met", "returned"],
      ["quorum_not_met", "returned"],
    ]);
    expect(emails(env, "quorum_not_met")).toHaveLength(4);
    expect(emails(env, "quorum_not_met_host")).toEqual([env.host.email]);
    expect(emails(env, "event_cancelled")).toHaveLength(0);

    const t = buildTicket(env.ctx, a.rsvp.id);
    expect(t).toMatchObject({ status: "event_cancelled", quorum: { min: 3, failedAt: e.quorum_decide_at } });
    expect(statusView(t)).toMatchObject({ headline: "This event did not reach 3 seats", body: "Your hold was released. Nothing moved." });
    expect(statusView(buildTicket(env.ctx, reserved.id)).body).toBe("So it was cancelled. Nothing was held, and nothing moved.");

    // A second run changes nothing and sends nothing more.
    expect((await runQuorum(env.ctx)).changed).toBe(0);
    expect(emails(env, "quorum_not_met")).toHaveLength(4);
  });

  it("a seat paid before the decision counts even when Vowd only notices it afterwards (worker restart)", async () => {
    const env = hostEnv();
    const e = quorumEvent(env, 2);
    await heldGuest(env, e);
    const late = seedRsvp(env, e);
    // Paid 10 minutes before the decision; the worker is down until a minute after it.
    env.clock.t = e.quorum_decide_at! - 10 * MIN;
    const sent = await sendLock(env, late.id);
    env.clock.t = e.quorum_decide_at! + MIN;
    await runReconcile(env.ctx);
    await observeHold(env.ctx, sent.holdId);
    expect(holdState(env, sent.holdId)).toBe("held");
    expect(quorumCount(env.ctx, e.id, e.quorum_decide_at!)).toBe(2);
    await runQuorum(env.ctx);
    expect(ev(env, e.id).status).toBe("published");
    expect(holdState(env, sent.holdId)).toBe("held");
  });

  it("server time decides: a payment sent after the decision time does not count", async () => {
    const env = hostEnv();
    const e = quorumEvent(env, 2);
    await heldGuest(env, e);
    const late = seedRsvp(env, e);
    // The lock started in time, but the guest only paid after the decision time.
    env.clock.t = e.quorum_decide_at! - MIN;
    const res = await startLock(env.ctx, late.id, "system");
    if (!res.ok || !("plan" in res)) throw new Error(`lock failed: ${JSON.stringify(res)}`);
    env.clock.t = e.quorum_decide_at! + 1;
    env.sim.pay(env.sim.addPayer({ online: true }), res.plan.invoice, res.plan.tlcExpiryLimitMs);
    markPaymentSent(env.ctx, late.id, res.plan.paymentHash, "system");
    await observeHold(env.ctx, res.plan.holdId);
    expect(quorumCount(env.ctx, e.id, e.quorum_decide_at!)).toBe(1);
    await runQuorum(env.ctx);
    expect(ev(env, e.id).status).toBe("cancelled");
  });

  it("server time decides: a seat held at the decision time counts even if released before the job runs", async () => {
    const env = hostEnv();
    const e = quorumEvent(env, 2);
    const a = await heldGuest(env, e);
    await heldGuest(env, e);
    // Pretend the confirmation was never written (say the process stopped right after Received).
    env.ctx.db.prepare("UPDATE events SET quorum_met_at = NULL WHERE id = ?").run(e.id);
    env.clock.t = e.quorum_decide_at! + 30_000;
    recordRelease(env.ctx, a.rsvp.id, "system");
    expect(await decideQuorum(env.ctx, e.id)).toBe("met");
    expect(ev(env, e.id)).toMatchObject({ status: "published", quorum_failed_at: null });
    expect(ev(env, e.id).quorum_met_at).not.toBeNull();
  });

  it("check-ins before the decision count as held seats", async () => {
    const env = hostEnv();
    const e = quorumEvent(env, 2);
    const decideAt = e.starts_at - 10 * MIN;
    env.ctx.db.prepare("UPDATE events SET quorum_decide_at = ?, release_cutoff_at = ? WHERE id = ?").run(decideAt, decideAt, e.id);
    const a = await heldGuest(env, e);
    env.ctx.db.prepare("UPDATE events SET quorum_met_at = NULL WHERE id = ?").run(e.id);
    env.clock.t = e.starts_at - 20 * MIN;
    recordCheckin(env.ctx, { rsvpId: a.rsvp.id, method: "name" }, "system");
    await heldGuest(env, e);
    expect(quorumCount(env.ctx, e.id, decideAt)).toBe(2);
  });

  it("is idempotent and safe to race: two decisions and a host cancel at once close the event once", async () => {
    const env = hostEnv();
    const e = quorumEvent(env, 3);
    await heldGuest(env, e);
    await heldGuest(env, e);
    env.clock.t = e.quorum_decide_at! + MIN;
    const results = await Promise.all([decideQuorum(env.ctx, e.id), decideQuorum(env.ctx, e.id), cancelEvent(env.ctx, env.host, ev(env, e.id))]);
    const closedByQuorum = results.filter((r) => r === "cancelled").length;
    const after = ev(env, e.id);
    expect(after.status).toBe("cancelled");
    expect(closedByQuorum).toBeLessThanOrEqual(1);
    // Exactly one set of emails went out, of one kind.
    expect(emails(env, "quorum_not_met").length + emails(env, "event_cancelled").length).toBe(2);
    expect(rpcCount(env, "cancel_invoice")).toBe(2);
    expect(listReceipts(env.ctx, e.id)).toHaveLength(2);
  });

  it("a crash after the decision but before the cancels: the next run finishes them with the right reason", async () => {
    for (const finisher of ["quorum", "guard", "reconcile"] as const) {
      const env = hostEnv();
      const e = quorumEvent(env, 3);
      const a = await heldGuest(env, e);
      env.clock.t = e.quorum_decide_at! + MIN;
      // What the decision transaction commits; the process stops before any cancel_invoice.
      env.ctx.db.prepare("UPDATE events SET status = 'cancelled', quorum_failed_at = ? WHERE id = ?").run(env.clock.now(), e.id);
      if (finisher === "reconcile") {
        // Stopped mid-cancel: the hold was moved to cancel_requested but the RPC never went out.
        env.ctx.db.prepare("UPDATE holds SET state = 'cancel_requested', cancel_reason = 'quorum_not_met' WHERE id = ?").run(a.holdId);
        await runReconcile(env.ctx);
        await runQuorum(env.ctx);
      } else if (finisher === "quorum") await runQuorum(env.ctx);
      else await runGuard(env.ctx);
      expect(holdState(env, a.holdId)).toBe("cancelled");
      expect(rsvpState(env, a.rsvp.id)).toBe("cancelled");
      const log = listReceipts(env.ctx, e.id).map((r) => (JSON.parse(r.body) as { method: string }).method);
      expect(log).toEqual(["quorum_not_met"]);
      expect(statusView(buildTicket(env.ctx, a.rsvp.id)).headline).toBe("This event did not reach 3 seats");
    }
  });

  it("other guests' tickets update live as seats are held", async () => {
    const env = hostEnv();
    const e = quorumEvent(env, 3);
    const a = await heldGuest(env, e);
    const before = ticketFingerprint(env.ctx, a.rsvp.id);
    await heldGuest(env, e);
    expect(ticketFingerprint(env.ctx, a.rsvp.id)).not.toBe(before);
    expect(buildTicket(env.ctx, a.rsvp.id).quorum?.held).toBe(2);
  });
});

describe("quorum: host rules", () => {
  function base(env: HostEnv) {
    const start = env.clock.now() + 30 * HOUR;
    return {
      title: "Quorum",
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
  }

  it("validates the minimum and the decision time, and defaults it to the free release time", () => {
    const env = hostEnv();
    const b = base(env);
    expect(createEvent(env.ctx, env.host, { ...b, quorumMin: 4 })).toMatchObject({ quorum_min: 4, quorum_decide_at: b.releaseCutoffAt });
    expect(createEvent(env.ctx, env.host, { ...b, quorumMin: 4, quorumDecideAt: b.startsAt - HOUR }).quorum_decide_at).toBe(b.startsAt - HOUR);
    expect(() => createEvent(env.ctx, env.host, { ...b, quorumMin: 11 })).toThrow(/more than the seats/);
    expect(() => createEvent(env.ctx, env.host, { ...b, quorumMin: 4, quorumDecideAt: b.startsAt })).toThrow(/before the event starts/);
    expect(() => createEvent(env.ctx, env.host, { ...b, quorumMin: 4, quorumDecideAt: env.clock.now() - 1 })).toThrow(/already passed/);
    const far = { ...b, startsAt: b.startsAt + 200 * HOUR, endsAt: b.endsAt + 200 * HOUR, releaseCutoffAt: b.releaseCutoffAt + 200 * HOUR };
    expect(() => createEvent(env.ctx, env.host, { ...far, quorumMin: 4, quorumDecideAt: far.startsAt - 73 * HOUR })).toThrow(/72 hours/);
    expect(() => createEvent(env.ctx, env.host, { ...b, startsAt: b.startsAt + 100 * HOUR, endsAt: b.endsAt + 100 * HOUR, quorumMin: 4, quorumDecideAt: env.clock.now() - MIN })).toThrow(
      /already passed/,
    );
    expect(() => createEvent(env.ctx, env.host, { ...b, quorumMin: 4, releaseCutoffAt: b.startsAt })).toThrow(/before the event starts/);
    expect(() => createEvent(env.ctx, env.host, { ...b, quorumMin: 4, holdProfile: "expiry_demo" })).toThrow(/standard hold profile/);
    expect(createEvent(env.ctx, env.host, b).quorum_min).toBeNull();
  });

  it("freezes once guests hold seats or once decided; moves with the event", async () => {
    const env = hostEnv();
    const e = quorumEvent(env, 2);
    expect((await updateEvent(env.ctx, env.host, ev(env, e.id), { quorumMin: 3 })).quorum_min).toBe(3);
    await heldGuest(env, e);
    await expect(updateEvent(env.ctx, env.host, ev(env, e.id), { quorumMin: 1 })).rejects.toThrow(/minimum seats and the doors time/);
    expect((await updateEvent(env.ctx, env.host, ev(env, e.id), { title: "Renamed" })).title).toBe("Renamed");

    const env2 = hostEnv();
    const e2 = quorumEvent(env2, 1);
    await heldGuest(env2, e2);
    expect(ev(env2, e2.id).quorum_met_at).not.toBeNull();
    env2.ctx.db.prepare("DELETE FROM holds").run();
    env2.ctx.db.prepare("UPDATE rsvps SET state = 'cancelled'").run();
    await expect(updateEvent(env2.ctx, env2.host, ev(env2, e2.id), { quorumMin: 2 })).rejects.toThrow(/already decided/);

    const env3 = hostEnv();
    const e3 = quorumEvent(env3, 2, { status: "draft", doors_close_at: null });
    const moved = await moveEvent(env3.ctx, env3.host, e3, { startsAt: e3.starts_at + 24 * HOUR, endsAt: e3.ends_at + 24 * HOUR });
    expect(moved.event.quorum_decide_at).toBe(e3.quorum_decide_at! + 24 * HOUR);
  });
});
