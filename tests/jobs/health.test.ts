import { describe, expect, it } from "vitest";
import { createFiberGateway } from "@/lib/server/context";
import type { FiberTransport } from "@/lib/server/fiber/rpc";
import type { Channel, ListChannelsResult } from "@/lib/server/fiber/types";
import {
  CHANNEL_ALARM,
  HOST_CHANNEL_ALARM,
  HOST_DOWN_ALARM,
  HUB_DOWN_ALARM,
  runHealth,
  TLC_ALARM,
  type HealthState,
} from "@/lib/server/jobs/health";
import { HOUR, makeTestEnv, seedEvent, seedHost, seedRsvp, type TestEnv } from "../helpers/ctx";
import { alarms, hold, lockAndPay, systemState } from "./helpers";

function freshState(): HealthState {
  return { hubDownSince: null, channels: new Map() };
}

/** Lets a test rewrite the hub's list_channels answer (the simulator's channels are always ready). */
function withChannelRewrite(env: TestEnv, rewrite: (channels: Channel[]) => Channel[]): void {
  const inner = env.sim.transport("hub");
  const hub: FiberTransport = {
    name: "hub-rewrite",
    async call<T>(method: string, params: unknown[] = [], opts?: { priority?: "high" | "normal"; timeoutMs?: number }): Promise<T> {
      const res = await inner.call<T>(method, params, opts);
      if (method !== "list_channels") return res;
      return { channels: rewrite((res as ListChannelsResult).channels) } as T;
    },
  };
  env.ctx.fiber = createFiberGateway({ mode: "sim", hubTransport: hub, makeReceiverTransport: () => env.sim.transport("host"), hubTlcExpiryDeltaMs: 4 * HOUR });
}

describe("health", () => {
  it("writes the heartbeat and node health, and counts pending TLCs per host", async () => {
    const env = makeTestEnv();
    const host = seedHost(env);
    const ev = seedEvent(env, host);
    await lockAndPay(env, seedRsvp(env, ev).id);
    await lockAndPay(env, seedRsvp(env, ev).id);
    const rep = await runHealth(env.ctx, { state: freshState() });
    expect(rep.errors).toBe(0);
    expect(systemState(env, "worker_heartbeat")).toBe(String(env.clock.now()));
    expect(systemState(env, "hub_ok")).toBe("1");
    expect(JSON.parse(systemState(env, "hub_pending_tlcs")!)).toEqual({ [host.id]: 2 });
    const nodes = JSON.parse(systemState(env, "node_health")!);
    expect(nodes.hub.ok).toBe(true);
    expect(nodes.hosts[host.id]).toMatchObject({ ok: true, pendingTlcs: 2, channelReady: true });
  });

  it("pauses payments after 60 s without the hub, then reconciles before resuming", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const { plan } = await lockAndPay(env, seedRsvp(env, ev).id, { observe: false });
    const state = freshState();
    env.sim.faults.set("hub", { unreachable: true });

    await runHealth(env.ctx, { state });
    expect(systemState(env, "hub_ok")).toBe("0");
    expect(systemState(env, "payments_paused")).not.toBe("1");
    env.clock.advance(60_000);
    await runHealth(env.ctx, { state });
    expect(systemState(env, "payments_paused")).not.toBe("1");
    env.clock.advance(1);
    await runHealth(env.ctx, { state });
    expect(systemState(env, "payments_paused")).toBe("1");
    expect(alarms(env, "node").find((a) => a.message === HUB_DOWN_ALARM)).toMatchObject({ level: "critical", cleared_at: null });

    env.sim.faults.delete("hub");
    env.clock.advance(15_000);
    const rep = await runHealth(env.ctx, { state });
    expect(rep.notes.join(" ")).toContain("Rebuilt 1 hold from node state");
    expect(systemState(env, "payments_paused")).toBe("0");
    expect(state.hubDownSince).toBeNull();
    expect(hold(env, plan.holdId).state).toBe("held");
    expect(alarms(env, "node").find((a) => a.message === HUB_DOWN_ALARM)!.cleared_at).not.toBeNull();
  });

  it("reconciles after a short hub blip too (it may have been a restart)", async () => {
    const env = makeTestEnv();
    const state = freshState();
    env.sim.faults.set("hub", { unreachable: true });
    await runHealth(env.ctx, { state });
    env.sim.faults.delete("hub");
    let reconciled = 0;
    await runHealth(env.ctx, {
      state,
      reconcile: async () => {
        reconciled++;
        return { job: "reconcile", examined: 0, changed: 0, errors: 0, notes: [], hubReachable: true, summary: null };
      },
    });
    expect(reconciled).toBe(1);
    expect(systemState(env, "payments_paused")).not.toBe("1");
  });

  it("alarms when a host node is unreachable and clears when it returns", async () => {
    const env = makeTestEnv();
    const host = seedHost(env);
    seedEvent(env, host);
    env.sim.faults.set("host", { unreachable: true });
    await runHealth(env.ctx, { state: freshState() });
    expect(alarms(env, "node")).toEqual([expect.objectContaining({ scope_id: host.id, level: "warn", message: HOST_DOWN_ALARM, cleared_at: null })]);
    env.sim.faults.delete("host");
    await runHealth(env.ctx, { state: freshState() });
    expect(alarms(env, "node")[0]!.cleared_at).not.toBeNull();
  });

  it("warns above 100 pending TLCs on a hub-to-host channel", async () => {
    const env = makeTestEnv();
    const host = seedHost(env);
    seedEvent(env, host);
    withChannelRewrite(env, (channels) =>
      channels.map((c) =>
        c.pubkey === host.node_pubkey
          ? { ...c, pending_tlcs: Array.from({ length: 101 }, (_, i) => ({ id: `0x${i.toString(16)}`, amount: "0x1", payment_hash: `0x${i.toString(16).padStart(64, "0")}`, expiry: "0x1", status: { Outbound: "Committed" } })) }
          : c,
      ),
    );
    await runHealth(env.ctx, { state: freshState() });
    expect(alarms(env, "node")).toEqual([expect.objectContaining({ scope_id: host.id, level: "warn", message: TLC_ALARM })]);
    expect(JSON.parse(systemState(env, "hub_pending_tlcs")!)[host.id]).toBe(101);
  });

  it("alarms when a channel leaves ChannelReady, critically for a hub-to-host channel", async () => {
    const env = makeTestEnv();
    const host = seedHost(env);
    seedEvent(env, host);
    env.sim.addPayer();
    let broken = false;
    withChannelRewrite(env, (channels) =>
      broken ? channels.map((c) => ({ ...c, state: { state_name: "ShuttingDown" } })) : channels,
    );
    const state = freshState();
    await runHealth(env.ctx, { state });
    expect(alarms(env, "node")).toHaveLength(0);

    broken = true;
    await runHealth(env.ctx, { state });
    const raised = alarms(env, "node");
    expect(raised.filter((a) => a.message === CHANNEL_ALARM).map((a) => a.level).sort()).toEqual(["critical", "warn"]);
    expect(raised.find((a) => a.message === HOST_CHANNEL_ALARM)).toMatchObject({ scope_id: host.id, level: "critical" });

    broken = false;
    await runHealth(env.ctx, { state });
    expect(alarms(env, "node").every((a) => a.cleared_at !== null)).toBe(true);
  });
});
