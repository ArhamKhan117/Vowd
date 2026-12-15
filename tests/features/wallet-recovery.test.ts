// Wallet recovery after a cleared browser: the passkey salt backup (first write wins), the hub
// closing a restored wallet's lost channel (only for the connected node, never with a live hold),
// and the worker forwarding what Vowd's watchtower settled back to the guest's own address.
import { describe, expect, it, vi } from "vitest";
import type { Ctx } from "@/lib/server/context";
import type { Channel } from "@/lib/server/fiber/types";
import { runWatchtowerPayouts, type TowerChain, type TowerTx } from "@/lib/server/jobs/watchtower-payouts";
import { registerGuestNode, reportChannel } from "@/lib/server/services/guest-nodes";
import { getWalletSalt, saveWalletSalt } from "@/lib/server/services/wallet-recovery";
import { buildTicket } from "@/lib/server/services/tickets";
import { makeTestEnv, seedEvent, seedHost } from "../helpers/ctx";
import { TESTNET_ADDRESS, apiRequest, httpError, lockAndHold, rsvpAs } from "../api/guest/helpers";

const CRED = "AbCdEfGhIjKlMnOpQrStUv";
const SALT = "s".repeat(43);
const OTHER_SALT = "t".repeat(43);
const OUTPOINT = `0x${"ab".repeat(32)}00000000`;

function hubChannel(pubkey: string, over: Partial<Channel> = {}): Channel {
  return {
    channel_id: `0x${"cd".repeat(32)}`,
    is_public: false,
    channel_outpoint: OUTPOINT,
    pubkey,
    state: { state_name: "ChannelReady" },
    local_balance: "0x0",
    offered_tlc_balance: "0x0",
    remote_balance: "0x0",
    received_tlc_balance: "0x0",
    pending_tlcs: [],
    created_at: "0x0",
    enabled: true,
    tlc_expiry_delta: "0x0",
    tlc_fee_proportional_millionths: "0x0",
    ...over,
  } as Channel;
}

/** A context whose hub is a stub, on a real (not simulated) network. */
function onTestnet(ctx: Ctx, hub: { listPeers?: () => Promise<string[]>; listChannels?: () => Promise<Channel[]>; forceCloseChannel?: (id: string) => Promise<void> }): Ctx {
  return { ...ctx, fiber: { ...ctx.fiber, mode: "testnet", hub: { ...ctx.fiber.hub, ...hub } as Ctx["fiber"]["hub"] } };
}

async function walletWithChannel() {
  const env = makeTestEnv();
  const ev = seedEvent(env, seedHost(env));
  const guest = await rsvpAs(env.ctx, ev);
  const payer = env.sim.addPayer();
  const node = await registerGuestNode(env.ctx, apiRequest("/api/guest-nodes", { body: { rsvpId: guest.rsvpId, nodePubkey: payer, ckbAddress: TESTNET_ADDRESS }, secret: guest.rsvpSecret }));
  env.ctx.db.prepare("UPDATE guest_nodes SET state = 'ready', channel_id = ? WHERE id = ?").run(`0x${"cd".repeat(32)}`, node.id);
  return { env, ev, guest, payer, nodeId: node.id };
}

const lost = (ctx: Ctx, nodeId: string, secret: string) => reportChannel(ctx, apiRequest(`/api/guest-nodes/${nodeId}/channel`, { body: { state: "lost" }, secret }), nodeId);

describe("passkey salt backup", () => {
  it("keeps the first salt for a passkey, refuses a different one and finds it again", async () => {
    const { ctx } = makeTestEnv();
    await saveWalletSalt(ctx, apiRequest("/api/wallet-salts", { body: { credentialId: CRED, salt: SALT } }));
    await saveWalletSalt(ctx, apiRequest("/api/wallet-salts", { body: { credentialId: CRED, salt: SALT } }));
    expect((await httpError(() => saveWalletSalt(ctx, apiRequest("/api/wallet-salts", { body: { credentialId: CRED, salt: OTHER_SALT } })))).code).toBe("salt_exists");
    expect(getWalletSalt(ctx, apiRequest(`/api/wallet-salts/${CRED}`), CRED)).toEqual({ salt: SALT });
    expect((await httpError(() => getWalletSalt(ctx, apiRequest("/api/wallet-salts/x"), "AnotherCredential123"))).status).toBe(404);
    expect((await httpError(() => getWalletSalt(ctx, apiRequest("/api/wallet-salts/x"), "../bad"))).status).toBe(404);
    expect((await httpError(() => saveWalletSalt(ctx, apiRequest("/api/wallet-salts", { body: { credentialId: CRED, salt: "short" } })))).status).toBe(400);
  });

  it("tells a ticket whether its guest already has a wallet", async () => {
    const { env, ev, guest } = await walletWithChannel();
    const again = await rsvpAs(env.ctx, { slug: seedEvent(env, seedHost(env)).slug }, { email: guest.email });
    expect(buildTicket(env.ctx, again.rsvpId).walletOnFile).toBe(true);
    expect(buildTicket(env.ctx, (await rsvpAs(env.ctx, ev)).rsvpId).walletOnFile).toBe(false);
  });
});

describe("closing a restored wallet's lost channel", () => {
  it("closes the hub's channel with the connected node and marks the wallet as recovering", async () => {
    const { env, guest, payer, nodeId } = await walletWithChannel();
    const close = vi.fn(async () => undefined);
    const ctx = onTestnet(env.ctx, { listPeers: async () => [payer], listChannels: async () => [hubChannel(payer)], forceCloseChannel: close });
    const dto = await lost(ctx, nodeId, guest.rsvpSecret);
    expect(close).toHaveBeenCalledWith(`0x${"cd".repeat(32)}`);
    expect(dto).toMatchObject({ state: "closed", channelId: null, recoveringSince: expect.any(Number) });
    // Asking again never closes twice.
    await lost(ctx, nodeId, guest.rsvpSecret);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("refuses when the node is not connected to the hub, or a hold is live on the channel", async () => {
    const { env, guest, payer, nodeId } = await walletWithChannel();
    const close = vi.fn(async () => undefined);
    const away = onTestnet(env.ctx, { listPeers: async () => [], listChannels: async () => [hubChannel(payer)], forceCloseChannel: close });
    expect((await httpError(() => lost(away, nodeId, guest.rsvpSecret))).code).toBe("not_connected");
    const tlc = { id: "0x0", amount: "0x1", payment_hash: `0x${"11".repeat(32)}`, expiry: "0x1", status: { Outbound: "Committed" } };
    const busy = onTestnet(env.ctx, { listPeers: async () => [payer], listChannels: async () => [hubChannel(payer, { pending_tlcs: [tlc] as Channel["pending_tlcs"] })], forceCloseChannel: close });
    expect((await httpError(() => lost(busy, nodeId, guest.rsvpSecret))).code).toBe("hold_live");
    expect(close).not.toHaveBeenCalled();
  });

  it("refuses while Vowd records a live hold for the wallet", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const guest = await rsvpAs(env.ctx, ev);
    await lockAndHold(env, ev, guest);
    const nodeId = (env.ctx.db.prepare("SELECT guest_node_id FROM rsvps WHERE id = ?").get(guest.rsvpId) as { guest_node_id: string }).guest_node_id;
    expect((await httpError(() => lost(env.ctx, nodeId, guest.rsvpSecret))).code).toBe("hold_live");
  });
});

describe("watchtower payouts", () => {
  function chain(txs: TowerTx[], status: "committed" | "pending" = "committed") {
    const sent: { to: string; amount: bigint }[] = [];
    const c: TowerChain = {
      recentTxs: async () => txs,
      send: async (to, amount, record) => {
        sent.push({ to, amount });
        record({ txHash: `0x${"99".repeat(32)}`, rawTx: "0xraw" });
        return `0x${"99".repeat(32)}`;
      },
      txStatus: async () => status,
      resend: async () => undefined,
    };
    return { c, sent };
  }

  it("forwards a settlement of a guest channel to that guest's address, then lets the wallet reopen", async () => {
    const { env, payer, nodeId } = await walletWithChannel();
    env.ctx.db.prepare("UPDATE guest_nodes SET state = 'closed' WHERE id = ?").run(nodeId);
    env.ctx.db.prepare("INSERT INTO channel_recoveries (channel_id, guest_node_id, channel_outpoint, close_requested_at) VALUES ('c', ?, ?, 1)").run(nodeId, OUTPOINT);
    const ctx = onTestnet(env.ctx, { listChannels: async () => [hubChannel(payer, { state: { state_name: "Closed" } as Channel["state"] })] });
    const { c, sent } = chain([
      { txHash: "0xsettle", net: 300n * 100_000_000n, fundingOutpoints: [OUTPOINT] },
      { txHash: "0xfee", net: -1000n, fundingOutpoints: [] },
      { txHash: "0xdeposit", net: 200n * 100_000_000n, fundingOutpoints: [] },
      { txHash: "0xdust", net: 10n * 100_000_000n, fundingOutpoints: [OUTPOINT] },
    ]);
    await runWatchtowerPayouts(ctx, c);
    expect(sent).toEqual([{ to: TESTNET_ADDRESS, amount: 300n * 100_000_000n }]);
    const states = Object.fromEntries((ctx.db.prepare("SELECT settle_tx_hash, state FROM watchtower_payouts").all() as { settle_tx_hash: string; state: string }[]).map((r) => [r.settle_tx_hash, r.state]));
    expect(states).toEqual({ "0xsettle": "sent", "0xfee": "skipped", "0xdeposit": "skipped", "0xdust": "skipped" });
    // Confirmed on the next run: the wallet may open a new channel with its own money.
    await runWatchtowerPayouts(ctx, c);
    expect((ctx.db.prepare("SELECT state FROM watchtower_payouts WHERE settle_tx_hash = '0xsettle'").get() as { state: string }).state).toBe("confirmed");
    expect((ctx.db.prepare("SELECT state FROM guest_nodes WHERE id = ?").get(nodeId) as { state: string }).state).toBe("funded");
    expect((ctx.db.prepare("SELECT paid_out_at FROM channel_recoveries").get() as { paid_out_at: number | null }).paid_out_at).not.toBeNull();
    // Nothing is paid twice.
    await runWatchtowerPayouts(ctx, c);
    expect(sent).toHaveLength(1);
  });

  it("forwards a recovered channel's settlement though the hub no longer lists the closed channel", async () => {
    // As on testnet: the hub drops a closed channel from list_channels, so the recovery record names the guest.
    const { env, nodeId } = await walletWithChannel();
    env.ctx.db.prepare("UPDATE guest_nodes SET state = 'closed' WHERE id = ?").run(nodeId);
    env.ctx.db.prepare("INSERT INTO channel_recoveries (channel_id, guest_node_id, channel_outpoint, close_requested_at) VALUES ('c', ?, ?, 1)").run(nodeId, OUTPOINT);
    const listChannels = vi.fn(async () => [] as Channel[]);
    const ctx = onTestnet(env.ctx, { listChannels });
    const settle = { txHash: "0xsettle", net: 500n * 100_000_000n, fundingOutpoints: [OUTPOINT] };
    // A run before the record existed skipped it; it gets another look and is forwarded once.
    env.ctx.db
      .prepare("INSERT INTO watchtower_payouts (settle_tx_hash, amount_shannons, state, note, created_at, updated_at) VALUES ('0xsettle', '1', 'skipped', 'not a guest channel settlement', 1, 1)")
      .run();
    const { c, sent } = chain([settle]);
    await runWatchtowerPayouts(ctx, c);
    await runWatchtowerPayouts(ctx, c);
    expect(sent).toEqual([{ to: TESTNET_ADDRESS, amount: 500n * 100_000_000n }]);
    expect(ctx.db.prepare("SELECT state, guest_node_id, note FROM watchtower_payouts").get()).toEqual({ state: "confirmed", guest_node_id: nodeId, note: null });
    expect(listChannels).toHaveBeenCalledWith(undefined, { includeClosed: true });
  });

  it("matches a closed channel the hub still records, and refuses a settlement that traces to two guests", async () => {
    const { env, payer, nodeId } = await walletWithChannel();
    const other = `0x${"ef".repeat(32)}00000000`;
    const ctx = onTestnet(env.ctx, {
      listChannels: async () => [hubChannel(payer, { state: { state_name: "Closed" } as Channel["state"] }), hubChannel(payer, { channel_outpoint: other })],
    });
    const { c, sent } = chain([
      { txHash: "0xone", net: 100n * 100_000_000n, fundingOutpoints: [OUTPOINT] },
      { txHash: "0xtwo", net: 100n * 100_000_000n, fundingOutpoints: [OUTPOINT, other] },
    ]);
    await runWatchtowerPayouts(ctx, c);
    expect(sent).toHaveLength(1);
    const rows = Object.fromEntries((ctx.db.prepare("SELECT settle_tx_hash, state, guest_node_id FROM watchtower_payouts").all() as { settle_tx_hash: string; state: string; guest_node_id: string | null }[]).map((r) => [r.settle_tx_hash, [r.state, r.guest_node_id]]));
    expect(rows).toEqual({ "0xone": ["sent", nodeId], "0xtwo": ["skipped", null] });
  });

  it("does nothing where the watchtower's key is not configured", async () => {
    const { ctx } = makeTestEnv();
    expect((await runWatchtowerPayouts(ctx, null)).examined).toBe(0);
  });
});
