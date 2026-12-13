// Review round 2: what startLock read before its await on the hub must still hold when the holds
// are created (event terms, receiving node, deployment limits), a hold resolves on the node it was
// created on, and a paused deployment never starts a new lock attempt.
import { describe, expect, it } from "vitest";
import { runSettlement } from "@/lib/server/jobs/settle";
import { liveHoldsOnNode } from "@/lib/server/services/destinations";
import { getEvent, updateEvent } from "@/lib/server/services/events";
import { connectNode, getHostRow } from "@/lib/server/services/host-nodes";
import { flushCheckinCancels, getHold, latestAttempt, markPaymentSent, observeHold, recordCheckin, recordRelease, startLock, type SendPlan } from "@/lib/server/services/holds";
import { lockRsvp } from "@/lib/server/services/rsvps";
import { CKB, HOUR, makeTestEnv, seedEvent, seedHost, seedRsvp, type TestEnv } from "../helpers/ctx";
import { makeHookedEnv } from "../helpers/hooked";

const MIN = 60_000;

function rsvpState(env: TestEnv, id: string): string {
  return (env.ctx.db.prepare("SELECT state FROM rsvps WHERE id = ?").get(id) as { state: string }).state;
}

function liveHolds(env: TestEnv): number {
  return (env.ctx.db.prepare("SELECT COUNT(*) AS n FROM holds WHERE state IN ('invoice_pending','invoice_open','held')").get() as { n: number }).n;
}

function lockRequest(id: string): Request {
  return new Request(`http://localhost:41041/api/rsvps/${id}/lock`, { method: "POST", headers: { "x-vowd-rsvp-secret": "secret" } });
}

/** Locks every part of the RSVP's bond and has the guest pay each one. */
async function lockAll(env: TestEnv, rsvpId: string, payer: string): Promise<SendPlan[]> {
  const plans: SendPlan[] = [];
  for (let i = 0; i < 2; i++) {
    const res = await startLock(env.ctx, rsvpId, "system");
    if (!res.ok || !("plan" in res)) break;
    env.sim.pay(payer, res.plan.invoice, res.plan.tlcExpiryLimitMs);
    markPaymentSent(env.ctx, rsvpId, res.plan.paymentHash, "system");
    await observeHold(env.ctx, res.plan.holdId);
    plans.push(res.plan);
    if ((res.plan.partCount ?? 1) === plans.length) break;
  }
  return plans;
}

describe("review 1: a host edit committed while a lock routes is never used stale", () => {
  it("a late-share rule set meanwhile refuses that lock (retry); the next lock splits the bond and a late arrival keeps the share", async () => {
    const env = makeHookedEnv();
    const host = seedHost(env);
    const start = env.clock.now() + 19 * HOUR;
    const ev = seedEvent(env, host, { kind: "in_person", place: "iHub", capacity: 10, starts_at: start, ends_at: start + 2 * HOUR, release_cutoff_at: start - 2 * HOUR, grace_minutes: 30, doors_close_at: start + 30 * MIN });
    const r = seedRsvp(env, ev);
    const payer = env.sim.addPayer();
    env.onHub("list_channels", () => updateEvent(env.ctx, host, getEvent(env.ctx, ev.id), { lateSharePct: 50 }));
    expect(await startLock(env.ctx, r.id, "system")).toEqual({ ok: false, reason: "event_not_open", retry: true });
    expect(env.sim.calls.filter((c) => c.method === "new_invoice")).toHaveLength(0);
    expect(liveHolds(env)).toBe(0);
    expect(rsvpState(env, r.id)).toBe("reserved");

    const plans = await lockAll(env, r.id, payer);
    expect(plans.map((p) => [p.part, p.amountShannons])).toEqual([
      ["share", String(50n * CKB)],
      ["rest", String(50n * CKB)],
    ]);
    env.clock.t = start + 31 * MIN;
    const ci = recordCheckin(env.ctx, { rsvpId: r.id, method: "name" }, "system");
    expect(ci).toMatchObject({ ok: true, late: true });
    if (ci.ok && !ci.duplicate) await flushCheckinCancels(env.ctx, ci.holdIds, "system");
    env.clock.t = start + 2 * HOUR + 31 * MIN;
    const before = env.sim.receiverBalance("host");
    await runSettlement(env.ctx);
    expect(env.sim.receiverBalance("host") - before).toBe(50n * CKB);
  });

  it("a bond lowered meanwhile refuses that lock; the retry locks the new amount", async () => {
    const env = makeHookedEnv();
    const host = seedHost(env);
    const ev = seedEvent(env, host);
    const r = seedRsvp(env, ev);
    env.onHub("list_channels", () => updateEvent(env.ctx, host, getEvent(env.ctx, ev.id), { bondCkb: 10 }));
    expect(await startLock(env.ctx, r.id, "system")).toMatchObject({ ok: false, reason: "event_not_open", retry: true });
    const res = await startLock(env.ctx, r.id, "system");
    if (!res.ok || !("plan" in res)) throw new Error(JSON.stringify(res));
    expect(res.plan.amountShannons).toBe(String(10n * CKB));
  });

  it("the lock route answers a changed event with a retryable 409", async () => {
    const env = makeHookedEnv();
    const host = seedHost(env);
    const ev = seedEvent(env, host);
    const r = seedRsvp(env, ev);
    env.onHub("list_channels", () => updateEvent(env.ctx, host, getEvent(env.ctx, ev.id), { graceMinutes: 30 }));
    await expect(lockRsvp(env.ctx, lockRequest(r.id), r.id)).rejects.toMatchObject({ status: 409, code: "event_not_open", extra: { retry: true } });
  });
});

describe("review 2: a hold lives on the node it was created on", () => {
  it("a node switch committed while a lock routes refuses that lock; the next one goes to the new node and resolves there", async () => {
    const env = makeHookedEnv({ env: { VOWD_TRUSTED_NODE_RPC_URLS: "http://sim/host2" } });
    const host = seedHost(env);
    const ev = seedEvent(env, host);
    const r = seedRsvp(env, ev);
    const payer = env.sim.addPayer();
    env.onHub("list_channels", async () => {
      const out = await connectNode(env.ctx, getHostRow(env.ctx, host.id), { rpcUrl: "http://sim/host2", token: "tok-2" }, { transport: env.sim.transport("host2") });
      expect(out.result.ok).toBe(true);
    });
    expect(await startLock(env.ctx, r.id, "system")).toMatchObject({ ok: false, reason: "event_not_open", retry: true });
    expect(env.sim.calls.filter((c) => c.node === "host" && c.method === "new_invoice")).toHaveLength(0);

    const res = await startLock(env.ctx, r.id, "system");
    if (!res.ok || !("plan" in res)) throw new Error(JSON.stringify(res));
    const created = getHold(env.ctx, res.plan.holdId)!;
    expect(created).toMatchObject({ node_rpc_url: "http://sim/host2", node_pubkey: getHostRow(env.ctx, host.id).node_pubkey });
    env.sim.pay(payer, res.plan.invoice, res.plan.tlcExpiryLimitMs);
    markPaymentSent(env.ctx, r.id, res.plan.paymentHash, "system");
    expect((await observeHold(env.ctx, res.plan.holdId)).hold.state).toBe("held");
    const rel = recordRelease(env.ctx, r.id, "system");
    if (rel.ok) await flushCheckinCancels(env.ctx, rel.holdIds, "system");
    expect(env.sim.payerPayment(payer, res.plan.paymentHash)?.status).toBe("Failed");
  });

  it("a hold keeps resolving on its recorded node after the host row points elsewhere", async () => {
    const env = makeHookedEnv({ env: { VOWD_TRUSTED_NODE_RPC_URLS: "http://sim/host2" } });
    const host = seedHost(env);
    const ev = seedEvent(env, host);
    const r = seedRsvp(env, ev);
    const payer = env.sim.addPayer();
    const [plan] = await lockAll(env, r.id, payer);
    expect(getHold(env.ctx, plan!.holdId)).toMatchObject({ state: "held", node_rpc_url: "http://sim/host", node_pubkey: env.hostNodePubkey });
    // Repointed without the switch guard (an operator edit, or a row from before the guard).
    const other = env.sim.addReceiver("host3");
    env.ctx.db.prepare("UPDATE hosts SET node_rpc_url = 'http://sim/host2', node_pubkey = ? WHERE id = ?").run(other, host.id);
    expect((await observeHold(env.ctx, plan!.holdId)).hold.state).toBe("held");
    const rel = recordRelease(env.ctx, r.id, "system");
    if (rel.ok) await flushCheckinCancels(env.ctx, rel.holdIds, "system");
    expect(env.sim.payerPayment(payer, plan!.paymentHash)?.status).toBe("Failed");
    expect(env.sim.calls.filter((c) => c.node === "host2")).toHaveLength(0);
  });
});

describe("review 3: VOWD_MAX_LIVE_HOLDS is checked where holds are created, per hold", () => {
  it("two concurrent locks: only one passes VOWD_MAX_LIVE_HOLDS=1", async () => {
    const env = makeHookedEnv({ env: { VOWD_MAX_LIVE_HOLDS: "1" } });
    const host = seedHost(env);
    const ev = seedEvent(env, host);
    const a = seedRsvp(env, ev);
    const b = seedRsvp(env, ev);
    const out = await Promise.allSettled([lockRsvp(env.ctx, lockRequest(a.id), a.id), lockRsvp(env.ctx, lockRequest(b.id), b.id)]);
    expect(out.map((o) => o.status)).toEqual(["fulfilled", "rejected"]);
    expect((out[1] as PromiseRejectedResult).reason).toMatchObject({ status: 503, code: "network_full" });
    expect(liveHolds(env)).toBe(1);
    expect(rsvpState(env, b.id)).toBe("reserved");
  });

  it("a two-part bond counts as two holds", async () => {
    const env = makeHookedEnv({ env: { VOWD_MAX_LIVE_HOLDS: "1" } });
    const host = seedHost(env);
    const start = env.clock.now() + 19 * HOUR;
    const ev = seedEvent(env, host, { kind: "in_person", place: "x", starts_at: start, ends_at: start + 2 * HOUR, release_cutoff_at: start - 2 * HOUR, doors_close_at: start + 30 * MIN, late_share_pct: 50 });
    const a = seedRsvp(env, ev);
    await expect(lockRsvp(env.ctx, lockRequest(a.id), a.id)).rejects.toMatchObject({ code: "network_full" });
    expect(liveHolds(env)).toBe(0);
    expect(rsvpState(env, a.id)).toBe("reserved");
  });
});

describe("review 4: a paused deployment never starts a new lock attempt", () => {
  it("a half-locked pair left by a crash is released, not replaced, while VOWD_PAUSED=1", async () => {
    const env = makeTestEnv({ env: { VOWD_PAUSED: "1" } });
    const host = seedHost(env);
    const start = env.clock.now() + 19 * HOUR;
    const ev = seedEvent(env, host, { kind: "in_person", place: "x", starts_at: start, ends_at: start + 2 * HOUR, release_cutoff_at: start - 2 * HOUR, doors_close_at: start + 30 * MIN, late_share_pct: 50 });
    const r = seedRsvp(env, ev);
    const payer = env.sim.addPayer();
    // Locked before the pause: the share is held, the rest invoice issued.
    const p1 = await startLock(env.ctx, r.id, "system");
    if (!p1.ok || !("plan" in p1)) throw new Error("p1");
    env.sim.pay(payer, p1.plan.invoice, p1.plan.tlcExpiryLimitMs);
    markPaymentSent(env.ctx, r.id, p1.plan.paymentHash, "system");
    await observeHold(env.ctx, p1.plan.holdId);
    const p2 = await startLock(env.ctx, r.id, "system");
    if (!p2.ok || !("plan" in p2)) throw new Error("p2");
    // The rest fails and the process stops before its sibling is released.
    env.ctx.db.prepare("UPDATE holds SET state = 'failed' WHERE id = ?").run(p2.plan.holdId);
    await expect(lockRsvp(env.ctx, lockRequest(r.id), r.id)).rejects.toMatchObject({ status: 503, code: "paused" });
    const attempt = latestAttempt(env.ctx, r.id);
    expect(attempt.map((h) => [h.attempt, h.part, h.state])).toEqual([
      [1, "share", "cancelled"],
      [1, "rest", "failed"],
    ]);
    expect(env.sim.payerPayment(payer, p1.plan.paymentHash)?.status).toBe("Failed");
  });

  it("an attempt already under way still continues while paused", async () => {
    const env = makeTestEnv({ env: { VOWD_PAUSED: "1" } });
    const host = seedHost(env);
    const ev = seedEvent(env, host);
    const r = seedRsvp(env, ev);
    const first = await startLock(env.ctx, r.id, "system");
    if (!first.ok || !("plan" in first)) throw new Error("first");
    // The guest's page asks again for the same, unpaid invoice.
    const again = await lockRsvp(env.ctx, lockRequest(r.id), r.id);
    expect(again).toMatchObject({ status: "ready", reused: true, plan: { paymentHash: first.plan.paymentHash } });
  });
});

describe("review 11: the per-node live-hold count includes every live state", () => {
  it("counts pending and unknown holds, so the node cap holds while invoices are being created", async () => {
    const env = makeTestEnv();
    const host = seedHost(env, { live_hold_cap: 2 });
    const ev = seedEvent(env, host, { capacity: 5 });
    const a = seedRsvp(env, ev);
    const b = seedRsvp(env, ev);
    const pa = await startLock(env.ctx, a.id, "system");
    const pb = await startLock(env.ctx, b.id, "system");
    if (!pa.ok || !("plan" in pa) || !pb.ok || !("plan" in pb)) throw new Error("locks");
    env.ctx.db.prepare("UPDATE holds SET state = 'invoice_pending' WHERE id = ?").run(pa.plan.holdId);
    env.ctx.db.prepare("UPDATE holds SET state = 'unknown' WHERE id = ?").run(pb.plan.holdId);
    expect(liveHoldsOnNode(env.ctx, env.hostNodePubkey)).toBe(2);
    const c = seedRsvp(env, ev);
    expect(await startLock(env.ctx, c.id, "system")).toMatchObject({ ok: false, reason: "host_cap_reached" });
  });
});
