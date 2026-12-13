import { describe, expect, it } from "vitest";
import type { Ctx } from "@/lib/server/context";
import { EVENT_GIFT_SLACK, guestNodeDto, registerGuestNode, reportChannel, requireGuestNode } from "@/lib/server/services/guest-nodes";
import { lockRsvp, releaseRsvp } from "@/lib/server/services/rsvps";
import { claimOffer } from "@/lib/server/services/waitlist";
import { makeTestEnv, seedEvent, seedHost, type TestEnv } from "../../helpers/ctx";
import { TESTNET_ADDRESS, apiRequest, httpError, rsvpAs, rsvpRow, withMode, type TestGuest } from "./helpers";

const DAY = 24 * 3_600_000;

function register(ctx: Ctx, g: TestGuest, nodePubkey: string, ckbAddress = TESTNET_ADDRESS) {
  return registerGuestNode(ctx, apiRequest("/api/guest-nodes", { body: { rsvpId: g.rsvpId, nodePubkey, ckbAddress }, secret: g.rsvpSecret }));
}

function channel(ctx: Ctx, g: TestGuest, nodeId: string, body: unknown) {
  return reportChannel(ctx, apiRequest(`/api/guest-nodes/${nodeId}/channel`, { body, secret: g.rsvpSecret }), nodeId);
}

function transfers(env: TestEnv): { guest_node_id: string; amount_shannons: string; state: string }[] {
  return env.ctx.db.prepare("SELECT guest_node_id, amount_shannons, state FROM treasury_transfers ORDER BY created_at").all() as {
    guest_node_id: string;
    amount_shannons: string;
    state: string;
  }[];
}

const pubkey = (n: number) => `02${n.toString(16).padStart(64, "0")}`;

describe("guest wallet onboarding (testnet)", () => {
  it("registers a wallet, queues the treasury gift and follows the channel to ready", async () => {
    const env = makeTestEnv();
    const ctx = withMode(env.ctx, "testnet");
    const ev = seedEvent(env, seedHost(env));
    const g = await rsvpAs(ctx, ev, { deviceId: "device-one-1" });
    const node = await register(ctx, g, `0X${pubkey(1).toUpperCase()}`);
    expect(node).toMatchObject({
      state: "funding",
      nodePubkey: pubkey(1),
      ckbAddress: TESTNET_ADDRESS,
      giftShannons: "60000000000",
      fundingTxHash: null,
      mockedFunding: true,
    });
    expect(transfers(env)).toEqual([{ guest_node_id: node.id, amount_shannons: "60000000000", state: "pending" }]);
    const row = env.ctx.db.prepare("SELECT device_id, guest_id FROM guest_nodes WHERE id = ?").get(node.id) as { device_id: string; guest_id: string };
    expect(row.device_id).toBe("device-one-1");
    expect(row.guest_id).toBe((env.ctx.db.prepare("SELECT guest_id FROM rsvps WHERE id = ?").get(g.rsvpId) as { guest_id: string }).guest_id);

    // The worker confirms the gift.
    env.ctx.db.prepare("UPDATE guest_nodes SET state = 'funded', funded_at = 5, funding_tx_hash = ? WHERE id = ?").run("0x" + "cd".repeat(32), node.id);
    const read = guestNodeDto(ctx, requireGuestNode(ctx, apiRequest(`/api/guest-nodes/${node.id}`, { secret: g.rsvpSecret }), node.id).node);
    expect(read.fundingTxHash).toBe("0x" + "cd".repeat(32));

    const lockErr = await httpError(() => lockRsvp(ctx, apiRequest(`/api/rsvps/${g.rsvpId}/lock`, { method: "POST", secret: g.rsvpSecret }), g.rsvpId));
    expect(lockErr.code).toBe("wallet_not_ready");

    expect((await channel(ctx, g, node.id, { state: "opening" })).state).toBe("channel_opening");
    const failed = await channel(ctx, g, node.id, { state: "failed", detail: "negotiation stuck" });
    expect(failed.state).toBe("funded");
    const channelId = "0x" + "ef".repeat(32);
    const ready = await channel(ctx, g, node.id, { state: "ready", channelId, channelOutpoint: "0x" + "ef".repeat(32) + "00000000" });
    expect(ready).toMatchObject({ state: "ready", channelId, readyAt: env.clock.now() });
    // A late "opening" report never hides a working wallet.
    expect((await channel(ctx, g, node.id, { state: "opening" })).state).toBe("ready");
    expect((await httpError(() => channel(ctx, g, node.id, { state: "ready", channelId: "nope" }))).code).toBe("invalid");

    const lock = await lockRsvp(ctx, apiRequest(`/api/rsvps/${g.rsvpId}/lock`, { method: "POST", secret: g.rsvpSecret }), g.rsvpId);
    expect(lock.status).toBe("ready");
  });

  it("a second RSVP from the same browser links the ready wallet with no new gift", async () => {
    const env = makeTestEnv();
    const ctx = withMode(env.ctx, "testnet");
    const host = seedHost(env);
    const g1 = await rsvpAs(ctx, seedEvent(env, host), { email: "repeat@example.org" });
    const n1 = await register(ctx, g1, pubkey(2));
    await channel(ctx, g1, n1.id, { state: "ready", channelId: "0x" + "aa".repeat(32) });
    const g2 = await rsvpAs(ctx, seedEvent(env, host), { email: "repeat@example.org" });
    const n2 = await register(ctx, g2, pubkey(2));
    expect(n2.id).toBe(n1.id);
    expect(n2.state).toBe("ready");
    expect(transfers(env)).toHaveLength(1);
    const linked = env.ctx.db.prepare("SELECT guest_node_id FROM rsvps WHERE id = ?").get(g2.rsvpId) as { guest_node_id: string };
    expect(linked.guest_node_id).toBe(n1.id);
    // Registering again while the gift is in flight never queues a second gift either.
    const g3 = await rsvpAs(ctx, seedEvent(env, host));
    const n3 = await register(ctx, g3, pubkey(3));
    await register(ctx, g3, pubkey(3));
    expect(n3.state).toBe("funding");
    expect(transfers(env)).toHaveLength(2);
  });

  it("gifts at most once per email and once per browser per day", async () => {
    const env = makeTestEnv();
    const ctx = withMode(env.ctx, "testnet");
    const host = seedHost(env);
    const a1 = await rsvpAs(ctx, seedEvent(env, host), { email: "gift@example.org", deviceId: "device-gift-1" });
    await register(ctx, a1, pubkey(10));
    const sameEmail = await rsvpAs(ctx, seedEvent(env, host), { email: "gift@example.org", deviceId: "device-gift-2" });
    const byEmail = await httpError(() => register(ctx, sameEmail, pubkey(11)));
    expect(byEmail.status).toBe(429);
    expect(byEmail.code).toBe("gift_limit");
    const sameDevice = await rsvpAs(ctx, seedEvent(env, host), { email: "other@example.org", deviceId: "device-gift-1" });
    expect((await httpError(() => register(ctx, sameDevice, pubkey(12)))).code).toBe("gift_limit");
    expect(transfers(env)).toHaveLength(1);
    env.clock.advance(DAY + 1);
    const tomorrow = await rsvpAs(ctx, seedEvent(env, host), { email: "gift@example.org", deviceId: "device-gift-3" });
    expect((await register(ctx, tomorrow, pubkey(13))).state).toBe("funding");
  });

  it("refuses a gift to a waitlisted guest, during low treasury, and for a non-testnet address", async () => {
    const env = makeTestEnv();
    const ctx = withMode(env.ctx, "testnet");
    const ev = seedEvent(env, seedHost(env), { capacity: 1 });
    const seat = await rsvpAs(ctx, ev);
    const waiting = await rsvpAs(ctx, ev);
    expect((await httpError(() => register(ctx, waiting, pubkey(20)))).code).toBe("no_seat");
    expect((await httpError(() => register(ctx, seat, pubkey(21), "ckb1qmainnetaddressnotallowedhere0000000000000000"))).code).toBe("invalid");
    expect((await httpError(() => register(ctx, seat, "02abc"))).code).toBe("invalid");
    env.ctx.db.prepare("INSERT INTO system_state (key, value, updated_at) VALUES ('treasury_low', '1', 0)").run();
    const busy = await httpError(() => register(ctx, seat, pubkey(22)));
    expect(busy.status).toBe(503);
    expect(busy.code).toBe("setup_busy");
  });
});

describe("treasury gift limits (testnet)", () => {
  it("stops at the daily gift budget across every event", async () => {
    const env = makeTestEnv();
    const ctx: Ctx = { ...withMode(env.ctx, "testnet"), config: { ...withMode(env.ctx, "testnet").config, GUEST_GIFTS_PER_DAY: 2 } };
    const host = seedHost(env);
    await register(ctx, await rsvpAs(ctx, seedEvent(env, host)), pubkey(40));
    await register(ctx, await rsvpAs(ctx, seedEvent(env, host)), pubkey(41));
    const third = await httpError(async () => register(ctx, await rsvpAs(ctx, seedEvent(env, host)), pubkey(42)));
    expect(third.status).toBe(429);
    expect(third.code).toBe("gift_limit");
    expect(third.message).toMatch(/all the test CKB it can for today/);
    expect(transfers(env)).toHaveLength(2);
    env.clock.advance(DAY + 1);
    expect((await register(ctx, await rsvpAs(ctx, seedEvent(env, host)), pubkey(43))).state).toBe("funding");
  });

  it("gives one event at most capacity plus 10 new wallets a day", async () => {
    const env = makeTestEnv();
    const ctx = withMode(env.ctx, "testnet");
    const ev = seedEvent(env, seedHost(env), { capacity: 1 });
    // Each guest takes the one seat, gets a wallet and gives the seat back.
    for (let i = 0; i < 1 + EVENT_GIFT_SLACK; i++) {
      const g = await rsvpAs(ctx, ev);
      await register(ctx, g, pubkey(100 + i));
      await releaseRsvp(ctx, apiRequest(`/api/rsvps/${g.rsvpId}/release`, { method: "POST", secret: g.rsvpSecret }), g.rsvpId);
    }
    const next = await rsvpAs(ctx, ev);
    const err = await httpError(() => register(ctx, next, pubkey(200)));
    expect(err.status).toBe(429);
    expect(err.code).toBe("gift_limit");
    expect(err.message).toMatch(/This event has given out/);
    // Other events are not held back by this one.
    expect((await register(ctx, await rsvpAs(ctx, seedEvent(env, seedHost(env))), pubkey(201))).state).toBe("funding");
  });

  it("funds a waitlisted guest only once they claim the seat they were offered", async () => {
    const env = makeTestEnv();
    const ctx = withMode(env.ctx, "testnet");
    const ev = seedEvent(env, seedHost(env), { capacity: 1 });
    const seat = await rsvpAs(ctx, ev);
    const waiting = await rsvpAs(ctx, ev);
    await releaseRsvp(ctx, apiRequest(`/api/rsvps/${seat.rsvpId}/release`, { method: "POST", secret: seat.rsvpSecret }), seat.rsvpId);
    expect(rsvpRow(ctx, waiting.rsvpId).state).toBe("offered");
    expect((await httpError(() => register(ctx, waiting, pubkey(50)))).code).toBe("no_seat");
    expect(transfers(env)).toHaveLength(0);
    claimOffer(ctx, waiting.rsvpId);
    expect((await register(ctx, waiting, pubkey(50))).state).toBe("funding");
  });
});

describe("linking an existing wallet", () => {
  it("refuses another guest's wallet, whatever state it is in", async () => {
    const env = makeTestEnv();
    const ctx = withMode(env.ctx, "testnet");
    const host = seedHost(env);
    const owner = await rsvpAs(ctx, seedEvent(env, host), { email: "owner@example.org" });
    const node = await register(ctx, owner, pubkey(60));
    await channel(ctx, owner, node.id, { state: "ready", channelId: "0x" + "bb".repeat(32) });

    const other = await rsvpAs(ctx, seedEvent(env, host), { email: "someone-else@example.org" });
    const err = await httpError(() => register(ctx, other, pubkey(60)));
    expect(err.status).toBe(409);
    expect(err.code).toBe("wallet_taken");
    expect(err.message).toMatch(/another email/);
    const linked = env.ctx.db.prepare("SELECT guest_node_id FROM rsvps WHERE id = ?").get(other.rsvpId) as { guest_node_id: string | null };
    expect(linked.guest_node_id).toBeNull();
    // The other guest cannot read or report on it either.
    expect((await httpError(() => requireGuestNode(ctx, apiRequest(`/api/guest-nodes/${node.id}`, { secret: other.rsvpSecret }), node.id))).status).toBe(404);

    // A closed wallet is not up for grabs (re-registering it would also take a new gift).
    env.ctx.db.prepare("UPDATE guest_nodes SET state = 'closed' WHERE id = ?").run(node.id);
    expect((await httpError(() => register(ctx, other, pubkey(60)))).code).toBe("wallet_taken");
    const row = env.ctx.db.prepare("SELECT guest_id, ckb_address FROM guest_nodes WHERE id = ?").get(node.id) as { guest_id: string; ckb_address: string };
    expect(row.guest_id).toBe((env.ctx.db.prepare("SELECT guest_id FROM rsvps WHERE id = ?").get(owner.rsvpId) as { guest_id: string }).guest_id);
    expect(transfers(env)).toHaveLength(1);

    // A wallet with no recorded owner is not linkable either.
    env.ctx.db.prepare("UPDATE guest_nodes SET guest_id = NULL, state = 'ready' WHERE id = ?").run(node.id);
    expect((await httpError(() => register(ctx, other, pubkey(60)))).code).toBe("wallet_taken");
  });
});

describe("reusing your own wallet with a different email", () => {
  it("links with proof of an earlier ticket from the same browser, and refuses a wrong proof", async () => {
    const env = makeTestEnv();
    const ctx = withMode(env.ctx, "testnet");
    const host = seedHost(env);
    const first = await rsvpAs(ctx, seedEvent(env, host), { email: "work@example.org" });
    const node = await register(ctx, first, pubkey(70));
    await channel(ctx, first, node.id, { state: "ready", channelId: "0x" + "cc".repeat(32) });
    const second = await rsvpAs(ctx, seedEvent(env, host), { email: "personal@example.org" });
    const withProof = (proof: { rsvpId: string; rsvpSecret: string }) =>
      registerGuestNode(ctx, apiRequest("/api/guest-nodes", { body: { rsvpId: second.rsvpId, nodePubkey: pubkey(70), ckbAddress: TESTNET_ADDRESS, proof }, secret: second.rsvpSecret }));
    expect((await httpError(() => withProof({ rsvpId: first.rsvpId, rsvpSecret: "wrong-secret-wrong-secret" }))).code).toBe("wallet_taken");
    expect((await httpError(() => withProof({ rsvpId: second.rsvpId, rsvpSecret: second.rsvpSecret }))).code).toBe("wallet_taken");
    const linked = await withProof({ rsvpId: first.rsvpId, rsvpSecret: first.rsvpSecret });
    expect(linked.id).toBe(node.id);
    expect(linked.state).toBe("ready");
    expect(transfers(env)).toHaveLength(1);
  });
});

describe("guest wallet onboarding (sim)", () => {
  it("a simulated wallet is ready at once and needs no treasury gift", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const g = await rsvpAs(env.ctx, ev);
    const node = await register(env.ctx, g, env.sim.addPayer(), "sim-wallet");
    expect(node.state).toBe("ready");
    expect(node.readyAt).toBe(env.clock.now());
    expect(transfers(env)).toHaveLength(0);
  });
});
