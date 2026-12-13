// Regression tests for hold state machine edge cases found in review.
import { describe, expect, it } from "vitest";
import { FiberNode } from "@/lib/server/fiber/node";
import type { FiberTransport } from "@/lib/server/fiber/rpc";
import {
  getHold,
  markPaymentSent,
  observeHold,
  recordCheckin,
  recordRelease,
  requestCancel,
  startLock,
} from "@/lib/server/services/holds";
import { listReceipts } from "@/lib/server/services/receipts";
import { HOUR, makeTestEnv, seedEvent, seedHost, seedRsvp, type TestEnv } from "../helpers/ctx";

function rsvpState(env: TestEnv, id: string): string {
  return (env.ctx.db.prepare("SELECT state FROM rsvps WHERE id = ?").get(id) as { state: string }).state;
}

async function lock(env: TestEnv, rsvpId: string) {
  const res = await startLock(env.ctx, rsvpId, "system");
  if (!res.ok || !("plan" in res)) throw new Error(`lock failed: ${JSON.stringify(res)}`);
  return res.plan;
}

describe("hold state machine review fixes", () => {
  it("never reuses an unpaid invoice once the event is over; the stale invoice is cancelled", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const plan = await lock(env, r.id);
    env.clock.advance(ev.ends_at + ev.grace_minutes * 60_000 - env.clock.now() + 1);
    const again = await startLock(env.ctx, r.id, "system");
    expect(again).toEqual({ ok: false, reason: "event_already_over" });
    expect(getHold(env.ctx, plan.holdId)!.state).toBe("cancelled");
  });

  it("a stale Received read cannot flip an RSVP to held after a concurrent cancel", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const plan = await lock(env, r.id);
    const payer = env.sim.addPayer();
    env.sim.pay(payer, plan.invoice, plan.tlcExpiryLimitMs);
    markPaymentSent(env.ctx, r.id, plan.paymentHash, "system");
    // Delay the hub's list_channels so a cancel can land while observeHold is reading it.
    const real = env.sim.transport("hub");
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const delayed: FiberTransport = {
      name: "hub-delayed",
      call: async <T,>(m: string, p?: unknown[]) => {
        if (m === "list_channels") await gate;
        return real.call<T>(m, p);
      },
    };
    (env.ctx.fiber as { hub: FiberNode }).hub = new FiberNode(delayed);
    const observing = observeHold(env.ctx, plan.holdId, "worker");
    await new Promise((r2) => setTimeout(r2, 10));
    (env.ctx.fiber as { hub: FiberNode }).hub = new FiberNode(real);
    await requestCancel(env.ctx, plan.holdId, "stuck_payment", "worker");
    expect(getHold(env.ctx, plan.holdId)!.state).toBe("cancelled");
    release();
    await observing;
    expect(getHold(env.ctx, plan.holdId)!.state).toBe("cancelled");
    expect(rsvpState(env, r.id)).toBe("reserved");
  });

  it("leaves a young pending hold to the request that is creating its invoice", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const plan = await lock(env, r.id);
    env.ctx.db.prepare("UPDATE holds SET state = 'invoice_pending' WHERE id = ?").run(plan.holdId);
    await observeHold(env.ctx, plan.holdId, "worker");
    expect(getHold(env.ctx, plan.holdId)!.state).toBe("invoice_pending");
    // Left behind by a crash: once old, the orphan invoice is cancelled so a fresh lock can follow.
    env.clock.advance(2 * 60_000);
    await observeHold(env.ctx, plan.holdId, "worker");
    expect(getHold(env.ctx, plan.holdId)!.state).toBe("cancelled");
    expect(rsvpState(env, r.id)).toBe("reserved");
  });

  it("a Paid status Vowd never caused is recorded with an alarm and nothing against the guest", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    const plan = await lock(env, r.id);
    const payer = env.sim.addPayer();
    env.sim.pay(payer, plan.invoice, plan.tlcExpiryLimitMs);
    await observeHold(env.ctx, plan.holdId, "worker");
    expect(rsvpState(env, r.id)).toBe("held");
    // A misbehaving receiving node claims the invoice is paid.
    const lying: FiberTransport = {
      name: "host-lying",
      call: async <T,>(m: string, p?: unknown[]) =>
        (m === "get_invoice" ? ({ invoice_address: plan.invoice, invoice: {}, status: "Paid" } as T) : env.sim.transport("host").call<T>(m, p)),
    };
    (env.ctx.fiber as { receiverFor: unknown }).receiverFor = () => new FiberNode(lying);
    await observeHold(env.ctx, plan.holdId, "worker");
    expect(getHold(env.ctx, plan.holdId)!.state).toBe("settled");
    expect(rsvpState(env, r.id)).toBe("held");
    expect(listReceipts(env.ctx, ev.id)).toHaveLength(0);
    const alarm = env.ctx.db.prepare("SELECT level FROM alarms WHERE scope = 'hold' AND scope_id = ?").get(plan.holdId) as { level: string };
    expect(alarm.level).toBe("critical");
  });

  it("a guest who released for free cannot check in into a seat that went to the waitlist", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    recordRelease(env.ctx, r.id, "system");
    expect(recordCheckin(env.ctx, { rsvpId: r.id, method: "name" }, "door:x")).toEqual({ ok: false, reason: "not_admissible" });
  });

  it("a guard cancel of a hold that never arrived puts the RSVP back to reserved", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { starts_at: Date.parse("2026-12-16T13:00:00Z"), ends_at: Date.parse("2026-12-16T13:45:00Z") });
    const r = seedRsvp(env, ev);
    const plan = await lock(env, r.id);
    env.clock.advance(1 * HOUR);
    await requestCancel(env.ctx, plan.holdId, "guard", "worker");
    expect(getHold(env.ctx, plan.holdId)!.state).toBe("cancelled");
    expect(rsvpState(env, r.id)).toBe("reserved");
    expect(listReceipts(env.ctx, ev.id)).toHaveLength(0);
  });
});

describe("routing holds over the hub's channels to the receiving node", () => {
  function withHubChannels(env: TestEnv, edit: (channels: { channel_outpoint: unknown; local_balance: string; offered_tlc_balance: string }[]) => unknown[]) {
    const real = env.sim.transport("hub");
    const wrapped: FiberTransport = {
      name: "hub-wrapped",
      call: async <T,>(m: string, p?: unknown[]) => {
        const res = await real.call<T>(m, p);
        if (m !== "list_channels") return res;
        const r = res as unknown as { channels: { channel_outpoint: unknown; local_balance: string; offered_tlc_balance: string }[] };
        return { channels: edit(r.channels) } as unknown as T;
      },
    };
    (env.ctx.fiber as { hub: FiberNode }).hub = new FiberNode(wrapped);
  }

  it("uses the ready channel with the most free hub-side balance", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    withHubChannels(env, (chs) =>
      chs.flatMap((c) => [
        { ...c, channel_outpoint: "0x" + "aa".repeat(36), local_balance: "0x" + (500n * 100_000_000n).toString(16), offered_tlc_balance: "0x" + (450n * 100_000_000n).toString(16) },
        { ...c, channel_outpoint: "0x" + "bb".repeat(36), local_balance: "0x" + (12_000n * 100_000_000n).toString(16), offered_tlc_balance: "0x0" },
      ]),
    );
    const plan = await lock(env, r.id);
    expect(plan.sendPayment.hop_hints?.[0]?.channel_outpoint).toBe("0x" + "bb".repeat(36));
  });

  it("refuses a lock cleanly when no channel can carry the bond", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const r = seedRsvp(env, ev);
    withHubChannels(env, (chs) => chs.map((c) => ({ ...c, local_balance: "0x" + (150n * 100_000_000n).toString(16), offered_tlc_balance: "0x" + (100n * 100_000_000n).toString(16) })));
    expect(await startLock(env.ctx, r.id, "system")).toEqual({ ok: false, reason: "host_capacity" });
    expect(rsvpState(env, r.id)).toBe("reserved");
  });
});
