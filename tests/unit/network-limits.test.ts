// Mainnet runs as a small, invite-only demo with real CKB. These tests pin the configuration
// rules and every limit a deployment can put on itself.
import { describe, expect, it } from "vitest";
import { NETWORK_LIMIT_DEFAULTS, loadConfig, type Config } from "@/lib/server/config";
import type { Ctx } from "@/lib/server/context";
import { requestMagicLink } from "@/lib/server/auth/session";
import { createEvent, markExpiryDemo, publishEvent } from "@/lib/server/services/events";
import { useDemoNode, useFallback } from "@/lib/server/services/host-nodes";
import { registerGuestNode } from "@/lib/server/services/guest-nodes";
import { lockRsvp, releaseRsvp } from "@/lib/server/services/rsvps";
import { giftedTotal, liveHoldCount } from "@/lib/server/services/network-limits";
import { bondFootnote, invoiceNetwork, isAddressOn, isInvoiceOn, networkInfo } from "@/lib/shared/network";
import { makeTestEnv, seedEvent, seedHost, testConfigEnv } from "../helpers/ctx";
import { TESTNET_ADDRESS, apiRequest, httpError, lockAndHold, rsvpAs, withMode } from "../api/guest/helpers";

const MAINNET_ADDRESS = "ckb1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqgx8zlh5tz7mzeumn3zqnhg7gdzrwcj6ycxqgyrt";

function withLimits(ctx: Ctx, limits: Partial<Config["limits"]>): Ctx {
  return { ...ctx, config: { ...ctx.config, limits: { ...ctx.config.limits, ...limits } } };
}

describe("network helpers", () => {
  it("tell testnet and mainnet invoices and addresses apart", () => {
    expect(isInvoiceOn("testnet", "fibt1qqq")).toBe(true);
    expect(isInvoiceOn("mainnet", "fibt1qqq")).toBe(false);
    expect(isInvoiceOn("mainnet", "FIBB1qqq")).toBe(true);
    expect(isInvoiceOn("sim", "fibt1qqq")).toBe(true);
    expect(invoiceNetwork("fibb1x")).toBe("mainnet");
    expect(invoiceNetwork("fibd1x")).toBeNull();
    expect(isAddressOn("testnet", TESTNET_ADDRESS)).toBe(true);
    expect(isAddressOn("mainnet", TESTNET_ADDRESS)).toBe(false);
    expect(isAddressOn("mainnet", MAINNET_ADDRESS)).toBe(true);
    expect(networkInfo("mainnet").genesisHash).toBe("0x92b197aa1fba0f63633922c61c92375c9c074a93e85963554f5499fe1450d0e5");
    expect(bondFootnote("sim")).toBe("Testnet: test CKB only.");
    expect(bondFootnote("mainnet")).toMatch(/^Mainnet: real CKB/);
  });
});

describe("configuration", () => {
  const mainnetEnv = (extra: Record<string, string> = {}) => testConfigEnv({ FIBER_MODE: "mainnet", VOWD_HOST_ALLOWLIST: "team@example.org", ...extra });

  it("testnet has no limits and the testnet CKB RPC by default", () => {
    const c = loadConfig(testConfigEnv({ FIBER_MODE: "testnet" }));
    expect(c.CKB_RPC_URL).toBe("https://testnet.ckbapp.dev/");
    expect(c.limits).toEqual({ paused: false, ...NETWORK_LIMIT_DEFAULTS.testnet });
    expect(c.networkLinks).toEqual([]);
  });

  it("mainnet is an invite-only capped demo with the mainnet CKB RPC", () => {
    const c = loadConfig(mainnetEnv({ VOWD_NETWORK_LINKS: "testnet=https://t.example.org/,mainnet=https://m.example.org" }));
    expect(c.CKB_RPC_URL).toBe("https://mainnet.ckbapp.dev/");
    expect(c.limits).toEqual({ paused: false, maxBondCkb: 20, maxCapacity: 10, maxLiveHolds: 10, giftBudgetCkb: 1720, inviteOnly: true });
    expect(c.networkLinks).toEqual([
      { network: "testnet", url: "https://t.example.org" },
      { network: "mainnet", url: "https://m.example.org" },
    ]);
    expect(loadConfig(mainnetEnv({ VOWD_MAX_BOND_CKB: "10", VOWD_PAUSED: "1" })).limits).toMatchObject({ maxBondCkb: 10, paused: true });
  });

  it("refuses mainnet settings that would expose real funds", () => {
    expect(() => loadConfig(testConfigEnv({ FIBER_MODE: "mainnet" }))).toThrow(/VOWD_HOST_ALLOWLIST/);
    expect(() => loadConfig(mainnetEnv({ VOWD_DEMO_HOSTS: "1" }))).toThrow(/VOWD_DEMO_HOSTS/);
    expect(() => loadConfig(mainnetEnv({ VOWD_DEV_MAILBOX: "1" }))).toThrow(/VOWD_DEV_MAILBOX/);
    expect(() => loadConfig(mainnetEnv({ VOWD_GIFT_BUDGET_CKB: "0" }))).toThrow(/must be positive/);
    expect(() => loadConfig(mainnetEnv({ VOWD_NETWORK_LINKS: "devnet=https://x.example.org" }))).toThrow(/VOWD_NETWORK_LINKS/);
  });
});

describe("invite-only events", () => {
  it("need the invite code to RSVP, and the host's share link carries it", async () => {
    const env = makeTestEnv();
    const ctx = withLimits(env.ctx, { inviteOnly: true });
    const host = seedHost(env);
    const now = env.clock.now();
    const ev = createEvent(ctx, host, {
      title: "Mainnet demo",
      startsAt: now + 5 * 3_600_000,
      endsAt: now + 6 * 3_600_000,
      timezone: "UTC",
      kind: "in_person",
      place: "Room",
      releaseCutoffAt: now + 4 * 3_600_000,
      graceMinutes: 60,
      capacity: 5,
      bondCkb: 10,
    });
    expect(ev.invite_code).toMatch(/^[A-Za-z0-9_-]{16}$/);
    ctx.db.prepare("UPDATE events SET status = 'published' WHERE id = ?").run(ev.id);
    expect((await httpError(() => rsvpAs(ctx, ev))).code).toBe("invite_required");
    expect((await httpError(() => rsvpAs(ctx, ev, { invite: "x".repeat(16) }))).code).toBe("invite_invalid");
    expect((await rsvpAs(ctx, ev, { invite: ev.invite_code! })).state).toBe("reserved");
    // A deployment without invites makes open events, as before.
    const open = createEvent(env.ctx, host, { ...rowInput(now), title: "Open" });
    expect(open.invite_code).toBeNull();
  });
});

function rowInput(now: number) {
  return {
    title: "Event",
    startsAt: now + 5 * 3_600_000,
    endsAt: now + 6 * 3_600_000,
    timezone: "UTC",
    kind: "in_person" as const,
    place: "Room",
    releaseCutoffAt: now + 4 * 3_600_000,
    graceMinutes: 60,
    capacity: 5,
    bondCkb: 10,
  };
}

describe("caps", () => {
  it("bond and seats above the network's caps are refused", () => {
    const env = makeTestEnv();
    const ctx = withLimits(env.ctx, { maxBondCkb: 50, maxCapacity: 20 });
    const host = seedHost(env);
    const now = env.clock.now();
    expect(() => createEvent(ctx, host, { ...rowInput(now), bondCkb: 51 })).toThrow(/bond: at most 50 CKB/);
    expect(() => createEvent(ctx, host, { ...rowInput(now), capacity: 21 })).toThrow(/capacity: at most 20 seats/);
    expect(createEvent(ctx, host, { ...rowInput(now), bondCkb: 50, capacity: 20 }).capacity).toBe(20);
  });

  it("live holds are capped across the deployment, and a released hold frees room", async () => {
    const env = makeTestEnv();
    const ctx = withLimits(env.ctx, { maxLiveHolds: 1 });
    const ev = seedEvent(env, seedHost(env), { capacity: 3 });
    const a = await rsvpAs(ctx, ev);
    await lockAndHold({ ...env, ctx }, ev, a);
    expect(liveHoldCount(ctx)).toBe(1);
    const b = await rsvpAs(ctx, ev);
    const payer = env.sim.addPayer();
    await registerGuestNode(ctx, apiRequest("/api/guest-nodes", { body: { rsvpId: b.rsvpId, nodePubkey: payer, ckbAddress: TESTNET_ADDRESS }, secret: b.rsvpSecret }));
    const refused = await httpError(() => lockRsvp(ctx, apiRequest(`/api/rsvps/${b.rsvpId}/lock`, { method: "POST", secret: b.rsvpSecret }), b.rsvpId));
    expect(refused.code).toBe("network_full");
    await releaseRsvp(ctx, apiRequest(`/api/rsvps/${a.rsvpId}/release`, { method: "POST", secret: a.rsvpSecret }), a.rsvpId);
    for (let i = 0; i < 5 && liveHoldCount(ctx) > 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(liveHoldCount(ctx)).toBe(0);
    const lock = await lockRsvp(ctx, apiRequest(`/api/rsvps/${b.rsvpId}/lock`, { method: "POST", secret: b.rsvpSecret }), b.rsvpId);
    expect(lock.status).toBe("ready");
  });

  it("pausing stops new RSVPs and new holds", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const g = await rsvpAs(env.ctx, ev);
    const paused = withLimits(env.ctx, { paused: true });
    expect((await httpError(() => rsvpAs(paused, ev))).code).toBe("paused");
    const payer = env.sim.addPayer();
    await registerGuestNode(env.ctx, apiRequest("/api/guest-nodes", { body: { rsvpId: g.rsvpId, nodePubkey: payer, ckbAddress: TESTNET_ADDRESS }, secret: g.rsvpSecret }));
    const refused = await httpError(() => lockRsvp(paused, apiRequest(`/api/rsvps/${g.rsvpId}/lock`, { method: "POST", secret: g.rsvpSecret }), g.rsvpId));
    expect(refused.code).toBe("paused");
  });

  it("the treasury stops gifting once the total budget would be passed", async () => {
    const env = makeTestEnv();
    // Testnet mode so gifts are real transfers; a budget of one gift (600 CKB by default).
    const ctx = withLimits(withMode(env.ctx, "testnet"), { giftBudgetCkb: 600 });
    const ev = seedEvent(env, seedHost(env), { capacity: 5 });
    const pub = (n: number) => `02${n.toString(16).padStart(64, "0")}`;
    const first = await rsvpAs(ctx, ev);
    await registerGuestNode(ctx, apiRequest("/api/guest-nodes", { body: { rsvpId: first.rsvpId, nodePubkey: pub(1), ckbAddress: TESTNET_ADDRESS }, secret: first.rsvpSecret }));
    expect(giftedTotal(ctx)).toBe(600n * 100_000_000n);
    const second = await rsvpAs(ctx, ev);
    const err = await httpError(() =>
      registerGuestNode(ctx, apiRequest("/api/guest-nodes", { body: { rsvpId: second.rsvpId, nodePubkey: pub(2), ckbAddress: TESTNET_ADDRESS }, secret: second.rsvpSecret })),
    );
    expect(err.code).toBe("gift_limit");
    expect(err.message).toMatch(/sponsored budget/);
  });
});

describe("host allowlist", () => {
  it("sends a sign-in link only to listed hosts, with the same answer for everyone", async () => {
    const env = makeTestEnv();
    const ctx: Ctx = { ...env.ctx, config: { ...env.ctx.config, VOWD_HOST_ALLOWLIST: ["team@example.org"] } };
    const outsider = await requestMagicLink(ctx, "someone@example.org", "203.0.113.9");
    const listed = await requestMagicLink(ctx, "Team@Example.org", "203.0.113.9");
    expect(outsider).toEqual(listed);
    const links = ctx.db.prepare("SELECT email FROM magic_links").all() as { email: string }[];
    expect(links.map((l) => l.email)).toEqual(["team@example.org"]);
  });
});

describe("review 9: no custody on mainnet", () => {
  const mainnetCtx = (env: ReturnType<typeof makeTestEnv>): Ctx => ({
    ...env.ctx,
    config: loadConfig(testConfigEnv({ FIBER_MODE: "mainnet", VOWD_HOST_ALLOWLIST: "team@example.org", HOST_NODE_TOKEN: "demo-token" })),
  });

  it("refuses Vowd's demo node and fallback mode: a host connects its own receiving node", async () => {
    const env = makeTestEnv();
    const ctx = mainnetCtx(env);
    const host = seedHost(env, { mode: null, node_rpc_url: null, node_pubkey: null, hub_channel_id: null, hub_channel_outpoint: null, is_demo_node: 0 });
    await expect(useDemoNode(ctx, host, { transport: env.sim.transport("host") })).rejects.toMatchObject({ status: 409, code: "connect_node_required" });
    expect(() => useFallback(ctx, host)).toThrow(expect.objectContaining({ status: 409, code: "connect_node_required" }));
    expect(ctx.db.prepare("SELECT mode FROM hosts WHERE id = ?").get(host.id)).toEqual({ mode: null });
    // Publishing without one says what to do, without offering what mainnet refuses.
    const ev = createEvent(ctx, host, rowInput(env.clock.now()));
    await expect(publishEvent(ctx, host, ev)).rejects.toMatchObject({ code: "no_receiver", message: "Connect your receiving node before publishing." });
    // Testnet keeps both.
    expect(useFallback(env.ctx, host).mode).toBe("fallback");
  });

  it("only the standard hold profile on mainnet, even for an operator's demo", () => {
    const env = makeTestEnv();
    const ctx = mainnetCtx(env);
    const host = seedHost(env);
    expect(() => createEvent(ctx, host, { ...rowInput(env.clock.now()), holdProfile: "expiry_demo" })).toThrow(/only the standard hold profile/);
    const draft = createEvent(ctx, host, rowInput(env.clock.now()));
    expect(() => markExpiryDemo(ctx, draft.id)).toThrow(/only the standard hold profile/);
    expect(markExpiryDemo(env.ctx, draft.id).hold_profile).toBe("expiry_demo");
  });
});
