// End to end through the real route modules and getContext(): the context reads its config from
// the environment (sim mode, a temporary database) and speaks HTTP JSON-RPC to the Fiber
// simulator. The simulator is reached through a stubbed global fetch rather than a listening
// socket, so this file never competes for a port with a dev server or another test run.
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CreateRsvpResponse, GuestNodeDto, LockResponse, PublicEventDto, TicketDto } from "@/lib/shared/api";
import { ticketTokenMessage } from "@/lib/shared/signing";
import { getContext } from "@/lib/server/context";
import { LogSigner } from "@/lib/server/crypto";
import { closeAll } from "@/lib/server/db";
import { SimFiberNetwork } from "@/lib/server/fiber/sim";
import { makeClock, seedEvent, seedHost, type TestEnv } from "../../helpers/ctx";
import { makeGuestKeys } from "./helpers";

import * as eventRoute from "@/app/api/events/[slug]/route";
import * as icsRoute from "@/app/api/events/[slug]/ics/route";
import * as rsvpsRoute from "@/app/api/events/[slug]/rsvps/route";
import * as funnelRoute from "@/app/api/events/[slug]/funnel/route";
import * as venueCodeRoute from "@/app/api/events/[slug]/venue-code/route";
import * as ticketRoute from "@/app/api/rsvps/[id]/route";
import * as streamRoute from "@/app/api/rsvps/[id]/stream/route";
import * as lockRoute from "@/app/api/rsvps/[id]/lock/route";
import * as lockSentRoute from "@/app/api/rsvps/[id]/lock-sent/route";
import * as releaseRoute from "@/app/api/rsvps/[id]/release/route";
import * as nonceRoute from "@/app/api/rsvps/[id]/code-nonce/route";
import * as guestNodesRoute from "@/app/api/guest-nodes/route";
import * as guestNodeRoute from "@/app/api/guest-nodes/[id]/route";
import * as claimRoute from "@/app/api/offers/[id]/claim/route";
import * as logRoute from "@/app/api/log/[slug]/route";
import * as healthRoute from "@/app/api/health/route";
import * as simRoute from "@/app/api/dev/sim/[action]/route";

const SIM = "http://sim.vowd.test";
const ORIGIN = "http://localhost:41000";
const dbFile = path.join(os.tmpdir(), `vowd-guest-routes-${process.pid}-${randomBytes(4).toString("hex")}.db`);
const net = new SimFiberNetwork();
const hostPubkey = net.addReceiver("host");

function jsonResponse(status: number, data: unknown): Response {
  return new Response(JSON.stringify(data, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Same wire behaviour as scripts/sim-fiber.ts: JSON-RPC on /hub and /host, controls on /control/*. */
async function simulator(url: URL, method: string, raw: string): Promise<Response> {
  const b = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  try {
    if (method === "POST" && (url.pathname === "/hub" || url.pathname === "/host")) {
      try {
        const result = await net.transport(url.pathname.slice(1)).call(String(b.method), (b.params as unknown[]) ?? []);
        return jsonResponse(200, { jsonrpc: "2.0", id: b.id, result });
      } catch (err) {
        const e = err as { message: string; code?: number };
        return jsonResponse(200, { jsonrpc: "2.0", id: b.id, error: { code: e.code ?? -32000, message: e.message.replace(/^\w+: /, "") } });
      }
    }
    if (method === "POST" && url.pathname === "/control/payer") {
      return jsonResponse(200, { pubkey: net.addPayer({ balance: b.balance ? BigInt(String(b.balance)) : undefined }) });
    }
    if (method === "POST" && url.pathname === "/control/pay") {
      return jsonResponse(200, net.pay(String(b.payer), String(b.invoice), b.tlcExpiryLimitMs ? Number(b.tlcExpiryLimitMs) : undefined));
    }
    if (method === "POST" && url.pathname === "/control/online") {
      net.setPayerOnline(String(b.payer), Boolean(b.online));
      return jsonResponse(200, { ok: true });
    }
    if (url.pathname === "/control/payment") return jsonResponse(200, net.payerPayment(url.searchParams.get("payer") ?? "", url.searchParams.get("hash") ?? ""));
    if (url.pathname === "/control/balance") return jsonResponse(200, { shannons: net.payerBalance(url.searchParams.get("payer") ?? "") });
    return jsonResponse(404, { error: "not found" });
  } catch (err) {
    return jsonResponse(400, { error: err instanceof Error ? err.message : String(err) });
  }
}

const realFetch = globalThis.fetch;

async function fetchStub(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (url.origin !== SIM) return realFetch(input, init);
  return simulator(url, init?.method ?? "GET", typeof init?.body === "string" ? init.body : "");
}

type Params<K extends string> = { params: Promise<Record<K, string>> };
const p = <K extends string>(v: Record<K, string>): Params<K> => ({ params: Promise.resolve(v) });

function req(pathname: string, opts: { body?: unknown; secret?: string; method?: string; signal?: AbortSignal } = {}): Request {
  const headers: Record<string, string> = { "content-type": "application/json", "x-forwarded-for": `203.0.113.${Math.floor(Math.random() * 250) + 1}` };
  if (opts.secret) headers["x-vowd-rsvp-secret"] = opts.secret;
  return new Request(`${ORIGIN}${pathname}`, {
    method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: opts.signal,
  });
}

async function body<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

let env: TestEnv;

beforeAll(async () => {
  Object.assign(process.env, {
    VOWD_SECRET_KEY: randomBytes(32).toString("hex"),
    VOWD_SESSION_SECRET: randomBytes(32).toString("hex"),
    VOWD_ADMIN_SECRET: "route-test-admin-secret",
    VOWD_LOG_KEY: LogSigner.generatePkcs8(),
    VOWD_DB_PATH: dbFile,
    VOWD_PUBLIC_URL: ORIGIN,
    FIBER_MODE: "sim",
    SIM_FIBER_URL: SIM,
  });
  vi.stubGlobal("fetch", fetchStub);
  const ctx = getContext("web");
  // Seed helpers only need the context, a clock for timestamps and the host node's pubkey.
  env = { ctx, sim: net, clock: makeClock(Date.now()), hostNodePubkey: hostPubkey };
});

afterAll(async () => {
  closeAll();
  vi.unstubAllGlobals();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(dbFile + suffix, { force: true });
});

function seed(over: Parameters<typeof seedEvent>[2] = {}) {
  const host = seedHost(env, { node_rpc_url: `${SIM}/host` });
  return seedEvent(env, host, over);
}

describe("guest routes end to end (getContext, HTTP simulator)", () => {
  it("event page data, ICS, funnel and the attendance log come from the route modules", async () => {
    const ev = seed();
    const res = await eventRoute.GET(req(`/api/events/${ev.slug}`), p({ slug: ev.slug }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const dto = await body<PublicEventDto>(res);
    expect(dto.hubPubkey).toBe(net.hubPubkey);
    expect(dto.hubMultiaddr).toMatch(/\/p2p\/Qm\w+$/);
    expect(dto.fiberMode).toBe("sim");

    const missing = await eventRoute.GET(req("/api/events/nope"), p({ slug: "nope" }));
    expect(missing.status).toBe(404);
    expect(await body(missing)).toEqual({ error: { code: "not_found", message: "Event not found" } });

    const ics = await icsRoute.GET(req(`/api/events/${ev.slug}/ics`), p({ slug: ev.slug }));
    expect(ics.headers.get("content-type")).toBe("text/calendar; charset=utf-8");
    expect(ics.headers.get("content-disposition")).toBe(`attachment; filename="${ev.slug}.ics"`);
    expect(await ics.text()).toContain("BEGIN:VEVENT");

    const funnel = await funnelRoute.POST(req(`/api/events/${ev.slug}/funnel`, { body: { kind: "page_open", session: "tab_12345678" } }), p({ slug: ev.slug }));
    expect(funnel.status).toBe(200);
    const bad = await funnelRoute.POST(req(`/api/events/${ev.slug}/funnel`, { body: { kind: "nope", session: "tab_12345678" } }), p({ slug: ev.slug }));
    expect(bad.status).toBe(400);

    const log = await logRoute.GET(req(`/api/log/${ev.slug}`), p({ slug: ev.slug }));
    expect(await body(log)).toMatchObject({ verified: true, entries: [], algorithm: "Ed25519" });
  });

  it("reserve, set up the wallet, lock, pay through /api/dev/sim, lock-sent, stream and release", async () => {
    const ev = seed({ capacity: 1 });
    const keys = await makeGuestKeys();
    const created = await rsvpsRoute.POST(
      req(`/api/events/${ev.slug}/rsvps`, { body: { name: "Route Guest", email: "route@example.org", commitment: true, ticketPubkey: keys.spki, deviceId: "device-route-1" } }),
      p({ slug: ev.slug }),
    );
    expect(created.status).toBe(201);
    const rsvp = await body<CreateRsvpResponse>(created);
    const secret = rsvp.rsvpSecret;
    const id = rsvp.rsvpId;

    expect((await ticketRoute.GET(req(`/api/rsvps/${id}`), p({ id }))).status).toBe(404);
    expect((await ticketRoute.GET(req(`/api/rsvps/${id}`, { secret: "wrong" }), p({ id }))).status).toBe(404);
    expect((await lockRoute.POST(req(`/api/rsvps/${id}/lock`, { method: "POST" }), p({ id }))).status).toBe(404);

    const payerRes = await simRoute.POST(req("/api/dev/sim/payer", { body: {} }), p({ action: "payer" }));
    const { pubkey: payer } = await body<{ pubkey: string }>(payerRes);
    expect(payer).toMatch(/^02[0-9a-f]{64}$/);

    const nodeRes = await guestNodesRoute.POST(req("/api/guest-nodes", { body: { rsvpId: id, nodePubkey: payer, ckbAddress: "sim-wallet-address" }, secret }));
    const node = await body<GuestNodeDto>(nodeRes);
    expect(node.state).toBe("ready");
    const nodeGet = await guestNodeRoute.GET(req(`/api/guest-nodes/${node.id}`, { secret }), p({ id: node.id }));
    expect((await body<GuestNodeDto>(nodeGet)).id).toBe(node.id);
    expect((await guestNodeRoute.GET(req(`/api/guest-nodes/${node.id}`), p({ id: node.id }))).status).toBe(404);

    const ac = new AbortController();
    // The secret in a query string is refused; a read-only stream token is accepted.
    const refused = await streamRoute.GET(req(`/api/rsvps/${id}/stream?t=1.bad`), p({ id }));
    expect(refused.status).toBe(404);
    const { mintStreamToken } = await import("@/lib/server/auth/stream-token");
    const { token } = mintStreamToken({ VOWD_SESSION_SECRET: process.env.VOWD_SESSION_SECRET! }, id, Date.now());
    const stream = await streamRoute.GET(req(`/api/rsvps/${id}/stream?t=${encodeURIComponent(token)}`, { signal: ac.signal }), p({ id }));
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const reader = stream.body?.getReader();
    if (!reader) throw new Error("no stream body");
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain("retry: 2000");

    const lockRes = await lockRoute.POST(req(`/api/rsvps/${id}/lock`, { method: "POST", secret }), p({ id }));
    const lock = await body<LockResponse>(lockRes);
    if (lock.status !== "ready") throw new Error("expected a lock plan");
    const pay = await simRoute.POST(
      req("/api/dev/sim/pay", { body: { payer, invoice: lock.plan.invoice, tlcExpiryLimitMs: lock.plan.tlcExpiryLimitMs } }),
      p({ action: "pay" }),
    );
    expect(await body(pay)).toEqual({ status: "Inflight", paymentHash: lock.plan.paymentHash });

    const ticketSignature = await keys.sign(ticketTokenMessage({ eventId: ev.id, ticketId: rsvp.ticketId, paymentHash: lock.plan.paymentHash }));
    const sent = await lockSentRoute.POST(req(`/api/rsvps/${id}/lock-sent`, { body: { paymentHash: lock.plan.paymentHash, ticketSignature }, secret }), p({ id }));
    const held = await body<TicketDto>(sent);
    expect(held.status).toBe("held");
    expect(held.ticketQr?.startsWith("VOWD1.")).toBe(true);

    let streamed = "";
    const deadline = Date.now() + 5_000;
    while (!streamed.includes('"status":"held"') && Date.now() < deadline) {
      const chunk = await reader.read();
      if (chunk.done) break;
      streamed += new TextDecoder().decode(chunk.value);
    }
    expect(streamed).toContain('"status":"held"');
    ac.abort();

    const nonce = await nonceRoute.POST(req(`/api/rsvps/${id}/code-nonce`, { body: { purpose: "online_code" }, secret }), p({ id }));
    expect(Object.keys(await body<object>(nonce)).sort()).toEqual(["expiresAt", "nonce"]);

    const released = await releaseRoute.POST(req(`/api/rsvps/${id}/release`, { method: "POST", secret }), p({ id }));
    const t = await body<TicketDto>(released);
    expect(t.status).toBe("released");
    const payment = await simRoute.GET(req(`/api/dev/sim/payment?payer=${payer}&hash=${lock.plan.paymentHash}`), p({ action: "payment" }));
    expect(await body(payment)).toMatchObject({ status: "Failed" });
    const balance = await simRoute.GET(req(`/api/dev/sim/balance?payer=${payer}`), p({ action: "balance" }));
    expect(await body(balance)).toEqual({ shannons: "40000000000" });

    const log = await body<{ entries: { outcome: string; method: string }[]; verified: boolean }>(await logRoute.GET(req(`/api/log/${ev.slug}`), p({ slug: ev.slug })));
    expect(log.verified).toBe(true);
    expect(log.entries.map((e) => `${e.method}:${e.outcome}`)).toEqual(["free_release:released"]);
  });

  it("claiming an offer through the route answers 409 seat_taken as JSON", async () => {
    const ev = seed({ capacity: 1 });
    const mk = async (email: string) => {
      const keys = await makeGuestKeys();
      const r = await rsvpsRoute.POST(
        req(`/api/events/${ev.slug}/rsvps`, { body: { name: "Q", email, commitment: true, ticketPubkey: keys.spki, deviceId: "device-claim-1" } }),
        p({ slug: ev.slug }),
      );
      return body<CreateRsvpResponse>(r);
    };
    await mk("first@example.org");
    const second = await mk("second@example.org");
    const res = await claimRoute.POST(req(`/api/offers/${second.rsvpId}/claim`, { method: "POST", secret: second.rsvpSecret }), p({ id: second.rsvpId }));
    expect(res.status).toBe(409);
    expect(await body(res)).toEqual({
      error: { code: "seat_taken", message: "This seat was just taken; you are still number 1", waitlistPosition: 1 },
    });
  });

  it("the venue code is public for the judge event only", async () => {
    const judge = seed({ hold_profile: "judge_sandbox" });
    const ok = await venueCodeRoute.GET(req(`/api/events/${judge.slug}/venue-code`), p({ slug: judge.slug }));
    expect(ok.status).toBe(200);
    expect((await body<{ code: string }>(ok)).code).toMatch(/^\d{6}$/);
    const normal = seed();
    expect((await venueCodeRoute.GET(req(`/api/events/${normal.slug}/venue-code`), p({ slug: normal.slug }))).status).toBe(404);
  });

  it("health reports the database, the hub and the worker heartbeat", async () => {
    getContext().db.prepare("INSERT OR REPLACE INTO system_state (key, value, updated_at) VALUES ('worker_heartbeat', '1765900000000', 0)").run();
    const res = await healthRoute.GET();
    expect(await body(res)).toEqual({ ok: true, mode: "sim", db: true, hub: { ok: true, pubkey: net.hubPubkey }, worker: { heartbeatAt: 1765900000000 } });
    net.faults.set("hub", { unreachable: true });
    try {
      expect(await body(await healthRoute.GET())).toMatchObject({ ok: false, hub: { ok: false } });
    } finally {
      net.faults.delete("hub");
    }
  });

  it("the simulator proxy validates input and disappears outside sim mode", async () => {
    expect((await simRoute.POST(req("/api/dev/sim/explode", { body: {} }), p({ action: "explode" }))).status).toBe(404);
    expect((await simRoute.POST(req("/api/dev/sim/pay", { body: { payer: "nope", invoice: "x" } }), p({ action: "pay" }))).status).toBe(400);
    expect((await simRoute.GET(req("/api/dev/sim/balance?payer=zz"), p({ action: "balance" }))).status).toBe(400);
    const config = getContext().config;
    config.FIBER_MODE = "testnet";
    try {
      const res = await simRoute.POST(req("/api/dev/sim/payer", { body: {} }), p({ action: "payer" }));
      expect(res.status).toBe(404);
    } finally {
      config.FIBER_MODE = "sim";
    }
  });
});
