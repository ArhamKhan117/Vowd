// Badges on Sorus: the switch and its testnet-only guard, one kind per event when the switch
// changes, and nothing recorded when the shared cell was taken. The chain here is a stub: the real
// scripts run only on a node.
import { ccc } from "@ckb-ccc/core";
import type { Sorus } from "ckb-sorus";
import { describe, expect, it } from "vitest";
import { createSorusBadgeChain, isSorusId } from "@/lib/server/ckb/sorus-badge-chain";
import type { TreasuryChainAccess } from "@/lib/server/ckb/treasury";
import { loadConfig } from "@/lib/server/config";
import { randomId } from "@/lib/server/crypto";
import type { EventRow } from "@/lib/server/db/rows";
import { runBadges, type BadgeChain, type SporeSpec } from "@/lib/server/jobs/badges";
import { badgeDto, getBadgeByRsvp, publicBadges, requestBadge } from "@/lib/server/services/badges";
import { makeTestEnv, seedEvent, seedHost, seedRsvp, testConfigEnv, type TestEnv } from "../helpers/ctx";

const ADDRESS = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqwrpy7nzaeg0azv6eadxg8rlpzgda65l8gf5qgp4";
const OWNER = `0x${"11".repeat(32)}`;
const hash = (n: number): ccc.Hex => ccc.hexFrom(ccc.numBeToBytes(n, 32));

interface Collection {
  id: string;
  name: string;
  bound: boolean;
  issued: number;
}

/** A shared cell: collections by id, and the transactions a node took. */
function stubSorus() {
  const collections = new Map<string, Collection>();
  const sent = new Set<string>();
  const state = { taken: false, busyChecks: 0 };
  let n = 0;
  const txWithInput = () => ccc.Transaction.from({ inputs: [{ previousOutput: { txHash: hash(++n), index: 0 } }] });
  const client = new ccc.ClientPublicTestnet({ url: "http://127.0.0.1:9" });
  Object.assign(client, {
    getCellLiveNoCache: async () => (state.taken ? (state.busyChecks++, undefined) : {}),
    getTransactionNoCache: async (h: string) => (sent.has(h) ? { status: "committed" } : undefined),
    sendTransaction: async (tx: ccc.Transaction) => (sent.add(tx.hash()), tx.hash()),
  });
  const signer = { signTransaction: async (tx: ccc.Transaction) => tx } as unknown as ccc.Signer;
  const sorus = {
    owner: async () => OWNER,
    collection: async (id: string) => collections.get(id) ?? null,
    badge: async (id: string, number: number) => (number <= (collections.get(id)?.issued ?? 0) ? { state: "live", owner: OWNER } : null),
    create: (_: ccc.Signer, o: { name: string; bound: boolean; salt: string }) => ({
      build: async () => {
        const id = ccc.hashCkb(ccc.bytesFrom(o.salt, "utf8"));
        collections.set(id, { id, name: o.name, bound: o.bound, issued: 0 });
        return { collection: id, tx: txWithInput(), fee: 7n, toll: 0n };
      },
    }),
    act: (_: ccc.Signer, make: (s: unknown) => Promise<{ acts: { fields: Uint8Array; changes: unknown[] }[] }>) => ({
      build: async () => {
        // The plan needs only what an issue reads of a collection.
        const { acts } = await make({
          collection: (id: string) => {
            const c = collections.get(id);
            if (!c) throw new Error(`no collection ${id}`);
            return { ...event(id), issued: c.issued };
          },
        });
        // An issue names its collection after its first byte, and changes that and one entry per badge.
        for (const act of acts) collections.get(ccc.hexFrom(act.fields.slice(1, 33)))!.issued += act.changes.length - 1;
        return { tx: txWithInput(), fee: 7n, toll: 0n };
      },
    }),
  } as unknown as Sorus;
  const treasury: TreasuryChainAccess = { exclusive: (fn) => fn({ client, signer }) };
  return { collections, sent, state, treasury, open: () => sorus };
}

/** A collection as the SDK reads it from the shared cell. */
function event(id: string) {
  const zero = new Uint8Array(32);
  return {
    id: ccc.bytesFrom(id), organizer: zero, issuer: zero, from: zero, max: 100_000, issued: 0, meta: zero, gone: zero,
    terms: { open: false, bound: true, revocable: false, recoverable: false, mutable: false, royalty: 0, price: 0n, currency: zero, dnaRoot: zero },
  };
}

/** Spores, committed as soon as they are sent. `sent` is the node both kinds share. */
function stubSpore(sent = new Set<string>()) {
  const minted: string[] = [];
  let n = 1000;
  const built = () => {
    const txHash = hash(++n);
    sent.add(txHash);
    return { txHash, rawTx: ccc.hexFrom(ccc.Transaction.default().toBytes()), feeShannons: 1n };
  };
  const chain: BadgeChain = {
    network: "testnet",
    createClusters: async (specs, record) => record({ ...built(), clusters: specs.map(() => ({ id: hash(++n), typeHash: hash(++n), capacity: 5n })) }),
    mintSpores: async (specs, record) => {
      minted.push(...specs.map((s) => s.key));
      record({ ...built(), spores: specs.map(() => ({ id: hash(++n), capacity: 5n })) });
    },
    resend: async () => {},
    txStatus: async () => "committed",
    inputsLive: async () => true,
    findSpore: async () => ({ address: ADDRESS, capacity: 5n }),
    findCluster: async () => true,
  };
  return { chain, minted };
}

function setup() {
  const env = makeTestEnv();
  env.ctx = { ...env.ctx, config: loadConfig(testConfigEnv({ FIBER_MODE: "testnet" })) };
  const host = seedHost(env, { name: "Fiber Club" });
  return { env, host, ev: seedEvent(env, host, { title: "Fiber onboarding 👩‍💻" }) };
}

function ask(env: TestEnv, ev: EventRow) {
  const node = randomId();
  const now = env.clock.now();
  env.ctx.db
    .prepare("INSERT INTO guest_nodes (id, node_pubkey, ckb_address, state, created_at, updated_at) VALUES (?, ?, ?, 'ready', ?, ?)")
    .run(node, `02${randomId(16)}`, ADDRESS, now, now);
  const rsvp = seedRsvp(env, ev, { state: "checked_in", guest_node_id: node });
  requestBadge(env.ctx, new Request(`http://localhost/api/rsvps/${rsvp.id}/badge`, { method: "POST", headers: { "x-vowd-rsvp-secret": "secret" } }), rsvp.id);
  env.clock.advance(1);
  return rsvp;
}

async function run(env: TestEnv, chain: BadgeChain, times = 1) {
  for (let i = 0; i < times; i++) await runBadges(env.ctx, { chain, simulated: false });
}

describe("the switch", () => {
  it("is spore unless asked, and sorus never starts on mainnet", () => {
    expect(loadConfig(testConfigEnv({ FIBER_MODE: "testnet" })).VOWD_BADGE_KIND).toBe("spore");
    expect(loadConfig(testConfigEnv({ FIBER_MODE: "testnet", VOWD_BADGE_KIND: "sorus" })).VOWD_BADGE_KIND).toBe("sorus");
    expect(() => loadConfig(testConfigEnv({ FIBER_MODE: "mainnet", VOWD_HOST_ALLOWLIST: "team@example.org", VOWD_BADGE_KIND: "sorus" }))).toThrow(/VOWD_BADGE_KIND=sorus is for testnet only/);
    expect(() => createSorusBadgeChain({ ...stubSorus(), network: "mainnet", spore: stubSpore().chain, createWith: "sorus" })).toThrow(/testnet only/);
  });
});

describe("badges on Sorus", () => {
  it("makes a collection whose badges stay with their owner, and badges that lock nothing", async () => {
    const { env, ev } = setup();
    const s = stubSorus();
    const chain = createSorusBadgeChain({ ...s, network: "testnet", spore: stubSpore().chain, createWith: "sorus" });
    const [a, b] = [ask(env, ev), ask(env, ev)];
    await run(env, chain, 4);
    const [first, second] = [getBadgeByRsvp(env.ctx, a.id)!, getBadgeByRsvp(env.ctx, b.id)!];
    expect([first.state, second.state]).toEqual(["minted", "minted"]);
    const [collection] = [...s.collections.values()];
    expect(collection).toMatchObject({ bound: true, name: "Vowd attendance: Fiber onboarding 👩💻" });
    expect(first.spore_id).toBe(`sorus:${collection!.id}:1`);
    expect(second.spore_id).toBe(`sorus:${collection!.id}:2`);
    expect(first.capacity_shannons).toBe("0");
    // The explorer has no page for them; the transaction still has one.
    expect(badgeDto(env.ctx, a, ev)).toMatchObject({ state: "minted", explorerUrl: null, txUrl: expect.stringContaining("/transaction/") });
    expect(publicBadges(env.ctx, ev)).toMatchObject({ collectionUrl: null, items: [{ explorerUrl: null }, { explorerUrl: null }] });
  });

  it("an event keeps its kind when the switch changes, both ways", async () => {
    const { env, host, ev } = setup();
    const s = stubSorus();
    const spore = stubSpore(s.sent);
    const chainWith = (createWith: "spore" | "sorus") => createSorusBadgeChain({ ...s, network: "testnet", spore: spore.chain, createWith });
    const other = seedEvent(env, host, { title: "Second meetup" });
    ask(env, ev);
    await run(env, chainWith("spore"), 4);
    ask(env, other);
    await run(env, chainWith("sorus"), 4);
    // Now a mixed queue, whatever the switch says.
    const late = [ask(env, ev), ask(env, other), ask(env, ev)];
    await run(env, chainWith("spore"), 8);
    const badges = late.map((r) => getBadgeByRsvp(env.ctx, r.id)!);
    expect(badges.map((b) => b.state)).toEqual(["minted", "minted", "minted"]);
    expect(badges.map((b) => isSorusId(b.spore_id!))).toEqual([false, true, false]);
    expect(spore.minted).toHaveLength(3);
    expect([...s.collections.values()].map((c) => c.name)).toEqual(["Vowd attendance: Second meetup"]);
  });

  it("records nothing when somebody else took the shared cell, and costs the badge no attempt", async () => {
    const { env, ev } = setup();
    const s = stubSorus();
    const chain = createSorusBadgeChain({ ...s, network: "testnet", spore: stubSpore().chain, createWith: "sorus" });
    const rsvp = ask(env, ev);
    s.state.taken = true;
    await run(env, chain, 6);
    expect(s.state.busyChecks).toBeGreaterThan(0);
    expect(env.ctx.db.prepare("SELECT COUNT(*) AS n FROM badge_txs").get()).toEqual({ n: 0 });
    expect(getBadgeByRsvp(env.ctx, rsvp.id)).toMatchObject({ state: "requested", attempts: 0 });
    s.state.taken = false;
    await run(env, chain, 4);
    expect(getBadgeByRsvp(env.ctx, rsvp.id)?.state).toBe("minted");
  });

  it("refuses an address of the other network before anything is built", async () => {
    const s = stubSorus();
    const chain = createSorusBadgeChain({ ...s, network: "testnet", spore: stubSpore().chain, createWith: "sorus" });
    const spec: SporeSpec = { key: "b1", clusterId: `sorus:${hash(1)}`, toAddress: "not an address", contentType: "application/json", content: "{}" };
    await expect(chain.mintSpores([spec], () => expect.unreachable())).rejects.toMatchObject({ keys: ["b1"] });
  });
});
