// Test context: in-memory SQLite, the Fiber simulator and a controllable clock.
import { randomBytes } from "node:crypto";
import { loadConfig } from "@/lib/server/config";
import { createContext, createFiberGateway, type Ctx } from "@/lib/server/context";
import { LogSigner, SecretBox, randomId, sha256Hex, ticketId } from "@/lib/server/crypto";
import { openDb } from "@/lib/server/db";
import type { EventRow, HostRow, RsvpRow } from "@/lib/server/db/rows";
import { SimFiberNetwork, TESTNET_SIM_UDTS } from "@/lib/server/fiber/sim";

export const T0 = Date.parse("2026-12-15T18:00:00Z");
export const HOUR = 3_600_000;
export const CKB = 100_000_000n;

export interface TestClock {
  t: number;
  now(): number;
  advance(ms: number): void;
}

export function makeClock(start = T0): TestClock {
  return {
    t: start,
    now() {
      return this.t;
    },
    advance(ms: number) {
      this.t += ms;
    },
  };
}

export function testConfigEnv(extra: Record<string, string> = {}): Record<string, string | undefined> {
  return {
    VOWD_SECRET_KEY: randomBytes(32).toString("hex"),
    VOWD_SESSION_SECRET: randomBytes(32).toString("hex"),
    VOWD_ADMIN_SECRET: "test-admin-secret-123",
    VOWD_LOG_KEY: LogSigner.generatePkcs8(),
    FIBER_MODE: "sim",
    VOWD_PUBLIC_URL: "http://localhost:41041",
    ...extra,
  };
}

export interface TestEnv {
  ctx: Ctx;
  sim: SimFiberNetwork;
  clock: TestClock;
  hostNodePubkey: string;
}

export function makeTestEnv(opts: { start?: number; env?: Record<string, string>; udt?: boolean } = {}): TestEnv {
  const clock = makeClock(opts.start);
  // udt: every payer and receiver also gets stablecoin channels (testnet RUSD and Vowd's stand-in).
  const sim = new SimFiberNetwork(() => clock.now(), opts.udt ? { udtScripts: TESTNET_SIM_UDTS } : {});
  const hostNodePubkey = sim.addReceiver("host");
  const config = loadConfig(testConfigEnv(opts.env));
  const db = openDb(":memory:");
  const fiber = createFiberGateway({
    mode: "sim",
    hubTransport: sim.transport("hub"),
    makeReceiverTransport: () => sim.transport("host"),
    hubTlcExpiryDeltaMs: 4 * HOUR,
  });
  const ctx = createContext({
    role: "test",
    config,
    db,
    fiber,
    clock,
    box: new SecretBox(config.VOWD_SECRET_KEY),
    log: new LogSigner(config.VOWD_LOG_KEY),
  });
  return { ctx, sim, clock, hostNodePubkey };
}

export function seedHost(env: TestEnv, over: Partial<HostRow> = {}): HostRow {
  const host: HostRow = {
    id: randomId(),
    email: `host-${randomId(4)}@example.org`,
    name: "Test Host",
    mode: "host_node",
    node_rpc_url: "http://sim/host",
    node_pubkey: env.hostNodePubkey,
    node_token_enc: null,
    hub_channel_id: "0x" + "11".repeat(32),
    hub_channel_outpoint: JSON.stringify({ tx_hash: "0x" + "22".repeat(32), index: "0x0" }),
    live_hold_cap: 100,
    is_demo_node: 1,
    created_at: env.clock.now(),
    ...over,
  };
  env.ctx.db
    .prepare(
      `INSERT INTO hosts (id, email, name, mode, node_rpc_url, node_pubkey, node_token_enc, hub_channel_id,
        hub_channel_outpoint, live_hold_cap, is_demo_node, created_at)
       VALUES (@id, @email, @name, @mode, @node_rpc_url, @node_pubkey, @node_token_enc, @hub_channel_id,
        @hub_channel_outpoint, @live_hold_cap, @is_demo_node, @created_at)`,
    )
    .run(host);
  return host;
}

export function seedEvent(env: TestEnv, host: HostRow, over: Partial<EventRow> = {}): EventRow {
  const start = env.clock.now() + 19 * HOUR; // Wed 13:00 UTC when T0 is Tue 18:00
  const ev: EventRow = {
    id: randomId(),
    host_id: host.id,
    slug: `ev-${randomId(4)}`.toLowerCase(),
    title: "Fiber onboarding",
    description: "",
    starts_at: start,
    ends_at: start + 45 * 60_000,
    timezone: "UTC",
    kind: "online",
    place: "",
    call_link: "https://meet.jit.si/vowd-test",
    capacity: 3,
    bond_shannons: String(100n * CKB),
    usd_label: "",
    cost_basis: "Snacks and room per head",
    release_cutoff_at: start - 2 * HOUR,
    grace_minutes: 60,
    luma_url: "",
    forfeit_destination: "host",
    hold_profile: "standard",
    receiver: "host",
    status: "published",
    commitment_question: "If your plans change, will you release your seat?",
    host_confirmed_at: null,
    code_secret_enc: null,
    venue_code_enc: null,
    settled_at: null,
    no_checkin_alerted_at: null,
    quorum_min: null,
    quorum_decide_at: null,
    quorum_met_at: null,
    quorum_failed_at: null,
    doors_close_at: null,
    invite_code: null,
    series_id: null,
    approval_required: 0,
    approval_decide_at: null,
    trusted_waiver: 0,
    trusted_min_checkins: 2,
    late_share_pct: null,
    version: 0,
    created_at: env.clock.now(),
    updated_at: env.clock.now(),
    ...over,
  };
  const cols = Object.keys(ev);
  env.ctx.db.prepare(`INSERT INTO events (${cols.join(",")}) VALUES (${cols.map((c) => "@" + c).join(",")})`).run(ev);
  return ev;
}

export function seedRsvp(env: TestEnv, ev: EventRow, over: Partial<RsvpRow> = {}): RsvpRow {
  const guestId = randomId();
  env.ctx.db
    .prepare("INSERT INTO guests (id, email, name, created_at) VALUES (?, ?, ?, ?)")
    .run(guestId, `g-${guestId}@example.org`, `Guest ${guestId.slice(0, 4)}`, env.clock.now());
  const r: RsvpRow = {
    id: randomId(),
    event_id: ev.id,
    guest_id: guestId,
    ticket_id: ticketId(),
    secret_hash: sha256Hex("secret"),
    ticket_pubkey: "test-pubkey",
    guest_node_id: null,
    state: "reserved",
    commitment_answered_at: env.clock.now(),
    seat_lease_expires_at: env.clock.now() + 15 * 60_000,
    waitlist_position: null,
    offer_expires_at: null,
    late_release: 0,
    released_at: null,
    ticket_token: null,
    device_id: "",
    public_first_name: null,
    needs_approval: 0,
    approved_at: null,
    declined_at: null,
    bond_waived: 0,
    waived_at: null,
    version: 0,
    created_at: env.clock.now(),
    updated_at: env.clock.now(),
    ...over,
  };
  const cols = Object.keys(r);
  env.ctx.db.prepare(`INSERT INTO rsvps (${cols.join(",")}) VALUES (${cols.map((c) => "@" + c).join(",")})`).run(r);
  return r;
}
