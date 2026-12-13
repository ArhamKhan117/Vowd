import { describe, expect, it } from "vitest";
import type { EventRow } from "@/lib/server/db/rows";
import { runGuard } from "@/lib/server/jobs/guard";
import { runPoller } from "@/lib/server/jobs/poller";
import { NO_CHECKINS_ALARM, runSettlement } from "@/lib/server/jobs/settle";
import { flushCheckinCancels, recordCheckin, recordRelease } from "@/lib/server/services/holds";
import { listReceipts, verifyLog } from "@/lib/server/services/receipts";
import { makeTestEnv, seedEvent, seedHost, seedRsvp, type TestEnv } from "../helpers/ctx";
import { advanceTo, alarms, emails, hold, lockAndPay, rsvp } from "./helpers";

function endPlusGrace(ev: EventRow): number {
  return ev.ends_at + ev.grace_minutes * 60_000;
}

function event(env: TestEnv, id: string): EventRow {
  return env.ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(id) as EventRow;
}

async function checkIn(env: TestEnv, rsvpId: string): Promise<void> {
  const res = recordCheckin(env.ctx, { rsvpId, method: "door_scan" }, "door:test");
  if (!res.ok || res.duplicate) throw new Error("check-in failed");
  await flushCheckinCancels(env.ctx, res.holdIds, "door:test");
}

describe("no-show settlement", () => {
  it("settles no-shows when the event has a check-in, never the checked-in hold, and completes the event", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const came = seedRsvp(env, ev);
    const noShow = seedRsvp(env, ev);
    const a = await lockAndPay(env, came.id);
    const b = await lockAndPay(env, noShow.id, { online: false });
    await checkIn(env, came.id);

    advanceTo(env, endPlusGrace(ev) - 1);
    await runSettlement(env.ctx);
    expect(hold(env, b.plan.holdId).state).toBe("held");

    advanceTo(env, endPlusGrace(ev));
    const rep = await runSettlement(env.ctx);
    expect(hold(env, b.plan.holdId).state).toBe("settled");
    expect(rsvp(env, noShow.id).state).toBe("kept");
    expect(hold(env, a.plan.holdId).state).toBe("cancelled");
    expect(rsvp(env, came.id).state).toBe("checked_in");
    expect(env.sim.receiverBalance("host")).toBe(200n * 100_000_000n);
    const done = event(env, ev.id);
    expect(done.status).toBe("completed");
    expect(done.settled_at).toBe(env.clock.now());
    expect(rep.changed).toBe(2); // one settle, one completion
    const log = listReceipts(env.ctx, ev.id);
    expect(log.map((l) => l.outcome)).toEqual(["released", "kept"]);
    expect(verifyLog(env.ctx.log.publicKeyB64u, log).ok).toBe(true);

    // Idempotent: a completed event is not looked at again.
    const again = await runSettlement(env.ctx);
    expect(again.examined).toBe(0);
  });

  it("never settles a checked-in hold whose cancel is still unconfirmed, and waits for it before completing", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const came = seedRsvp(env, ev);
    const noShow = seedRsvp(env, ev);
    const a = await lockAndPay(env, came.id);
    const b = await lockAndPay(env, noShow.id);
    env.sim.faults.set("host", { unreachable: true });
    await checkIn(env, came.id);
    expect(hold(env, a.plan.holdId).state).toBe("cancel_requested");

    advanceTo(env, endPlusGrace(ev));
    env.sim.faults.delete("host");
    await runSettlement(env.ctx);
    expect(hold(env, a.plan.holdId).state).toBe("cancel_requested");
    expect(hold(env, b.plan.holdId).state).toBe("settled");
    expect(event(env, ev.id).status).toBe("published");

    await runPoller(env.ctx);
    expect(hold(env, a.plan.holdId).state).toBe("cancelled");
    await runSettlement(env.ctx);
    expect(event(env, ev.id).status).toBe("completed");
  });

  it("settles on host confirmation even with zero check-ins, including a late release", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const noShow = seedRsvp(env, ev);
    const late = seedRsvp(env, ev);
    const a = await lockAndPay(env, noShow.id);
    const b = await lockAndPay(env, late.id);
    advanceTo(env, ev.release_cutoff_at + 1);
    const rel = recordRelease(env.ctx, late.id, "system");
    expect(rel.ok && rel.late).toBe(true);
    env.ctx.db.prepare("UPDATE events SET host_confirmed_at = ? WHERE id = ?").run(env.clock.now(), ev.id);

    advanceTo(env, endPlusGrace(ev));
    await runSettlement(env.ctx);
    expect(hold(env, a.plan.holdId).state).toBe("settled");
    expect(hold(env, b.plan.holdId).state).toBe("settled");
    expect(rsvp(env, late.id).state).toBe("kept");
    expect(event(env, ev.id).status).toBe("completed");
  });

  it("with zero check-ins and no confirmation: settles nothing, alerts the host once, and the guard later returns every hold", async () => {
    const env = makeTestEnv();
    const host = seedHost(env);
    const ev = seedEvent(env, host);
    const g1 = seedRsvp(env, ev);
    const g2 = seedRsvp(env, ev);
    const a = await lockAndPay(env, g1.id);
    const b = await lockAndPay(env, g2.id);

    advanceTo(env, endPlusGrace(ev));
    await runSettlement(env.ctx);
    await runSettlement(env.ctx);
    expect(hold(env, a.plan.holdId).state).toBe("held");
    expect(hold(env, b.plan.holdId).state).toBe("held");
    const flagged = event(env, ev.id);
    expect(flagged.no_checkin_alerted_at).toBe(env.clock.now());
    expect(flagged.status).toBe("published");
    expect(alarms(env, "event")).toEqual([expect.objectContaining({ scope_id: ev.id, level: "warn", message: NO_CHECKINS_ALARM })]);
    const mail = emails(env, "no_checkins");
    expect(mail).toHaveLength(1);
    expect(mail[0]!.to_email).toBe(host.email);
    expect(mail[0]!.text_body).toContain("No check-ins were recorded, so nothing will be kept");

    advanceTo(env, Math.max(hold(env, a.plan.holdId).guard_at!, hold(env, b.plan.holdId).guard_at!));
    await runGuard(env.ctx);
    for (const [h, r] of [
      [a.plan.holdId, g1.id],
      [b.plan.holdId, g2.id],
    ] as const) {
      expect(hold(env, h).state).toBe("cancelled");
      expect(hold(env, h).cancel_reason).toBe("no_checkins");
      expect(rsvp(env, r).state).toBe("returned");
    }
    expect(listReceipts(env.ctx, ev.id).map((l) => [l.outcome, JSON.parse(l.body).method])).toEqual([
      ["returned", "no_checkins"],
      ["returned", "no_checkins"],
    ]);
    expect(env.sim.receiverBalance("host")).toBe(100n * 100_000_000n); // only the host node's own reserve

    await runSettlement(env.ctx);
    expect(event(env, ev.id).status).toBe("completed");
  });

  it("settles when the host confirms after the no-check-in alert, before the guard", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const g = seedRsvp(env, ev);
    const a = await lockAndPay(env, g.id);
    advanceTo(env, endPlusGrace(ev));
    await runSettlement(env.ctx);
    expect(hold(env, a.plan.holdId).state).toBe("held");

    advanceTo(env, endPlusGrace(ev) + 30 * 60_000);
    env.ctx.db.prepare("UPDATE events SET host_confirmed_at = ? WHERE id = ?").run(env.clock.now(), ev.id);
    await runSettlement(env.ctx);
    expect(hold(env, a.plan.holdId).state).toBe("settled");
    expect(rsvp(env, g.id).state).toBe("kept");
    expect(alarms(env, "event")[0]!.cleared_at).not.toBeNull();
    expect(event(env, ev.id).status).toBe("completed");
  });

  it("leaves a hold past its guard to the guard even after a late confirmation", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const g = seedRsvp(env, ev);
    const a = await lockAndPay(env, g.id);
    advanceTo(env, endPlusGrace(ev));
    await runSettlement(env.ctx);
    advanceTo(env, hold(env, a.plan.holdId).guard_at!);
    env.ctx.db.prepare("UPDATE events SET host_confirmed_at = ? WHERE id = ?").run(env.clock.now(), ev.id);
    await runSettlement(env.ctx);
    expect(hold(env, a.plan.holdId).state).toBe("held");
    await runGuard(env.ctx);
    expect(hold(env, a.plan.holdId).state).toBe("cancelled");
    expect(hold(env, a.plan.holdId).cancel_reason).toBe("guard");
  });

  it("skips judge sandbox events entirely", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { hold_profile: "judge_sandbox" });
    const came = seedRsvp(env, ev);
    const noShow = seedRsvp(env, ev);
    await lockAndPay(env, came.id);
    const b = await lockAndPay(env, noShow.id);
    await checkIn(env, came.id);
    advanceTo(env, endPlusGrace(ev));
    const rep = await runSettlement(env.ctx);
    expect(rep.examined).toBe(0);
    expect(hold(env, b.plan.holdId).state).toBe("held");
    expect(event(env, ev.id).settled_at).toBeNull();
  });

  it("completes an event with no holds without alerting anyone", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    advanceTo(env, endPlusGrace(ev));
    await runSettlement(env.ctx);
    expect(event(env, ev.id).status).toBe("completed");
    expect(emails(env)).toHaveLength(0);
    expect(alarms(env)).toHaveLength(0);
  });
});
