import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { WatchtowerGateway, ownerOf } from "@/lib/server/watchtower/gateway";

const A = "a".repeat(48);
const B = "b".repeat(48);
const CH = `0x${"1".repeat(64)}`;
const CH2 = `0x${"2".repeat(64)}`;
const FAKE = `0x${"f".repeat(64)}`;
const PH = `0x${"3".repeat(64)}`;

function setup(opts: { limits?: ConstructorParameters<typeof WatchtowerGateway>[0]["limits"] } = {}) {
  const forwarded: { method: string; params: unknown[] }[] = [];
  let t = 1_000_000;
  const gw = new WatchtowerGateway({
    db: new Database(":memory:"),
    upstream: async (body) => {
      forwarded.push({ method: body.method, params: body.params });
      return { result: null };
    },
    isHubChannel: async (id) => id === CH || id === CH2,
    now: () => t,
    limits: opts.limits,
  });
  const call = async (token: string, method: string, params: unknown, id = 7) => JSON.parse(await gw.session(token).handle(JSON.stringify({ jsonrpc: "2.0", id, method, params: [params] }))) as { id: unknown; result?: unknown; error?: { code: number; message: string } };
  return { gw, forwarded, call, advance: (ms: number) => (t += ms) };
}

describe("watchtower gateway", () => {
  it("forwards a guest's own channel and its updates, and answers with the caller's id", async () => {
    const { gw, forwarded, call } = setup();
    expect(await call(A, "create_watch_channel", { channel_id: CH, settlement_data: {} }, 41)).toEqual({ jsonrpc: "2.0", id: 41, result: null });
    expect((await call(A, "update_revocation", { channel_id: CH })).error).toBeUndefined();
    expect((await call(A, "update_local_settlement", { channel_id: CH })).error).toBeUndefined();
    expect(forwarded.map((f) => f.method)).toEqual(["create_watch_channel", "update_revocation", "update_local_settlement"]);
    expect(gw.stats()).toEqual({ channels: 1, wallets: 1 });
    expect((await call(A, "remove_watch_channel", { channel_id: CH })).error).toBeUndefined();
    expect(gw.stats()).toEqual({ channels: 0, wallets: 0 });
  });

  it("refuses another wallet's calls for a channel it does not own, and forwards nothing", async () => {
    const { forwarded, call } = setup();
    await call(A, "create_watch_channel", { channel_id: CH });
    for (const m of ["create_watch_channel", "update_revocation", "update_pending_remote_settlement", "update_local_settlement", "remove_watch_channel"]) {
      expect((await call(B, m, { channel_id: CH })).error, m).toMatchObject({ message: "not yours" });
    }
    expect(forwarded).toHaveLength(1);
  });

  it("only watches channels Vowd's hub has, and never updates an unknown channel", async () => {
    const { forwarded, call } = setup();
    expect((await call(A, "create_watch_channel", { channel_id: FAKE })).error).toMatchObject({ message: "not a channel with Vowd's hub" });
    expect((await call(A, "update_revocation", { channel_id: CH })).error).toMatchObject({ message: "channel is not watched" });
    expect(forwarded).toHaveLength(0);
  });

  it("binds preimages to their wallet, and takes them only from a wallet with a watched channel", async () => {
    const { forwarded, call } = setup();
    expect((await call(A, "create_preimage", { payment_hash: PH, preimage: `0x${"9".repeat(64)}` })).error).toMatchObject({ message: "no watched channel for this wallet" });
    await call(A, "create_watch_channel", { channel_id: CH });
    forwarded.length = 0;
    expect((await call(A, "create_preimage", { payment_hash: PH, preimage: `0x${"9".repeat(64)}` })).error).toBeUndefined();
    expect((await call(B, "remove_preimage", { payment_hash: PH })).error).toMatchObject({ message: "not yours" });
    expect((await call(B, "remove_preimage", { payment_hash: `0x${"4".repeat(64)}` })).error).toMatchObject({ message: "not yours" });
    expect((await call(A, "remove_preimage", { payment_hash: PH })).error).toBeUndefined();
    expect(forwarded.map((f) => f.method)).toEqual(["create_preimage", "remove_preimage"]);
  });

  it("refuses other methods, batches, bad input, too many channels and too many calls", async () => {
    const { gw, forwarded, call, advance } = setup({ limits: { maxChannelsPerToken: 1, callsPerMinute: 3 } });
    expect((await call(A, "send_payment", {})).error).toMatchObject({ code: -32601 });
    const s = gw.session(A);
    expect(JSON.parse(await s.handle("[]")).error).toMatchObject({ code: -32600 });
    expect(JSON.parse(await s.handle("{nope")).error).toMatchObject({ code: -32700 });
    expect((await call(A, "update_revocation", { channel_id: "0x12" })).error).toMatchObject({ code: -32602 });
    await call(A, "create_watch_channel", { channel_id: CH });
    expect((await call(A, "create_watch_channel", { channel_id: CH2 })).error).toMatchObject({ message: "too many channels for this wallet" });
    const limited = gw.session(B);
    const r = [];
    for (let i = 0; i < 4; i++) r.push(JSON.parse(await limited.handle(JSON.stringify({ jsonrpc: "2.0", id: i, method: "update_revocation", params: [{ channel_id: CH2 }] }))));
    expect(r[3].error).toMatchObject({ message: "rate limited" });
    advance(60_000);
    expect(JSON.parse(await limited.handle(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "update_revocation", params: [{ channel_id: CH2 }] }))).error).toMatchObject({ message: "channel is not watched" });
    expect(forwarded.map((f) => f.method)).toEqual(["create_watch_channel"]);
    expect(() => gw.session("short")).toThrow();
  });

  it("passes the watchtower's own errors through and records nothing on failure", async () => {
    const db = new Database(":memory:");
    const gw = new WatchtowerGateway({ db, upstream: async () => ({ error: { code: -1, message: "boom" } }), isHubChannel: async () => true });
    const reply = JSON.parse(await gw.session(A).handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "create_watch_channel", params: [{ channel_id: CH }] })));
    expect(reply.error).toEqual({ code: -1, message: "boom" });
    expect(gw.stats().channels).toBe(0);
  });

  it("lets only one of two wallets racing for the same channel claim it", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const forwarded: string[] = [];
    const gw = new WatchtowerGateway({
      db: new Database(":memory:"),
      upstream: async (body) => {
        forwarded.push(body.method);
        return { result: null };
      },
      isHubChannel: async () => {
        await gate;
        return true;
      },
    });
    const msg = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "create_watch_channel", params: [{ channel_id: CH }] });
    const both = Promise.all([gw.session(A).handle(msg), gw.session(B).handle(msg)]);
    release();
    const [ra, rb] = (await both).map((r) => JSON.parse(r) as { error?: { message: string } });
    expect([ra!.error?.message, rb!.error?.message].filter(Boolean)).toEqual(["not yours"]);
    expect(forwarded).toEqual(["create_watch_channel"]);
    expect(gw.stats()).toEqual({ channels: 1, wallets: 1 });
  });

  it("gives a claim back when the watchtower refuses it", async () => {
    let fail = true;
    const gw = new WatchtowerGateway({ db: new Database(":memory:"), upstream: async () => (fail ? { error: { code: -1, message: "down" } } : { result: null }), isHubChannel: async () => true });
    const msg = (method: string, p: object) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: [p] });
    expect(JSON.parse(await gw.session(A).handle(msg("create_watch_channel", { channel_id: CH }))).error.message).toBe("down");
    // The failed claim is gone, so the wallet whose channel it really is can still register it.
    fail = false;
    expect(JSON.parse(await gw.session(B).handle(msg("create_watch_channel", { channel_id: CH }))).error).toBeUndefined();
    fail = true;
    expect(JSON.parse(await gw.session(B).handle(msg("create_preimage", { payment_hash: PH }))).error.message).toBe("down");
    expect(gw.expiredPreimages(Number.MAX_SAFE_INTEGER)).toEqual([]);
  });

  it("caps watches and preimages across all wallets", async () => {
    const { call } = setup({ limits: { maxChannelsTotal: 1, maxPreimagesTotal: 1 } });
    await call(A, "create_watch_channel", { channel_id: CH });
    expect((await call(B, "create_watch_channel", { channel_id: CH2 })).error).toMatchObject({ message: "watchtower is full" });
    await call(A, "create_preimage", { payment_hash: PH });
    expect((await call(A, "create_preimage", { payment_hash: `0x${"4".repeat(64)}` })).error).toMatchObject({ message: "watchtower is full" });
  });

  it("lists a wallet's own watched channels and drops expired preimages at the watchtower too", async () => {
    const { gw, forwarded, call, advance } = setup();
    await call(A, "create_watch_channel", { channel_id: CH });
    await call(A, "create_preimage", { payment_hash: PH });
    expect(gw.watchedChannels(ownerOf(A))).toEqual([CH]);
    expect(gw.watchedChannels(ownerOf(B))).toEqual([]);
    advance(10);
    expect(gw.expiredPreimages(1_000_000)).toEqual([]);
    const old = gw.expiredPreimages(1_000_005);
    expect(old).toEqual([PH]);
    await gw.dropPreimage(PH);
    expect(forwarded.at(-1)).toEqual({ method: "remove_preimage", params: [{ payment_hash: PH }] });
    expect(gw.expiredPreimages(Number.MAX_SAFE_INTEGER)).toEqual([]);
  });
});
