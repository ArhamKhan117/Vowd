// Attendance badges: opt-in, only for checked-in guests, budgets, batching, and no double mint
// across crashes. The chain is a fake with a pool, blocks and spendable treasury cells, so the
// minter's crash-safety rules (record before broadcast, rebroadcast the same bytes, rebuild only
// once a transaction can never commit) are exercised against something that behaves like CKB.
import { describe, expect, it } from "vitest";
import { loadConfig } from "@/lib/server/config";
import type { Ctx } from "@/lib/server/context";
import { randomId } from "@/lib/server/crypto";
import type { EventRow, HostRow, RsvpRow } from "@/lib/server/db/rows";
import { HttpError } from "@/lib/server/http";
import {
  BadBadgeAddressError,
  BADGE_BATCH_MAX,
  MAX_BADGE_ATTEMPTS,
  MAX_SENDS,
  RESEND_AFTER_MS,
  TREASURY_BUSY,
  runBadges,
  type BadgeChain,
  type BuiltBadgeTx,
  type ChainTxStatus,
  type ClusterSpec,
  type SporeSpec,
} from "@/lib/server/jobs/badges";
import { attendanceLog } from "@/lib/server/services/attendance-log";
import {
  BADGE_CAPACITY_ESTIMATE,
  CLUSTER_CAPACITY_ESTIMATE,
  badgeSpend,
  badgesEnabled,
  clusterContent,
  getBadgeByRsvp,
  requestBadge,
  setOfferBadges,
  sporeContent,
} from "@/lib/server/services/badges";
import { getHold, recordCheckin } from "@/lib/server/services/holds";
import { buildTicket, ticketFingerprint } from "@/lib/server/services/tickets";
import { heldGuest } from "../api/host/helpers";
import { makeTestEnv, seedEvent, seedHost, seedRsvp, testConfigEnv, type TestEnv } from "../helpers/ctx";

const GUEST_ADDRESS = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqwrpy7nzaeg0azv6eadxg8rlpzgda65l8gf5qgp4";

// ---------- a fake CKB with a pool ----------

interface FakeTx {
  hash: string;
  kind: "clusters" | "spores";
  inputs: string[];
  change: string;
  outs: { id: string; address?: string }[];
}

class FakeChain implements BadgeChain {
  network = "testnet" as const;
  /** Live (committed, unspent) treasury cells. */
  live = new Set<string>(["cell-0"]);
  pool = new Map<string, FakeTx>();
  committed = new Map<string, FakeTx>();
  spores = new Map<string, { address: string; capacity: bigint }>();
  clusters = new Set<string>();
  /** Every transaction signed, by hash. */
  signed = new Map<string, FakeTx>();
  /** Throw from the next broadcast, before it reaches the pool ("before") or after ("after"). */
  crash: "before" | "after" | null = null;
  /** The node silently drops the next broadcast (accepted, then evicted). */
  dropNext = false;
  /** The node refuses every broadcast (a script error), inputs stay live. */
  refuse = false;
  private n = 0;

  private pickInput(): string {
    const spentInPool = new Set([...this.pool.values()].flatMap((t) => t.inputs));
    const free = [...this.live].find((c) => !spentInPool.has(c));
    // Like ccc's cache: chain on the change of a pending transaction of ours.
    const pending = [...this.pool.values()].map((t) => t.change).find((c) => !spentInPool.has(c));
    const pick = free ?? pending;
    if (!pick) throw new Error("Insufficient CKB");
    return pick;
  }

  private build(kind: FakeTx["kind"], outs: { address?: string }[]): FakeTx {
    const hash = `0x${(++this.n).toString(16).padStart(64, "0")}`;
    const t: FakeTx = { hash, kind, inputs: [this.pickInput()], change: `change-${hash}`, outs: outs.map((o, i) => ({ id: `0x${hash.slice(-8)}${String(i).padStart(56, "0")}`, ...o })) };
    this.signed.set(hash, t);
    return t;
  }

  private broadcast(t: FakeTx): void {
    if (this.crash === "before") {
      this.crash = null;
      throw new Error("process died before the broadcast");
    }
    if (this.committed.has(t.hash) || this.pool.has(t.hash)) return;
    if (this.refuse) throw new Error("ValidationFailure: script error");
    const spentInPool = new Set([...this.pool.values()].flatMap((p) => p.inputs));
    const poolChanges = new Set([...this.pool.values()].map((p) => p.change));
    for (const i of t.inputs) {
      if ((!this.live.has(i) && !poolChanges.has(i)) || spentInPool.has(i)) throw new Error(`TransactionFailedToResolve: Dead(OutPoint(${i}))`);
    }
    if (this.dropNext) {
      this.dropNext = false;
    } else {
      this.pool.set(t.hash, t);
    }
    if (this.crash === "after") {
      this.crash = null;
      throw new Error("process died after the broadcast");
    }
  }

  /** Mines everything in the pool, in order. */
  mine(): void {
    for (const t of [...this.pool.values()]) {
      for (const i of t.inputs) this.live.delete(i);
      this.live.add(t.change);
      for (const o of t.outs) {
        if (t.kind === "spores") this.spores.set(o.id, { address: o.address!, capacity: 252n * 100_000_000n });
        else this.clusters.add(o.id);
      }
      this.committed.set(t.hash, t);
      this.pool.delete(t.hash);
    }
  }

  /** Another process (an operator script, a gift) spends a treasury cell. */
  spendElsewhere(cell: string): void {
    this.live.delete(cell);
    this.live.add(`other-${randomId(4)}`);
  }

  record<T extends object>(t: FakeTx, extra: T): BuiltBadgeTx & T {
    return { txHash: t.hash, rawTx: JSON.stringify(t), feeShannons: 1000n, ...extra };
  }

  async createClusters(specs: ClusterSpec[], record: Parameters<BadgeChain["createClusters"]>[1]): Promise<void> {
    const t = this.build("clusters", specs.map(() => ({})));
    record(this.record(t, { clusters: t.outs.map((o) => ({ id: o.id, typeHash: `0xtype${o.id.slice(2, 10)}`, capacity: 300n * 100_000_000n })) }));
    this.broadcast(t);
  }

  async mintSpores(specs: SporeSpec[], record: Parameters<BadgeChain["mintSpores"]>[1]): Promise<void> {
    const bad = specs.filter((sp) => !/^ckt1[02-9ac-hj-np-z]{40,}$/.test(sp.toAddress)).map((sp) => sp.key);
    if (bad.length > 0) throw new BadBadgeAddressError(bad);
    const t = this.build("spores", specs.map((s) => ({ address: s.toAddress })));
    record(this.record(t, { spores: t.outs.map((o) => ({ id: o.id, capacity: 252n * 100_000_000n })) }));
    this.broadcast(t);
  }

  async resend(rawTx: string): Promise<void> {
    this.broadcast(JSON.parse(rawTx) as FakeTx);
  }

  async txStatus(txHash: string): Promise<ChainTxStatus> {
    if (this.committed.has(txHash)) return "committed";
    if (this.pool.has(txHash)) return "pending";
    return "unknown";
  }

  async inputsLive(rawTx: string): Promise<boolean> {
    const t = JSON.parse(rawTx) as FakeTx;
    const spentInPool = new Set([...this.pool.values()].flatMap((p) => p.inputs));
    const poolChanges = new Set([...this.pool.values()].map((p) => p.change));
    return t.inputs.every((i) => (this.live.has(i) || poolChanges.has(i)) && !spentInPool.has(i));
  }

  async findSpore(id: string) {
    return this.spores.get(id) ?? null;
  }

  async findCluster(id: string) {
    return this.clusters.has(id);
  }

  /** Spores on chain at an address. */
  sporesAt(address: string): number {
    return [...this.spores.values()].filter((s) => s.address === address).length;
  }
}

// ---------- fixtures ----------

interface Env extends TestEnv {
  host: HostRow;
  ev: EventRow;
}

function testnetCtx(env: TestEnv, extra: Record<string, string> = {}): Ctx {
  // Same database, a testnet configuration: real addresses and explorer links.
  const config = loadConfig(testConfigEnv({ FIBER_MODE: "testnet", ...extra }));
  return { ...env.ctx, config };
}

function setup(extra: Record<string, string> = {}): Env {
  const env = makeTestEnv();
  env.ctx = testnetCtx(env, extra);
  const host = seedHost(env, { name: "Fiber Club" });
  const ev = seedEvent(env, host, { title: "Fiber onboarding" });
  return { ...env, host, ev };
}

function guestReq(rsvpId: string): Request {
  return new Request(`http://localhost/api/rsvps/${rsvpId}/badge`, { method: "POST", headers: { "x-vowd-rsvp-secret": "secret" } });
}

function attendee(env: Env, state: RsvpRow["state"] = "checked_in", address = GUEST_ADDRESS, ev: EventRow = env.ev): RsvpRow {
  const now = env.clock.now();
  const nodeId = randomId();
  env.ctx.db
    .prepare("INSERT INTO guest_nodes (id, node_pubkey, ckb_address, state, created_at, updated_at) VALUES (?, ?, ?, 'ready', ?, ?)")
    .run(nodeId, `02${randomId(16)}`, address, now, now);
  return seedRsvp(env, ev, { state, guest_node_id: nodeId });
}

function refusedWith(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof HttpError) return err.code;
    throw err;
  }
  throw new Error("expected a refusal");
}

function badgeState(env: Env, rsvpId: string): string | undefined {
  return getBadgeByRsvp(env.ctx, rsvpId)?.state;
}

async function tick(env: Env, chain: BadgeChain): Promise<void> {
  await runBadges(env.ctx, { chain, simulated: false });
}

/** Cluster built, mined, badges built, mined. */
async function mintAll(env: Env, chain: FakeChain): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await tick(env, chain);
    chain.mine();
  }
  await tick(env, chain);
}

// ---------- tests ----------

describe("attendance badges: who may collect", () => {
  it("mints nothing without the guest's tap; the ticket offers it", async () => {
    const env = setup();
    const chain = new FakeChain();
    const r = attendee(env);
    await mintAll(env, chain);
    expect(chain.signed.size).toBe(0);
    expect(buildTicket(env.ctx, r.id).badge?.state).toBe("available");
  });

  it("only checked-in guests (on time or admitted late) may collect", () => {
    const env = setup();
    for (const state of ["held", "reserved", "released", "kept", "returned", "waitlisted", "cancelled"] as const) {
      const r = attendee(env, state);
      expect(refusedWith(() => requestBadge(env.ctx, guestReq(r.id), r.id))).toBe("not_attended");
      expect(buildTicket(env.ctx, r.id).badge ?? null).toBeNull();
    }
    const onTime = attendee(env, "checked_in");
    expect(requestBadge(env.ctx, guestReq(onTime.id), onTime.id).state).toBe("requested");
    const late = attendee(env, "admitted_late");
    expect(requestBadge(env.ctx, guestReq(late.id), late.id).state).toBe("requested");
  });

  it("a real check-in qualifies, and collecting a badge never touches the hold", async () => {
    const env = setup();
    // The hold flow runs on the simulator config; badges use the testnet one on the same database.
    const simCtx = { ...env.ctx, config: loadConfig(testConfigEnv()) };
    const g = await heldGuest({ ...env, ctx: simCtx }, env.ev);
    expect(refusedWith(() => requestBadge(env.ctx, guestReq(g.rsvp.id), g.rsvp.id))).toBe("not_attended");
    const res = recordCheckin(simCtx, { rsvpId: g.rsvp.id, method: "door_scan" }, "system");
    expect(res.ok).toBe(true);
    const nodeId = randomId();
    env.ctx.db
      .prepare("INSERT INTO guest_nodes (id, node_pubkey, ckb_address, state, created_at, updated_at) VALUES (?, ?, ?, 'ready', 0, 0)")
      .run(nodeId, `02${randomId(16)}`, GUEST_ADDRESS);
    env.ctx.db.prepare("UPDATE rsvps SET guest_node_id = ? WHERE id = ?").run(nodeId, g.rsvp.id);
    const before = getHold(env.ctx, g.holdId)!.state;
    requestBadge(env.ctx, guestReq(g.rsvp.id), g.rsvp.id);
    const chain = new FakeChain();
    await mintAll(env, chain);
    expect(badgeState(env, g.rsvp.id)).toBe("minted");
    expect(getHold(env.ctx, g.holdId)!.state).toBe(before);
    expect(["settle_requested", "settled"]).not.toContain(getHold(env.ctx, g.holdId)!.state);
  });

  it("one badge per RSVP: a second tap returns the same badge", () => {
    const env = setup();
    const r = attendee(env);
    const a = requestBadge(env.ctx, guestReq(r.id), r.id);
    const b = requestBadge(env.ctx, guestReq(r.id), r.id);
    expect(b.id).toBe(a.id);
    expect((env.ctx.db.prepare("SELECT COUNT(*) AS n FROM badges").get() as { n: number }).n).toBe(1);
  });

  it("needs the secret, a wallet on this network, the host's option and the site switch", () => {
    const env = setup();
    const r = attendee(env);
    const wrong = new Request("http://localhost/x", { method: "POST", headers: { "x-vowd-rsvp-secret": "nope" } });
    expect(refusedWith(() => requestBadge(env.ctx, wrong, r.id))).toBe("not_found");

    const mainnetWallet = attendee(env, "checked_in", "ckb1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqwrpy7nzaeg0azv6eadxg8rlpzgda65l8gf5qgp4");
    expect(refusedWith(() => requestBadge(env.ctx, guestReq(mainnetWallet.id), mainnetWallet.id))).toBe("no_wallet");
    const noWallet = seedRsvp(env, env.ev, { state: "checked_in" });
    expect(refusedWith(() => requestBadge(env.ctx, guestReq(noWallet.id), noWallet.id))).toBe("no_wallet");
    expect(buildTicket(env.ctx, noWallet.id).badge?.state).toBe("unavailable");

    setOfferBadges(env.ctx, env.ev.id, false);
    expect(refusedWith(() => requestBadge(env.ctx, guestReq(r.id), r.id))).toBe("badges_off");
    expect(buildTicket(env.ctx, r.id).badge ?? null).toBeNull();
    setOfferBadges(env.ctx, env.ev.id, true);

    const off = { ...env.ctx, config: loadConfig(testConfigEnv({ FIBER_MODE: "testnet", VOWD_BADGES: "off" })) };
    expect(refusedWith(() => requestBadge(off, guestReq(r.id), r.id))).toBe("badges_off");
    expect(buildTicket(off, r.id).badge ?? null).toBeNull();
  });

  it("are off on mainnet unless switched on", () => {
    expect(badgesEnabled({ FIBER_MODE: "mainnet", VOWD_BADGES: undefined })).toBe(false);
    expect(badgesEnabled({ FIBER_MODE: "mainnet", VOWD_BADGES: "on" })).toBe(true);
    expect(badgesEnabled({ FIBER_MODE: "testnet", VOWD_BADGES: undefined })).toBe(true);
    expect(badgesEnabled({ FIBER_MODE: "sim", VOWD_BADGES: undefined })).toBe(true);
    expect(badgesEnabled({ FIBER_MODE: "testnet", VOWD_BADGES: "off" })).toBe(false);
  });
});

describe("attendance badges: budgets", () => {
  it("refuses past the daily budget, then allows again a day later", () => {
    const env = setup({ BADGES_PER_DAY: "2" });
    const [a, b, c] = [attendee(env), attendee(env), attendee(env)];
    requestBadge(env.ctx, guestReq(a.id), a.id);
    requestBadge(env.ctx, guestReq(b.id), b.id);
    expect(refusedWith(() => requestBadge(env.ctx, guestReq(c.id), c.id))).toBe("badge_limit");
    expect(buildTicket(env.ctx, c.id).badge?.state).toBe("unavailable");
    env.clock.advance(24 * 3_600_000 + 1);
    expect(requestBadge(env.ctx, guestReq(c.id), c.id).state).toBe("requested");
  });

  it("refuses past the per-event budget, other events unaffected", () => {
    const env = setup({ BADGES_PER_EVENT: "1" });
    const [a, b] = [attendee(env), attendee(env)];
    requestBadge(env.ctx, guestReq(a.id), a.id);
    expect(refusedWith(() => requestBadge(env.ctx, guestReq(b.id), b.id))).toBe("badge_limit");
    const other = seedEvent(env, env.host);
    const c = attendee(env, "checked_in", GUEST_ADDRESS, other);
    expect(requestBadge(env.ctx, guestReq(c.id), c.id).state).toBe("requested");
  });

  it("pauses (no request, no new transaction) while the treasury is below its floor", async () => {
    const env = setup();
    const chain = new FakeChain();
    const a = attendee(env);
    requestBadge(env.ctx, guestReq(a.id), a.id);
    env.ctx.db.prepare("INSERT INTO system_state (key, value, updated_at) VALUES ('treasury_low', '1', 0)").run();
    const b = attendee(env);
    expect(refusedWith(() => requestBadge(env.ctx, guestReq(b.id), b.id))).toBe("badges_paused");
    await mintAll(env, chain);
    expect(chain.signed.size).toBe(0);
    expect(badgeState(env, a.id)).toBe("requested");
    env.ctx.db.prepare("UPDATE system_state SET value = '0' WHERE key = 'treasury_low'").run();
    await mintAll(env, chain);
    expect(badgeState(env, a.id)).toBe("minted");
  });
});

describe("review 6: badges count against VOWD_BADGE_BUDGET_CKB", () => {
  it("refuses a badge whose cells (estimated until minted) would pass the budget, counting the event's collection once", () => {
    // 900 CKB: the first badge (300) and its collection (600) fit; a second badge does not.
    const env = setup({ VOWD_BADGE_BUDGET_CKB: "900", BADGES_PER_DAY: "1000", BADGES_PER_EVENT: "1000" });
    const [a, b] = [attendee(env), attendee(env)];
    expect(requestBadge(env.ctx, guestReq(a.id), a.id).state).toBe("requested");
    expect(badgeSpend(env.ctx)).toBe((BADGE_CAPACITY_ESTIMATE + CLUSTER_CAPACITY_ESTIMATE));
    expect(refusedWith(() => requestBadge(env.ctx, guestReq(b.id), b.id))).toBe("badge_limit");
    expect(buildTicket(env.ctx, b.id).badge).toMatchObject({ state: "unavailable", note: expect.stringMatching(/budget/) });
    // Minted cells count at their real capacity: a smaller real badge frees room for the next one.
    env.ctx.db.prepare("UPDATE badges SET state = 'minted', capacity_shannons = ? WHERE id = (SELECT id FROM badges WHERE rsvp_id = ?)").run(String(250n * 100_000_000n), a.id);
    env.ctx.db.prepare("UPDATE badge_clusters SET state = 'live', capacity_shannons = ?").run(String(300n * 100_000_000n));
    expect(requestBadge(env.ctx, guestReq(b.id), b.id).state).toBe("requested");
  });

  it("no total on testnet by default; mainnet with badges on needs a budget", () => {
    const env = setup({ BADGES_PER_DAY: "1000", BADGES_PER_EVENT: "1000" });
    for (let i = 0; i < 5; i++) {
      const r = attendee(env);
      expect(requestBadge(env.ctx, guestReq(r.id), r.id).state).toBe("requested");
    }
    const mainnet = (extra: Record<string, string>) => testConfigEnv({ FIBER_MODE: "mainnet", VOWD_HOST_ALLOWLIST: "team@example.org", ...extra });
    expect(() => loadConfig(mainnet({ VOWD_BADGES: "on" }))).toThrow(/VOWD_BADGE_BUDGET_CKB must be positive/);
    expect(loadConfig(mainnet({ VOWD_BADGES: "on", VOWD_BADGE_BUDGET_CKB: "2000" })).VOWD_BADGE_BUDGET_CKB).toBe(2000);
    expect(loadConfig(mainnet({})).VOWD_BADGE_BUDGET_CKB).toBe(0);
  });
});

describe("attendance badges: minting", () => {
  it("creates the event's collection once, then batches badges into it", async () => {
    const env = setup();
    const chain = new FakeChain();
    const guests = Array.from({ length: BADGE_BATCH_MAX + 2 }, () => attendee(env));
    for (const g of guests) requestBadge(env.ctx, guestReq(g.id), g.id);

    await tick(env, chain); // cluster transaction
    expect([...chain.signed.values()].map((t) => t.kind)).toEqual(["clusters"]);
    await tick(env, chain); // nothing new until the cluster is on chain
    expect(chain.signed.size).toBe(1);
    chain.mine();
    await tick(env, chain); // cluster live; first batch of badges
    await tick(env, chain); // second batch, chained on the first one's change
    const spores = [...chain.signed.values()].filter((t) => t.kind === "spores");
    expect(spores.map((t) => t.outs.length)).toEqual([BADGE_BATCH_MAX, 2]);
    expect(guests.every((g) => badgeState(env, g.id) === "pending")).toBe(true);
    expect(buildTicket(env.ctx, guests[0]!.id).badge?.state).toBe("collecting");

    chain.mine();
    await tick(env, chain);
    expect(guests.every((g) => badgeState(env, g.id) === "minted")).toBe(true);
    expect(chain.sporesAt(GUEST_ADDRESS)).toBe(guests.length);

    const badge = buildTicket(env.ctx, guests[0]!.id).badge!;
    expect(badge.state).toBe("minted");
    expect(badge.explorerUrl).toMatch(/^https:\/\/testnet\.explorer\.nervos\.org\/dob-info\/0xtype[0-9a-f]+\/0x[0-9a-f]{64}$/);
    expect(badge.txUrl).toMatch(/^https:\/\/testnet\.explorer\.nervos\.org\/transaction\/0x[0-9a-f]{64}$/);
    expect(badge.logUrl).toBe(`/log/${env.ev.slug}#badges`);

    const log = attendanceLog(env.ctx, env.ev.slug);
    expect(log.badges?.items).toHaveLength(guests.length);
    expect(log.badges?.collectionUrl).toMatch(/\/dob-collections\/0xtype/);
    expect(JSON.stringify(log.badges)).not.toContain(GUEST_ADDRESS);
  });

  it("one unusable address fails only its own badge, not the batch", async () => {
    const env = setup();
    const chain = new FakeChain();
    const good = [attendee(env), attendee(env)];
    const broken = attendee(env);
    for (const r of [...good, broken]) requestBadge(env.ctx, guestReq(r.id), r.id);
    // The address looked right when asked for (prefix) but does not parse on chain.
    env.ctx.db.prepare("UPDATE badges SET to_address = 'ckt1-not-an-address' WHERE rsvp_id = ?").run(broken.id);
    await mintAll(env, chain);
    expect(good.map((r) => badgeState(env, r.id))).toEqual(["minted", "minted"]);
    expect(badgeState(env, broken.id)).toBe("failed");
    expect(chain.sporesAt(GUEST_ADDRESS)).toBe(2);
  });

  it("puts only public, non-personal facts on chain", async () => {
    const env = setup();
    const r = attendee(env);
    const guest = env.ctx.db.prepare("SELECT * FROM guests WHERE id = ?").get(r.guest_id) as { name: string; email: string };
    const specs: (ClusterSpec | SporeSpec)[] = [];
    const chain = new FakeChain();
    const spy: BadgeChain = {
      ...chain,
      network: "testnet",
      createClusters: (s, rec) => (specs.push(...s), chain.createClusters(s, rec)),
      mintSpores: (s, rec) => (specs.push(...s), chain.mintSpores(s, rec)),
      resend: (raw) => chain.resend(raw),
      txStatus: (h) => chain.txStatus(h),
      inputsLive: (raw) => chain.inputsLive(raw),
      findSpore: (id) => chain.findSpore(id),
      findCluster: (id) => chain.findCluster(id),
    };
    requestBadge(env.ctx, guestReq(r.id), r.id);
    for (let i = 0; i < 4; i++) {
      await tick(env, spy);
      chain.mine();
    }
    const onChain = JSON.stringify(specs);
    expect(onChain).toContain("Fiber onboarding");
    expect(onChain).toContain("Fiber Club");
    expect(onChain).toContain(`/log/${env.ev.slug}`);
    expect(onChain).toContain("2026-12-16");
    expect(onChain).not.toContain(guest.name);
    expect(onChain).not.toContain(guest.email);
    expect(JSON.parse(sporeContent(env.ev))).toEqual({ vowd: "attendance", event: env.ev.slug, date: "2026-12-16" });
  });

  it("leaves out a host with no display name instead of an empty one", () => {
    const env = setup();
    const desc = JSON.parse(clusterContent(env.ctx.config, env.ev, "  ").description) as Record<string, string>;
    expect(desc).not.toHaveProperty("host");
    expect(desc.event).toBe("Fiber onboarding");
    expect(clusterContent(env.ctx.config, { ...env.ev, title: "x".repeat(200) }, "H").name.length).toBeLessThanOrEqual(80);
  });

  it("the ticket stream sees the badge move from collecting to in your wallet", async () => {
    const env = setup();
    const chain = new FakeChain();
    const r = attendee(env);
    const fp0 = ticketFingerprint(env.ctx, r.id);
    requestBadge(env.ctx, guestReq(r.id), r.id);
    const fp1 = ticketFingerprint(env.ctx, r.id);
    expect(fp1).not.toBe(fp0);
    await mintAll(env, chain);
    expect(ticketFingerprint(env.ctx, r.id)).not.toBe(fp1);
  });

  it("in the simulator marks badges minted with no chain", async () => {
    const env = makeTestEnv();
    const host = seedHost(env);
    const ev = seedEvent(env, host);
    const e: Env = { ...env, host, ev };
    const r = attendee(e, "checked_in", "sim-address");
    requestBadge(env.ctx, guestReq(r.id), r.id);
    await runBadges(env.ctx, { chain: null });
    const t = buildTicket(env.ctx, r.id).badge!;
    expect(t.state).toBe("minted");
    expect(t.simulated).toBe(true);
    expect(t.explorerUrl).toBeNull();
  });
});

describe("attendance badges: crashes never double mint", () => {
  async function toBadgeBuild(env: Env, chain: FakeChain, n = 1): Promise<RsvpRow[]> {
    const rs = Array.from({ length: n }, () => attendee(env));
    for (const r of rs) requestBadge(env.ctx, guestReq(r.id), r.id);
    await tick(env, chain); // cluster
    chain.mine();
    await tick(env, chain); // marks the cluster live (and would build badges)
    return rs;
  }

  it("crash after recording, before the broadcast: the same bytes are sent after restart", async () => {
    const env = setup();
    const chain = new FakeChain();
    const r = attendee(env);
    requestBadge(env.ctx, guestReq(r.id), r.id);
    await tick(env, chain);
    chain.mine();
    chain.crash = "before";
    await tick(env, chain); // builds, records, dies before broadcasting
    const rows = env.ctx.db.prepare("SELECT * FROM badge_txs WHERE kind = 'spores'").all() as { tx_hash: string; state: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.state).toBe("built");
    expect(chain.pool.size).toBe(0);

    // Restart: no new transaction while the recorded one is unsettled; it is rebroadcast as is.
    env.clock.advance(RESEND_AFTER_MS);
    await tick(env, chain);
    expect([...chain.signed.values()].filter((t) => t.kind === "spores")).toHaveLength(1);
    expect(chain.pool.has(rows[0]!.tx_hash)).toBe(true);
    chain.mine();
    await tick(env, chain);
    expect(badgeState(env, r.id)).toBe("minted");
    expect(chain.sporesAt(GUEST_ADDRESS)).toBe(1);
  });

  it("crash after the broadcast, before it was marked sent: found in the pool, never built again", async () => {
    const env = setup();
    const chain = new FakeChain();
    const r = attendee(env);
    requestBadge(env.ctx, guestReq(r.id), r.id);
    await tick(env, chain);
    chain.mine();
    chain.crash = "after";
    await tick(env, chain);
    const row = env.ctx.db.prepare("SELECT * FROM badge_txs WHERE kind = 'spores'").get() as { tx_hash: string; state: string };
    expect(row.state).toBe("built");
    expect(chain.pool.has(row.tx_hash)).toBe(true);
    for (let i = 0; i < 5; i++) {
      env.clock.advance(RESEND_AFTER_MS);
      await tick(env, chain);
    }
    expect([...chain.signed.values()].filter((t) => t.kind === "spores")).toHaveLength(1);
    chain.mine();
    await tick(env, chain);
    expect(badgeState(env, r.id)).toBe("minted");
    expect(chain.sporesAt(GUEST_ADDRESS)).toBe(1);
  });

  it("a dropped transaction is rebroadcast with the same hash, not rebuilt", async () => {
    const env = setup();
    const chain = new FakeChain();
    const [r] = await toBadgeBuild(env, chain);
    // toBadgeBuild's last tick built the badge transaction; pretend the node evicted it.
    const row = env.ctx.db.prepare("SELECT * FROM badge_txs WHERE kind = 'spores'").get() as { tx_hash: string };
    chain.pool.delete(row.tx_hash);
    await tick(env, chain); // too soon to resend
    expect(chain.pool.size).toBe(0);
    env.clock.advance(RESEND_AFTER_MS);
    await tick(env, chain);
    expect(chain.pool.has(row.tx_hash)).toBe(true);
    chain.mine();
    await tick(env, chain);
    expect(badgeState(env, r!.id)).toBe("minted");
    expect(chain.signed.size).toBe(2);
    expect(chain.sporesAt(GUEST_ADDRESS)).toBe(1);
  });

  it("rebuilds only once the old transaction can never commit (an input spent elsewhere)", async () => {
    const env = setup();
    const chain = new FakeChain();
    const r = attendee(env);
    requestBadge(env.ctx, guestReq(r.id), r.id);
    await tick(env, chain);
    chain.mine();
    chain.crash = "before";
    await tick(env, chain);
    const old = env.ctx.db.prepare("SELECT * FROM badge_txs WHERE kind = 'spores'").get() as { tx_hash: string; raw_tx: string };
    const input = (JSON.parse(old.raw_tx) as FakeTx).inputs[0]!;
    chain.spendElsewhere(input); // a gift or an operator script took the same cell first
    env.clock.advance(RESEND_AFTER_MS);
    await tick(env, chain); // abandons the old one
    expect((env.ctx.db.prepare("SELECT state FROM badge_txs WHERE tx_hash = ?").get(old.tx_hash) as { state: string }).state).toBe("abandoned");
    await tick(env, chain); // builds a new one
    chain.mine();
    await tick(env, chain);
    expect(badgeState(env, r.id)).toBe("minted");
    expect(chain.sporesAt(GUEST_ADDRESS)).toBe(1);
    // The old bytes can never land: their input is gone.
    await expect(chain.resend(old.raw_tx)).rejects.toThrow(/Dead/);
  });

  it("losing cells to other treasury transactions never fails a badge", async () => {
    const env = setup();
    const chain = new FakeChain();
    const r = attendee(env);
    requestBadge(env.ctx, guestReq(r.id), r.id);
    await tick(env, chain);
    chain.mine();
    chain.crash = "before";
    await tick(env, chain); // first transaction, never broadcast
    for (let i = 0; i < MAX_BADGE_ATTEMPTS + 2; i++) {
      // Each time, the unsent transaction's input is taken by another one before it is resent:
      // it is abandoned and a new one is built (which dies before its broadcast too).
      const open = env.ctx.db.prepare("SELECT raw_tx FROM badge_txs WHERE kind = 'spores' AND state = 'built'").get() as { raw_tx: string };
      chain.spendElsewhere((JSON.parse(open.raw_tx) as FakeTx).inputs[0]!);
      chain.crash = "before";
      env.clock.advance(RESEND_AFTER_MS);
      await tick(env, chain);
    }
    expect(badgeState(env, r.id)).toBe("pending");
    env.clock.advance(RESEND_AFTER_MS);
    await tick(env, chain); // the last one is rebroadcast as is
    chain.mine();
    await tick(env, chain);
    expect(badgeState(env, r.id)).toBe("minted");
    expect(chain.sporesAt(GUEST_ADDRESS)).toBe(1);
  });

  it("waits without recording anything while another transaction holds the treasury's cells", async () => {
    const env = setup();
    const chain = new FakeChain();
    const r = attendee(env);
    requestBadge(env.ctx, guestReq(r.id), r.id);
    await tick(env, chain);
    chain.mine();
    const busy: BadgeChain = Object.assign(Object.create(chain) as FakeChain, {
      mintSpores: async () => {
        throw new Error(TREASURY_BUSY);
      },
    });
    for (let i = 0; i < 10; i++) await tick(env, busy);
    expect(env.ctx.db.prepare("SELECT COUNT(*) AS n FROM badge_txs WHERE kind = 'spores'").get()).toEqual({ n: 0 });
    expect(getBadgeByRsvp(env.ctx, r.id)!.attempts).toBe(0);
    await mintAll(env, chain);
    expect(badgeState(env, r.id)).toBe("minted");
  });

  it("a badge the node keeps refusing ends failed with an alarm, never minted", async () => {
    const env = setup();
    const chain = new FakeChain();
    const r = attendee(env);
    requestBadge(env.ctx, guestReq(r.id), r.id);
    await tick(env, chain);
    chain.mine();
    chain.refuse = true; // every broadcast is refused with all inputs live (a script error)
    for (let i = 0; i < MAX_BADGE_ATTEMPTS * (MAX_SENDS + 1) + 2; i++) {
      await tick(env, chain);
      env.clock.advance(RESEND_AFTER_MS);
    }
    expect([...chain.signed.values()].filter((t) => t.kind === "spores")).toHaveLength(MAX_BADGE_ATTEMPTS);
    expect(badgeState(env, r.id)).toBe("failed");
    expect(chain.sporesAt(GUEST_ADDRESS)).toBe(0);
    const alarm = env.ctx.db.prepare("SELECT * FROM alarms WHERE scope = 'treasury' AND scope_id = ?").get(getBadgeByRsvp(env.ctx, r.id)!.id);
    expect(alarm).toBeTruthy();
    expect(buildTicket(env.ctx, r.id).badge?.state).toBe("failed");
  });

  it("without a chain (no treasury) requests wait and an alarm is raised", async () => {
    const env = setup();
    const r = attendee(env);
    requestBadge(env.ctx, guestReq(r.id), r.id);
    await runBadges(env.ctx, { chain: null, simulated: false });
    expect(badgeState(env, r.id)).toBe("requested");
    expect(env.ctx.db.prepare("SELECT * FROM alarms WHERE scope = 'treasury'").all()).toHaveLength(1);
  });
});
