// Stablecoin bonds on the simulator (UDT channels next to CKB ones): event rules, routing over the
// channel of the bond's asset, release and settle moving only the stablecoin, reconcile after a
// restart, CKB events unchanged beside them, and the treasury's gift per asset.
import { describe, expect, it } from "vitest";
import { createFiberGateway } from "@/lib/server/context";
import type { EventRow } from "@/lib/server/db/rows";
import type { RecordTx, Treasury } from "@/lib/server/ckb/treasury";
import { runReconcile } from "@/lib/server/jobs/reconcile";
import { runSettlement } from "@/lib/server/jobs/settle";
import { LOW_STABLECOIN_ALARM, runTreasuryBalance, runTreasuryFunder } from "@/lib/server/jobs/treasury";
import { createEvent, hostEventDto, publishEvent, rowToInput, updateEvent } from "@/lib/server/services/events";
import { publicEventDto } from "@/lib/server/services/events-public";
import { registerGuestNode } from "@/lib/server/services/guest-nodes";
import { flushCheckinCancels, latestAttempt, markPaymentSent, observeHold, recordCheckin, startLock } from "@/lib/server/services/holds";
import { repeatEvent } from "@/lib/server/services/series";
import { defaultEventForm, eventToForm, validateEventForm } from "@/components/host/event-form-model";
import { ASSETS, toRpcScript } from "@/lib/shared/assets";
import { CKB, HOUR, makeTestEnv, seedEvent, seedHost, seedRsvp, type TestEnv } from "../helpers/ctx";
import { TESTNET_ADDRESS, apiRequest, httpError, lockAndHold, rsvpAs, withMode } from "../api/guest/helpers";
import { alarms, systemState } from "../jobs/helpers";

const VUSD = toRpcScript(ASSETS.vusd.udt!.script);
const UNIT = 100_000_000n; // vUSD has 8 decimals
const stableEnv = (over: { udt?: boolean; stablecoin?: string | null } = {}) =>
  makeTestEnv({ udt: over.udt ?? true, env: over.stablecoin === null ? {} : { VOWD_STABLECOIN: over.stablecoin ?? "vusd" } });

function input(env: TestEnv, extra: Record<string, unknown> = {}) {
  const start = env.clock.now() + 19 * HOUR;
  return { title: "Stable meetup", startsAt: start, endsAt: start + HOUR, timezone: "UTC", kind: "in_person" as const, place: "Room 1", capacity: 10, bondCkb: 5, bondAsset: "vusd" as const, releaseCutoffAt: start - 2 * HOUR, graceMinutes: 60, ...extra };
}

const row = (env: TestEnv, id: string) => env.ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(id) as EventRow;
const holdRow = (env: TestEnv, id: string) => env.ctx.db.prepare("SELECT * FROM holds WHERE id = ?").get(id) as { state: string; amount_shannons: string };

/** The hub's channel to the host node for an asset (sim outpoints are { tx_hash: channel id }). */
async function hubChannelTx(env: TestEnv, udt: boolean): Promise<string> {
  const chans = await env.ctx.fiber.hub.listChannels(env.hostNodePubkey);
  const c = chans.find((x) => (udt ? x.funding_udt_type_script?.args === VUSD.args : !x.funding_udt_type_script));
  return (c!.channel_outpoint as { tx_hash: string }).tx_hash;
}

describe("stablecoin events", () => {
  it("are refused unless the deployment offers that stablecoin, and capped by a guest's channel", () => {
    const off = stableEnv({ stablecoin: null });
    const host = seedHost(off);
    expect(() => createEvent(off.ctx, host, input(off))).toThrow(/vUSD bonds are not available/);

    const env = stableEnv();
    const h = seedHost(env);
    expect(() => createEvent(env.ctx, h, input(env, { bondAsset: "rusd" }))).toThrow(/RUSD bonds are not available/);
    expect(() => createEvent(env.ctx, h, input(env, { bondCkb: 25 }))).toThrow(/at most 20 vUSD/);
    const ev = createEvent(env.ctx, h, input(env, { bondCkb: 12.5 }));
    expect(ev).toMatchObject({ bond_asset: "vusd", bond_shannons: String(1250n * UNIT / 100n) });
    expect(rowToInput(ev)).toMatchObject({ bondCkb: 12.5, bondAsset: "vusd" });
    // CKB events keep their limits and payload.
    const ckb = createEvent(env.ctx, h, input(env, { bondAsset: undefined, bondCkb: 100 }));
    expect(ckb).toMatchObject({ bond_asset: "ckb", bond_shannons: String(100n * CKB) });
  });

  it("tell the guest's page the asset and the stablecoin channel size; CKB payloads are unchanged", async () => {
    const env = stableEnv();
    const host = seedHost(env);
    const ev = seedEvent(env, host, { bond_asset: "vusd", bond_shannons: String(5n * UNIT) });
    const dto = await publicEventDto(env.ctx, ev.slug);
    expect(dto).toMatchObject({ bondAsset: "vusd", bondShannons: String(5n * UNIT), guestChannelStablecoin: String(20n * UNIT) });
    expect((await hostEventDto(env.ctx, row(env, ev.id), host)).bondAsset).toBe("vusd");
    const plain = await publicEventDto(env.ctx, seedEvent(env, host).slug);
    expect("bondAsset" in plain).toBe(false);
    expect("guestChannelStablecoin" in plain).toBe(false);
  });

  it("publish only when the hub carries the stablecoin and has a channel of it to the receiving node", async () => {
    const noUdt = stableEnv({ udt: false });
    const h1 = seedHost(noUdt);
    const d1 = createEvent(noUdt.ctx, h1, input(noUdt));
    await expect(publishEvent(noUdt.ctx, h1, d1)).rejects.toMatchObject({ status: 409, code: "stablecoin_unavailable" });
    expect(row(noUdt, d1.id).status).toBe("draft");

    const env = stableEnv();
    const h = seedHost(env);
    const ev = await publishEvent(env.ctx, h, createEvent(env.ctx, h, input(env)));
    expect(ev.status).toBe("published");
  });

  it("the asset is frozen once guests hold seats", async () => {
    const env = stableEnv();
    const host = seedHost(env);
    const ev = await publishEvent(env.ctx, host, createEvent(env.ctx, host, input(env)));
    await lockAndHold(env, ev, await rsvpAs(env.ctx, ev));
    await expect(updateEvent(env.ctx, host, row(env, ev.id), { bondAsset: "ckb", bondCkb: 100 })).rejects.toThrow(/can't change now/);
    expect(row(env, ev.id).bond_asset).toBe("vusd");
  });
});

describe("review 10: a published stablecoin event only moves to a node the stablecoin reaches", () => {
  const addDestination = (env: TestEnv, hostId: string, pubkey: string) => {
    const id = `dest-${pubkey.slice(2, 10)}`;
    env.ctx.db
      .prepare(
        `INSERT INTO host_destinations (id, host_id, label, node_rpc_url, node_pubkey, node_token_enc, hub_channel_id, hub_channel_outpoint, created_at)
         VALUES (?, ?, 'Charity', 'http://sim/dest', ?, NULL, ?, ?, 0)`,
      )
      .run(id, hostId, pubkey, "0x" + "33".repeat(32), JSON.stringify({ tx_hash: "0x" + "44".repeat(32), index: "0x0" }));
    return id;
  };

  it("refuses a destination without a stablecoin channel from the hub, accepts one with it", async () => {
    const env = stableEnv();
    const host = seedHost(env, { is_demo_node: 0 });
    const ev = await publishEvent(env.ctx, host, createEvent(env.ctx, host, input(env)));
    // A node the hub reaches over CKB only.
    const ckbOnly = addDestination(env, host.id, "03" + "ee".repeat(32));
    await expect(updateEvent(env.ctx, host, row(env, ev.id), { destinationId: ckbOnly })).rejects.toMatchObject({ status: 409, code: "stablecoin_channel_pending" });
    expect(row(env, ev.id).destination_id).toBeNull();
    const withUsd = addDestination(env, host.id, env.sim.addReceiver("dest"));
    expect((await updateEvent(env.ctx, host, row(env, ev.id), { destinationId: withUsd })).destination_id).toBe(withUsd);
  });

  it("a published CKB event with no holds becomes a stablecoin event only where the hub carries it", async () => {
    const env = stableEnv({ udt: false });
    const host = seedHost(env);
    const ev = await publishEvent(env.ctx, host, createEvent(env.ctx, host, input(env, { bondAsset: "ckb", bondCkb: 10 })));
    await expect(updateEvent(env.ctx, host, row(env, ev.id), { bondAsset: "vusd", bondCkb: 5 })).rejects.toMatchObject({ code: "stablecoin_unavailable" });
    expect(row(env, ev.id).bond_asset).toBe("ckb");
  });
});

describe("stablecoin events, more rules", () => {
  it("fallback mode carries CKB only: a stablecoin event is not published there, and never locks", async () => {
    const env = stableEnv();
    const host = seedHost(env, { mode: "fallback", node_rpc_url: null, node_pubkey: null, hub_channel_id: null, hub_channel_outpoint: null, is_demo_node: 0 });
    const draft = createEvent(env.ctx, host, input(env));
    await expect(publishEvent(env.ctx, host, draft)).rejects.toMatchObject({ status: 409, code: "stablecoin_needs_node" });
    // Even if such an event exists (the host switched to fallback later), no hold is made.
    const ev = seedEvent(env, host, { bond_asset: "vusd", bond_shannons: String(5n * UNIT), receiver: "hub" });
    const res = await startLock(env.ctx, (await rsvpAs(env.ctx, ev)).rsvpId, "system");
    expect(res).toMatchObject({ ok: false, reason: "host_not_ready" });
    expect(env.sim.calls.filter((c) => c.method === "new_invoice")).toHaveLength(0);
  });

  it("a host's form switches a draft from vUSD back to CKB, and a CKB event can become vUSD", async () => {
    const env = stableEnv();
    const host = seedHost(env);
    const opt = { id: "vusd" as const, symbol: "vUSD", decimals: 8, maxBond: 20 };
    const ev = createEvent(env.ctx, host, input(env));
    const dto = await hostEventDto(env.ctx, ev, host);
    const form = eventToForm(dto);
    expect(form).toMatchObject({ bondAsset: "vusd", bondCkb: "5" });
    const back = validateEventForm({ ...form, bondAsset: "ckb", bondCkb: "10" }, { now: env.clock.now(), requireFutureStart: true, stablecoin: opt });
    expect(back.input).toMatchObject({ bondAsset: "ckb", bondCkb: 10 });
    const saved = await updateEvent(env.ctx, host, row(env, ev.id), back.input!);
    expect(saved).toMatchObject({ bond_asset: "ckb", bond_shannons: String(10n * CKB) });
    const again = validateEventForm({ ...eventToForm(await hostEventDto(env.ctx, saved, host)), bondAsset: "vusd", bondCkb: "7.5" }, { now: env.clock.now(), requireFutureStart: true, stablecoin: opt });
    expect(await updateEvent(env.ctx, host, row(env, ev.id), again.input!)).toMatchObject({ bond_asset: "vusd", bond_shannons: String(750_000_000n) });
    // The form's own limits for a stablecoin hold.
    const v = (bondCkb: string, stablecoin: typeof opt | null = opt) => validateEventForm({ ...defaultEventForm(env.clock.now(), "UTC"), title: "T", place: "Room", bondAsset: "vusd", bondCkb }, { now: env.clock.now(), requireFutureStart: true, stablecoin }).errors.bondCkb;
    expect(v("21")).toMatch(/holds 20 vUSD/);
    expect(v("5", null)).toMatch(/not available here/);
    expect(v("1.123456789")).toMatch(/Enter the bond in vUSD/);
  });

  it("a repeated stablecoin event keeps its asset", async () => {
    const env = stableEnv();
    const host = seedHost(env);
    const ev = createEvent(env.ctx, host, input(env));
    const res = await repeatEvent(env.ctx, host, ev, { frequency: "weekly", count: 1, publish: false });
    expect(res.created).toHaveLength(1);
    expect(row(env, res.created[0]!.id)).toMatchObject({ bond_asset: "vusd", bond_shannons: String(5n * UNIT) });
  });

  it("a partial forfeit splits a stablecoin bond into two stablecoin holds on the stablecoin channel", async () => {
    const env = stableEnv();
    const host = seedHost(env);
    const start = env.clock.now() + 19 * HOUR;
    const ev = seedEvent(env, host, { bond_asset: "vusd", bond_shannons: String(5n * UNIT), kind: "in_person", place: "iHub", doors_close_at: start + 30 * 60_000, late_share_pct: 40 });
    const r = seedRsvp(env, ev);
    const payer = env.sim.addPayer({ online: true });
    const udtTx = await hubChannelTx(env, true);
    for (let i = 0; i < 2; i++) {
      const res = await startLock(env.ctx, r.id, "system");
      if (!res.ok || !("plan" in res)) throw new Error(`lock failed: ${JSON.stringify(res)}`);
      expect(res.plan.asset).toBe("vusd");
      expect(JSON.stringify(res.plan.sendPayment.hop_hints)).toContain(udtTx);
      env.sim.pay(payer, res.plan.invoice, res.plan.tlcExpiryLimitMs);
      markPaymentSent(env.ctx, r.id, res.plan.paymentHash, "system");
      await observeHold(env.ctx, res.plan.holdId);
    }
    const parts = latestAttempt(env.ctx, r.id);
    expect(parts.map((h) => h.amount_shannons)).toEqual([String(2n * UNIT), String(3n * UNIT)]);
    expect(parts.every((h) => h.state === "held")).toBe(true);
    // Both parts moved only vUSD out of the payer's stablecoin channel.
    expect(env.sim.payerBalance(payer, VUSD)).toBe(15n * UNIT);
    expect(env.sim.payerBalance(payer)).toBe(400n * CKB);
  });
});

describe("stablecoin holds", () => {
  it("route over the stablecoin channel, release and settle move only the stablecoin", async () => {
    const env = stableEnv();
    const host = seedHost(env);
    const ev = seedEvent(env, host, { bond_asset: "vusd", bond_shannons: String(5n * UNIT), capacity: 5 });
    const receiverCkb = env.sim.receiverBalance("host");
    const receiverUsd = env.sim.receiverBalance("host", VUSD);

    const a = await lockAndHold(env, ev, await rsvpAs(env.ctx, ev));
    expect(a.plan.asset).toBe("vusd");
    // The hint names the hub's vUSD channel, not the CKB channel stored on the host.
    const hint = JSON.stringify(a.plan.sendPayment.hop_hints);
    expect(hint).toContain(await hubChannelTx(env, true));
    expect(hint).not.toContain("22".repeat(32));
    expect(a.ticket.status).toBe("held");
    expect(a.ticket.bondAsset).toBe("vusd");
    expect(env.sim.payerBalance(a.payer, VUSD)).toBe(15n * UNIT);
    expect(env.sim.payerBalance(a.payer)).toBe(400n * CKB);
    // The hub sees the hold on its vUSD channels only.
    const live = (await env.ctx.fiber.hub.listChannels()).filter((c) => c.pending_tlcs.length > 0);
    expect(live.length).toBe(2);
    expect(live.every((c) => c.funding_udt_type_script?.args === VUSD.args)).toBe(true);

    // Door check-in: released, nothing moved.
    const c = recordCheckin(env.ctx, { rsvpId: a.ticket.rsvpId, method: "door_scan" }, "door:test");
    await flushCheckinCancels(env.ctx, c.ok && !c.duplicate ? c.holdIds : [], "door:test");
    expect(holdRow(env, a.plan.holdId).state).toBe("cancelled");
    expect(env.sim.payerPayment(a.payer, a.plan.paymentHash)?.status).toBe("Failed");
    expect(env.sim.payerBalance(a.payer, VUSD)).toBe(20n * UNIT);

    // A no-show: settled to the receiving node in vUSD after end plus grace.
    const b = await lockAndHold(env, ev, await rsvpAs(env.ctx, ev));
    env.clock.advance(ev.ends_at + ev.grace_minutes * 60_000 - env.clock.now() + 1000);
    env.sim.tick();
    await runSettlement(env.ctx);
    expect(holdRow(env, b.plan.holdId).state).toBe("settled");
    expect(env.sim.payerPayment(b.payer, b.plan.paymentHash)?.status).toBe("Success");
    expect(env.sim.payerBalance(b.payer, VUSD)).toBe(15n * UNIT);
    expect(env.sim.receiverBalance("host", VUSD) - receiverUsd).toBe(5n * UNIT);
    expect(env.sim.receiverBalance("host")).toBe(receiverCkb);
  });

  it("a CKB event on the same host still routes over the CKB channel", async () => {
    const env = stableEnv();
    const host = seedHost(env);
    const ev = seedEvent(env, host);
    const g = await lockAndHold(env, ev, await rsvpAs(env.ctx, ev));
    expect(g.plan.asset).toBeUndefined();
    expect(JSON.stringify(g.plan.sendPayment.hop_hints)).toContain(await hubChannelTx(env, false));
    expect(env.sim.payerBalance(g.payer)).toBe(300n * CKB);
    expect(env.sim.payerBalance(g.payer, VUSD)).toBe(20n * UNIT);
  });

  it("is refused when the hub has no stablecoin channel to the receiving node", async () => {
    const env = stableEnv({ udt: false });
    const host = seedHost(env);
    const ev = seedEvent(env, host, { bond_asset: "vusd", bond_shannons: String(5n * UNIT) });
    const g = await rsvpAs(env.ctx, ev);
    const res = await startLock(env.ctx, g.rsvpId, "system");
    expect(res).toMatchObject({ ok: false, reason: "host_capacity" });
  });

  it("are rebuilt from node state after a restart", async () => {
    const env = stableEnv();
    const host = seedHost(env);
    const ev = seedEvent(env, host, { bond_asset: "vusd", bond_shannons: String(5n * UNIT) });
    const g = await lockAndHold(env, ev, await rsvpAs(env.ctx, ev));
    env.ctx.fiber = createFiberGateway({ mode: "sim", hubTransport: env.sim.transport("hub"), makeReceiverTransport: () => env.sim.transport("host"), hubTlcExpiryDeltaMs: 4 * HOUR });
    env.clock.advance(5 * 60_000);
    const rep = await runReconcile(env.ctx);
    expect(rep.summary).toMatchObject({ unreadable: 0 });
    expect(holdRow(env, g.plan.holdId)).toMatchObject({ state: "held", amount_shannons: String(5n * UNIT) });
  });
});

describe("gifts per asset", () => {
  const register = (ctx: TestEnv["ctx"], rsvpId: string, secret: string, nodePubkey: string) =>
    registerGuestNode(ctx, apiRequest("/api/guest-nodes", { body: { rsvpId, nodePubkey, ckbAddress: TESTNET_ADDRESS }, secret }));
  const transfers = (env: TestEnv) =>
    env.ctx.db.prepare("SELECT amount_shannons, udt_asset, udt_amount FROM treasury_transfers ORDER BY created_at, rowid").all() as { amount_shannons: string; udt_asset: string | null; udt_amount: string | null }[];
  const pub = (n: number) => `02${n.toString(16).padStart(64, "0")}`;

  it("a new wallet for a stablecoin bond gets a little CKB and a channel's worth of the stablecoin", async () => {
    const env = stableEnv();
    const ctx = withMode(env.ctx, "testnet");
    const ev = seedEvent(env, seedHost(env), { bond_asset: "vusd", bond_shannons: String(5n * UNIT) });
    const g = await rsvpAs(ctx, ev);
    const node = await register(ctx, g.rsvpId, g.rsvpSecret, pub(1));
    expect(transfers(env)).toEqual([{ amount_shannons: String(200n * CKB), udt_asset: "vusd", udt_amount: String(20n * UNIT) }]);
    expect(node).toMatchObject({ state: "funding", giftShannons: String(200n * CKB), stablecoinGift: { asset: "vusd", amount: String(20n * UNIT), state: "pending" } });
  });

  it("a wallet gets each asset's gift once: a top-up for its first bond in the other asset, nothing after", async () => {
    const env = stableEnv();
    const ctx = withMode(env.ctx, "testnet");
    const host = seedHost(env);
    const ckbEv = seedEvent(env, host, { capacity: 5 });
    const usdEv = seedEvent(env, host, { bond_asset: "vusd", bond_shannons: String(5n * UNIT), capacity: 5 });
    const usdEv2 = seedEvent(env, host, { bond_asset: "vusd", bond_shannons: String(3n * UNIT), capacity: 5 });
    const email = "repeat@example.org";
    const first = await rsvpAs(ctx, ckbEv, { email });
    await register(ctx, first.rsvpId, first.rsvpSecret, pub(7));
    const second = await rsvpAs(ctx, usdEv, { email });
    const node = await register(ctx, second.rsvpId, second.rsvpSecret, pub(7));
    const third = await rsvpAs(ctx, usdEv2, { email });
    await register(ctx, third.rsvpId, third.rsvpSecret, pub(7));
    const again = await rsvpAs(ctx, ckbEv, { email: "repeat@example.org" }).catch(() => null);
    if (again) await register(ctx, again.rsvpId, again.rsvpSecret, pub(7));
    expect(transfers(env)).toEqual([
      { amount_shannons: String(600n * CKB), udt_asset: null, udt_amount: null },
      { amount_shannons: String(200n * CKB), udt_asset: "vusd", udt_amount: String(20n * UNIT) },
    ]);
    expect(node.stablecoinGift).toMatchObject({ asset: "vusd", state: "pending" });
  });

  it("a stablecoin-first wallet gets its CKB gift for its first CKB bond", async () => {
    const env = stableEnv();
    const ctx = withMode(env.ctx, "testnet");
    const host = seedHost(env);
    const usdEv = seedEvent(env, host, { bond_asset: "vusd", bond_shannons: String(5n * UNIT) });
    const ckbEv = seedEvent(env, host);
    const a = await rsvpAs(ctx, usdEv, { email: "s@example.org" });
    await register(ctx, a.rsvpId, a.rsvpSecret, pub(9));
    const b = await rsvpAs(ctx, ckbEv, { email: "s@example.org" });
    await register(ctx, b.rsvpId, b.rsvpSecret, pub(9));
    expect(transfers(env).map((t) => t.udt_asset)).toEqual(["vusd", null]);
    expect(transfers(env)[1]!.amount_shannons).toBe(String(600n * CKB));
  });

  it("review 8: the CKB gift budget is checked against the CKB a gift really carries", async () => {
    // A stablecoin gift carrying more CKB than a plain gift: a budget of one plain gift (600) is
    // not enough for it.
    const env = makeTestEnv({ udt: true, env: { VOWD_STABLECOIN: "vusd", GUEST_GIFT_STABLECOIN_CKB: "700", VOWD_GIFT_BUDGET_CKB: "600" } });
    const ctx = withMode(env.ctx, "testnet");
    const ev = seedEvent(env, seedHost(env), { bond_asset: "vusd", bond_shannons: String(5n * UNIT), capacity: 5 });
    const a = await rsvpAs(ctx, ev);
    expect(await httpError(() => register(ctx, a.rsvpId, a.rsvpSecret, pub(31)))).toMatchObject({ code: "gift_limit" });
    expect(transfers(env)).toHaveLength(0);
    // A plain CKB gift fits the same budget.
    const ckb = await rsvpAs(ctx, seedEvent(env, seedHost(env)));
    await register(ctx, ckb.rsvpId, ckb.rsvpSecret, pub(32));
    expect(transfers(env)).toEqual([{ amount_shannons: String(600n * CKB), udt_asset: null, udt_amount: null }]);
  });

  it("stablecoin gifts stop at their total budget; mainnet needs one set", async () => {
    const env = makeTestEnv({ udt: true, env: { VOWD_STABLECOIN: "vusd", VOWD_STABLECOIN_GIFT_BUDGET: "30" } });
    const ctx = withMode(env.ctx, "testnet");
    const ev = seedEvent(env, seedHost(env), { bond_asset: "vusd", bond_shannons: String(5n * UNIT), capacity: 5 });
    const a = await rsvpAs(ctx, ev);
    await register(ctx, a.rsvpId, a.rsvpSecret, pub(21));
    const b = await rsvpAs(ctx, ev);
    const err = await httpError(() => register(ctx, b.rsvpId, b.rsvpSecret, pub(22)));
    expect(err).toMatchObject({ code: "gift_limit" });
    expect(err.message).toMatch(/vUSD in its sponsored budget/);
    expect(transfers(env)).toHaveLength(1);
  });

  it("new stablecoin gifts wait while the treasury's stock is low", async () => {
    const env = stableEnv();
    const ctx = withMode(env.ctx, "testnet");
    env.ctx.db.prepare("INSERT OR REPLACE INTO system_state (key, value, updated_at) VALUES ('treasury_udt_low', '1', 0)").run();
    const ev = seedEvent(env, seedHost(env), { bond_asset: "vusd", bond_shannons: String(5n * UNIT) });
    const g = await rsvpAs(ctx, ev);
    expect((await httpError(() => register(ctx, g.rsvpId, g.rsvpSecret, pub(3)))).code).toBe("setup_busy");
    // CKB gifts are unaffected.
    const ckb = await rsvpAs(ctx, seedEvent(env, seedHost(env)));
    await register(ctx, ckb.rsvpId, ckb.rsvpSecret, pub(4));
    expect(transfers(env)).toHaveLength(1);
  });
});

class FakeTreasury implements Treasury {
  sends: { to: string; amount: bigint; udt?: bigint }[] = [];
  stock = 1000n * UNIT;
  async address() {
    return TESTNET_ADDRESS;
  }
  async balance() {
    return 100_000n * CKB;
  }
  async send(to: string, amount: bigint, record?: RecordTx) {
    this.sends.push({ to, amount });
    const txHash = `0x${String(this.sends.length).padStart(64, "0")}`;
    record?.({ txHash, rawTx: `0xraw${this.sends.length}` });
    return txHash;
  }
  async sendGift(to: string, amount: bigint, udt?: { amount: bigint }, record?: RecordTx) {
    this.sends.push({ to, amount, udt: udt?.amount });
    const txHash = `0x${String(this.sends.length).padStart(64, "0")}`;
    record?.({ txHash, rawTx: `0xraw${this.sends.length}` });
    return txHash;
  }
  async resend() {}
  async inputsLive() {
    return true;
  }
  async udtBalance() {
    return this.stock;
  }
  async txStatus() {
    return "committed" as const;
  }
}

describe("treasury jobs", () => {
  it("send a stablecoin gift as one transaction with both parts, a CKB gift as before", async () => {
    const env = stableEnv();
    const ctx = withMode(env.ctx, "testnet");
    const host = seedHost(env);
    const a = await rsvpAs(ctx, seedEvent(env, host, { bond_asset: "vusd", bond_shannons: String(5n * UNIT) }));
    await registerGuestNode(ctx, apiRequest("/api/guest-nodes", { body: { rsvpId: a.rsvpId, nodePubkey: `02${"1".repeat(64)}`, ckbAddress: TESTNET_ADDRESS }, secret: a.rsvpSecret }));
    const b = await rsvpAs(ctx, seedEvent(env, host));
    await registerGuestNode(ctx, apiRequest("/api/guest-nodes", { body: { rsvpId: b.rsvpId, nodePubkey: `02${"2".repeat(64)}`, ckbAddress: TESTNET_ADDRESS }, secret: b.rsvpSecret }));
    const t = new FakeTreasury();
    await runTreasuryFunder(ctx, { treasury: t, simulated: false });
    expect(t.sends).toEqual([
      { to: TESTNET_ADDRESS, amount: 200n * CKB, udt: 20n * UNIT },
      { to: TESTNET_ADDRESS, amount: 600n * CKB },
    ]);
    await runTreasuryFunder(ctx, { treasury: t, simulated: false });
    const states = env.ctx.db.prepare("SELECT state FROM treasury_transfers").all() as { state: string }[];
    expect(states.every((s) => s.state === "committed")).toBe(true);
  });

  it("raise treasury_udt_low below five gifts of stock and clear it when restocked", async () => {
    const env = stableEnv();
    const ctx = withMode(env.ctx, "testnet");
    const t = new FakeTreasury();
    t.stock = 99n * UNIT;
    await runTreasuryBalance(ctx, { treasury: t, simulated: false });
    expect(systemState(env, "treasury_udt_low")).toBe("1");
    expect(alarms(env, "treasury").some((a) => a.message === LOW_STABLECOIN_ALARM && a.cleared_at === null)).toBe(true);
    t.stock = 100n * UNIT;
    await runTreasuryBalance(ctx, { treasury: t, simulated: false });
    expect(systemState(env, "treasury_udt_low")).toBe("0");
    expect(systemState(env, "treasury_udt_balance")).toBe(String(100n * UNIT));
  });
});
