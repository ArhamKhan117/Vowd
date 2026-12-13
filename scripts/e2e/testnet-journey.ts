// End-to-end journey against a running Vowd stack on Fiber TESTNET, driving the real HTTP API,
// the worker and real browser Fiber nodes (headless Chrome via the /spike harness). It does what
// the guest page and the host console do, step by step, and asserts every outcome.
//
// Prerequisites: nodes running and funded, the hub-to-host channel open, a stack started by
// scripts/e2e/stack.ts (web on 41050, worker), and the spike harness on 41040.
//
//   npx tsx scripts/e2e/testnet-journey.ts            door check-in, no-show settle, expiry-demo lock
//   npx tsx scripts/e2e/testnet-journey.ts --quick    door check-in only
//
// Writes test-results/e2e-testnet/summary.json.
import { webcrypto } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Page, BrowserContext } from "@playwright/test";
import { ticketTokenMessage } from "../../src/lib/shared/signing";
import { openDb } from "../../src/lib/server/db";
import { markExpiryDemo } from "../../src/lib/server/services/events";
import { call, hubMultiaddr, openHarness, startNode } from "../spikes/browser";
import { KEYS_DIR, loadEnv } from "../nodes/lib";

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:41050";
const ORIGIN = new URL(BASE).origin;
const MIN = 60_000;
const quick = process.argv.includes("--quick");
const run = Date.now().toString(36);
const summary: Record<string, unknown> = { startedAt: new Date().toISOString(), base: BASE };
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 23), ...a);

export function check(cond: unknown, what: string): void {
  if (!cond) throw new Error(`ASSERTION FAILED: ${what}`);
  log(`  ok: ${what}`);
}

// ---------- host session ----------

export class Host {
  cookie = "";
  csrf = "";
  async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(BASE + path, {
      method,
      headers: { "content-type": "application/json", origin: ORIGIN, cookie: this.cookie, "x-csrf-token": this.csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : null) as T;
  }
  async login(email: string): Promise<void> {
    await this.req("POST", "/api/host/login", { email });
    const mails = await this.req<{ emails?: { to: string; text: string }[] } | { to: string; text: string }[]>("GET", "/api/dev/mailbox");
    const list = Array.isArray(mails) ? mails : (mails.emails ?? []);
    const link = list.find((m) => m.to === email && /auth\/callback\?token=/.test(m.text));
    const url = /(https?:\/\/[^\s]+\/auth\/callback\?token=[A-Za-z0-9_\-.%]+)/.exec(link?.text ?? "")?.[1];
    if (!url) throw new Error("magic link not found in the dev mailbox");
    const res = await fetch(BASE + new URL(url).pathname + new URL(url).search, { redirect: "manual" });
    const set = res.headers.getSetCookie().find((c) => c.startsWith("vowd_session="));
    if (!set) throw new Error(`no session cookie (status ${res.status})`);
    this.cookie = set.split(";")[0]!;
    const me = await this.req<{ csrfToken: string }>("GET", "/api/host/me");
    this.csrf = me.csrfToken;
  }
}

// ---------- guest ----------

export class Guest {
  rsvpId = "";
  ticketId = "";
  secret = "";
  eventId = "";
  nodeId = "";
  keys!: CryptoKeyPair;
  ctx!: BrowserContext;
  page!: Page;
  constructor(readonly name: string, readonly profile: string) {}

  async api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(BASE + path, {
      method,
      headers: { "content-type": "application/json", origin: ORIGIN, "x-vowd-rsvp-secret": this.secret },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${this.name}: ${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
    return JSON.parse(text) as T;
  }

  async sign(message: string): Promise<string> {
    const sig = await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, this.keys.privateKey, Buffer.from(message));
    return Buffer.from(sig).toString("base64url");
  }

  async rsvp(slug: string): Promise<{ state: string }> {
    this.keys = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const spki = Buffer.from(await webcrypto.subtle.exportKey("spki", this.keys.publicKey)).toString("base64url");
    const res = await this.api<{ rsvpId: string; ticketId: string; rsvpSecret: string; state: string }>("POST", `/api/events/${slug}/rsvps`, {
      name: this.name,
      // One email per browser profile, like a real repeat guest (it owns that wallet).
      email: `${this.profile}@example.org`,
      commitment: true,
      ticketPubkey: spki,
      deviceId: `${this.profile}-${run}`,
    });
    this.rsvpId = res.rsvpId;
    this.ticketId = res.ticketId;
    this.secret = res.rsvpSecret;
    return res;
  }

  async openWallet(): Promise<{ pubkey: string; address: string }> {
    const h = await openHarness(this.profile);
    this.ctx = h.ctx;
    this.page = h.page;
    const info = (await startNode(this.page, this.profile)) as { pubkey: string; default_funding_lock_script?: unknown };
    const { ccc } = await import("@ckb-ccc/core");
    const { spikeKeys } = await import("../spikes/browser");
    const client = new ccc.ClientPublicTestnet({ url: process.env.CKB_RPC_URL ?? "https://testnet.ckbapp.dev/" });
    const address = await new ccc.SignerCkbPrivateKey(client, `0x${spikeKeys(this.profile).ckbKeyHex}`).getRecommendedAddress();
    const hub = await hubMultiaddr();
    await call(this.page, "connect_peer", [{ address: hub.addr }]);
    return { pubkey: info.pubkey, address };
  }

  async setupWallet(): Promise<void> {
    const t0 = Date.now();
    const w = await this.openWallet();
    // A profile reused across runs proves it owns its wallet with its last ticket's secret.
    const proofFile = path.join(KEYS_DIR, `e2e-${this.profile}-last-ticket.json`);
    const proof = existsSync(proofFile) ? (JSON.parse(readFileSync(proofFile, "utf8")) as { rsvpId: string; rsvpSecret: string }) : undefined;
    const node = await this.api<{ id: string; state: string }>("POST", "/api/guest-nodes", { rsvpId: this.rsvpId, nodePubkey: w.pubkey, ckbAddress: w.address, ...(proof ? { proof } : {}) });
    writeFileSync(proofFile, JSON.stringify({ rsvpId: this.rsvpId, rsvpSecret: this.secret }), { mode: 0o600 });
    this.nodeId = node.id;
    log(`${this.name}: wallet ${w.pubkey.slice(0, 12)} registered (${node.state})`);
    const hub = await hubMultiaddr();
    // Already has a ready channel from an earlier run of this profile? Reuse it (second RSVP path).
    let channels = (await call<{ channels: { state: { state_name: string } | string; channel_id: string; channel_outpoint: string }[] }>(this.page, "list_channels", [{ pubkey: hub.pubkey }])).channels;
    const name = (s: { state_name: string } | string) => (typeof s === "string" ? s : s.state_name);
    let ready = channels.find((c) => name(c.state) === "ChannelReady");
    if (!ready) {
      for (let i = 0; i < 90; i++) {
        const g = await this.api<{ state: string; fundingTxHash: string | null }>("GET", `/api/guest-nodes/${this.nodeId}`);
        if (g.state === "funded" || g.state === "ready") {
          log(`${this.name}: funded by the treasury after ${Math.round((Date.now() - t0) / 1000)} s (tx ${g.fundingTxHash})`);
          break;
        }
        if (i === 89) throw new Error("treasury gift did not confirm in 7.5 min");
        await sleep(5000);
      }
      for (const c of channels) if (name(c.state) !== "ChannelReady") await call(this.page, "abandon_channel", [{ channel_id: c.channel_id }]).catch(() => undefined);
      // The stack's guest channel size (GUEST_CHANNEL_CKB), as the app's own wallet would open it.
      const channelCkb = BigInt(process.env.GUEST_CHANNEL_CKB ?? "500");
      await call(this.page, "open_channel", [{ pubkey: hub.pubkey, funding_amount: `0x${(channelCkb * 100_000_000n).toString(16)}`, public: false }]);
      await this.api("POST", `/api/guest-nodes/${this.nodeId}/channel`, { state: "opening" });
      for (let i = 0; i < 120 && !ready; i++) {
        await sleep(3000);
        channels = (await call<typeof channels extends infer T ? { channels: T } : never>(this.page, "list_channels", [{ pubkey: hub.pubkey }])).channels;
        ready = channels.find((c) => name(c.state) === "ChannelReady");
      }
      if (!ready) throw new Error("channel not ready in 6 min");
    }
    await this.api("POST", `/api/guest-nodes/${this.nodeId}/channel`, { state: "ready", channelId: ready.channel_id, channelOutpoint: ready.channel_outpoint });
    summary[`${this.name}_setup_ms`] = Date.now() - t0;
    log(`${this.name}: channel ready, setup took ${Math.round((Date.now() - t0) / 1000)} s`);
  }

  async lock(): Promise<{ paymentHash: string; ms: number }> {
    const t0 = Date.now();
    const lock = await this.api<{ status: string; plan: { paymentHash: string; sendPayment: Record<string, unknown>; tlcExpiryLimitMs: number } }>("POST", `/api/rsvps/${this.rsvpId}/lock`);
    check(lock.status === "ready", `${this.name}: lock plan issued`);
    const dry = await call(this.page, "send_payment", [{ ...lock.plan.sendPayment, dry_run: true }]);
    log(`${this.name}: dry run ${JSON.stringify(dry).slice(0, 120)}`);
    await call(this.page, "send_payment", [lock.plan.sendPayment]);
    const t = await this.api<{ eventId: string }>("GET", `/api/rsvps/${this.rsvpId}`);
    this.eventId = t.eventId;
    const signature = await this.sign(ticketTokenMessage({ eventId: this.eventId, ticketId: this.ticketId, paymentHash: lock.plan.paymentHash }));
    let ticket = await this.api<{ status: string; hold: { state: string; tlcExpiry: number | null } | null }>("POST", `/api/rsvps/${this.rsvpId}/lock-sent`, { paymentHash: lock.plan.paymentHash, ticketSignature: signature });
    for (let i = 0; i < 40 && ticket.status !== "held"; i++) {
      await sleep(500);
      ticket = await this.api("GET", `/api/rsvps/${this.rsvpId}`);
    }
    check(ticket.status === "held", `${this.name}: ticket is Held (hold ${ticket.hold?.state})`);
    return { paymentHash: lock.plan.paymentHash, ms: Date.now() - t0 };
  }

  async paymentStatus(hash: string): Promise<string> {
    const p = await call<{ status: string }>(this.page, "get_payment", [{ payment_hash: hash }]);
    return p.status;
  }

  async close(): Promise<void> {
    await this.page?.evaluate(() => window.vowdSpike?.stop()).catch(() => undefined);
    await this.ctx?.close().catch(() => undefined);
  }
}

export async function createEvent(host: Host, input: Record<string, unknown>): Promise<{ id: string; slug: string }> {
  const ev = await host.req<{ id: string; slug: string } | { event: { id: string; slug: string } }>("POST", "/api/host/events", input);
  const e = "event" in ev ? ev.event : ev;
  await host.req("POST", `/api/host/events/${e.id}/publish`, {});
  return e;
}

async function main(): Promise<void> {
  loadEnv();
  mkdirSync("test-results/e2e-testnet", { recursive: true });
  const health = await (await fetch(`${BASE}/api/health`)).json();
  log("health", JSON.stringify(health));
  check((health as { hub?: { ok?: boolean } }).hub?.ok, "hub reachable from the app");

  const host = new Host();
  await host.login(`e2e-host-${run}@example.org`);
  log("host signed in");
  await host.req("POST", "/api/host/demo-node", {});
  const me = await host.req<{ mode: string; hubChannelReady: boolean; nodePubkey: string }>("GET", "/api/host/me");
  check(me.mode === "host_node" && me.hubChannelReady, "host uses the demo host node with a ready hub channel");

  const now = Date.now();
  const tz = "UTC";
  const door = await createEvent(host, {
    title: `E2E door ${run}`,
    startsAt: now + 3 * MIN,
    endsAt: now + (quick ? 60 : 9) * MIN,
    timezone: tz,
    kind: "in_person",
    place: "Test room",
    capacity: 3,
    bondCkb: 10,
    costBasis: "Snacks",
    releaseCutoffAt: now + 2 * MIN,
    graceMinutes: 0,
  });
  log(`event ${door.slug} created`);

  // A stack with its own hub (HUB_RPC_URL) uses its own browser profiles, so wallets never mix hubs.
  const suffix = process.env.HUB_RPC_URL ? `-${process.env.E2E_STACK ?? "own-hub"}` : "";
  const x = new Guest("Guest X", `e2e-guest-x${suffix}`);
  const y = new Guest("Guest Y", `e2e-guest-y${suffix}`);
  const guests = quick ? [x] : [x, y];
  try {
    for (const g of guests) {
      const r = await g.rsvp(door.slug);
      check(r.state === "reserved", `${g.name}: seat reserved`);
    }
    for (const g of guests) await g.setupWallet();
    const holds: Record<string, string> = {};
    for (const g of guests) {
      const l = await g.lock();
      holds[g.name] = l.paymentHash;
      summary[`${g.name}_lock_ms`] = l.ms;
      log(`${g.name}: locked in ${l.ms} ms, hash ${l.paymentHash}`);
    }

    // Door: host makes a door link; guest X's QR is scanned.
    const link = await host.req<{ url: string }>("POST", `/api/host/events/${door.id}/door-links`, { label: "Door 1" });
    const token = link.url.split("/door/")[1]!;
    const tx = await x.api<{ ticketQr: string }>("GET", `/api/rsvps/${x.rsvpId}`);
    check(tx.ticketQr?.startsWith("VOWD1."), "Guest X has a guest-signed QR");
    const before = await x.paymentStatus(holds["Guest X"]!);
    const t0 = Date.now();
    const scanRes = await fetch(`${BASE}/api/door/${token}/scan`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ qr: tx.ticketQr }) });
    const scan = (await scanRes.json()) as { result: string; releaseStatus?: string };
    const scanMs = Date.now() - t0;
    check(scan.result === "checked_in", `door scan checks Guest X in (${scan.releaseStatus}, ${scanMs} ms)`);
    let status = before;
    while (Date.now() - t0 < 30_000 && status !== "Failed") {
      await sleep(250);
      status = await x.paymentStatus(holds["Guest X"]!);
    }
    const releaseMs = Date.now() - t0;
    check(status === "Failed", `Guest X's hold released on the guest node (${releaseMs} ms from scan)`);
    summary.door_scan_ms = scanMs;
    summary.release_latency_ms = releaseMs;
    await x.api("POST", `/api/rsvps/${x.rsvpId}/latency`, { paymentHash: holds["Guest X"], latencyMs: releaseMs });
    const dup = (await (await fetch(`${BASE}/api/door/${token}/scan`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ qr: tx.ticketQr }) })).json()) as { result: string };
    check(dup.result === "duplicate", "second scan is a duplicate, no second cancel");

    if (!quick) {
      // No-show: Guest Y closes the tab and never comes. After end + grace the worker settles.
      await y.close();
      log("Guest Y is offline; waiting for end of event plus grace and the settlement job");
      const endAt = now + 9 * MIN;
      while (Date.now() < endAt + 20_000) await sleep(5000);
      let ty = await y.api<{ status: string; hold: { state: string } | null }>("GET", `/api/rsvps/${y.rsvpId}`);
      for (let i = 0; i < 36 && ty.status !== "kept"; i++) {
        await sleep(5000);
        ty = await y.api("GET", `/api/rsvps/${y.rsvpId}`);
      }
      check(ty.status === "kept", `Guest Y kept by host after end plus grace (hold ${ty.hold?.state})`);
      await y.openWallet();
      let ys = "";
      for (let i = 0; i < 40 && ys !== "Success"; i++) {
        await sleep(1000);
        ys = await y.paymentStatus(holds["Guest Y"]!);
      }
      check(ys === "Success", "Guest Y's node reports Success after reopening");
      const log2 = (await (await fetch(`${BASE}/api/log/${door.slug}`)).json()) as { verified: boolean; entries: { outcome: string; method: string }[] };
      check(log2.verified, "attendance log signatures and hash chain verify");
      summary.log_entries = log2.entries.map((e) => `${e.method}:${e.outcome}`);
      const csv = await fetch(`${BASE}/api/host/events/${door.id}/export.csv`, { headers: { cookie: host.cookie } });
      check(csv.ok && (await csv.text()).includes("Guest X"), "host CSV export lists the guests");
    }
  } finally {
    for (const g of guests) await g.close();
  }

  if (!quick) {
    // Expiry demo: one hold locked now and left alone; the deadline guard returns it ~3.5 h later.
    // Hosts cannot choose the profile: the operator turns the draft into a demo in the stack's
    // database (this script runs beside the stack), then the host publishes it.
    const draft = await host.req<{ id: string; slug: string } | { event: { id: string; slug: string } }>("POST", "/api/host/events", {
      title: `E2E expiry demo ${run}`,
      startsAt: Date.now() + 10 * MIN,
      endsAt: Date.now() + 40 * MIN,
      timezone: tz,
      kind: "online",
      callLink: "https://meet.jit.si/vowd-expiry-demo",
      capacity: 2,
      bondCkb: 10,
      releaseCutoffAt: Date.now() + 5 * MIN,
      graceMinutes: 0,
    });
    const exp = "event" in draft ? draft.event : draft;
    const dbPath = process.env.VOWD_DB_PATH ?? (process.env.E2E_STACK ? `./data/e2e-${process.env.E2E_STACK}-testnet.db` : "./data/e2e-testnet.db");
    markExpiryDemo({ db: openDb(dbPath), config: { FIBER_MODE: "testnet" } }, exp.id);
    await host.req("POST", `/api/host/events/${exp.id}/publish`, {});
    const z = new Guest("Guest Z", "e2e-guest-z");
    try {
      await z.rsvp(exp.slug);
      await z.setupWallet();
      const l = await z.lock();
      const t = await z.api<{ hold: { tlcExpiry: number; guardAt: number } }>("GET", `/api/rsvps/${z.rsvpId}`);
      summary.expiry_demo = { slug: exp.slug, rsvpId: z.rsvpId, paymentHash: l.paymentHash, tlcExpiry: new Date(t.hold.tlcExpiry).toISOString(), guardAt: new Date(t.hold.guardAt).toISOString() };
      log(`expiry demo hold locked; hub-reported TLC expiry ${new Date(t.hold.tlcExpiry).toISOString()}, guard at ${new Date(t.hold.guardAt).toISOString()}`);
    } finally {
      await z.close();
    }
  }

  summary.finishedAt = new Date().toISOString();
  writeFileSync("test-results/e2e-testnet/summary.json", JSON.stringify(summary, null, 2));
  log("PASS", JSON.stringify(summary));
}

if (process.argv[1]?.endsWith("testnet-journey.ts")) main().catch((err: unknown) => {
  summary.error = err instanceof Error ? err.message : String(err);
  mkdirSync("test-results/e2e-testnet", { recursive: true });
  writeFileSync("test-results/e2e-testnet/summary.json", JSON.stringify(summary, null, 2));
  console.error("FAIL", err instanceof Error ? err.message : err);
  process.exit(1);
});
export { BASE, ORIGIN };
