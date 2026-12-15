// Forfeit destinations on the simulator: a host registers a second receiving node, picks it per
// event, holds are created and resolved on the node they were made on (checked on the node
// itself, not only in the database), changes are refused while holds are live, and a restart
// reconciles holds across both nodes.
import { describe, expect, it, vi } from "vitest";
import { createSession, SESSION_COOKIE } from "@/lib/server/auth/session";
import { createFiberGateway, type Ctx } from "@/lib/server/context";
import type { EventRow, HostRow } from "@/lib/server/db/rows";
import { runReconcile } from "@/lib/server/jobs/reconcile";
import { runSettlement } from "@/lib/server/jobs/settle";
import {
  addDestination,
  getDestination,
  listDestinationDtos,
  liveHoldsOnNode,
  noShowSentence,
  removeDestination,
  setDefaultDestination,
} from "@/lib/server/services/destinations";
import { createEvent, hostEventDto, publishEvent, updateEvent } from "@/lib/server/services/events";
import { publicEventDto } from "@/lib/server/services/events-public";
import { connectNode } from "@/lib/server/services/host-nodes";
import { buildIcs } from "@/lib/server/services/ics";
import { lumaSnippet } from "@/components/host/share-panel";
import { flushCheckinCancels, markPaymentSent, observeHold, recordCheckin, requestSettle, startLock } from "@/lib/server/services/holds";
import { CKB, HOUR, makeTestEnv, seedEvent, seedHost, seedRsvp, type TestEnv } from "../helpers/ctx";

const holder = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/server/context", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/server/context")>();
  return { ...mod, getContext: () => holder.ctx as Ctx };
});
const route = await import("@/app/api/host/destinations/route");
const byId = await import("@/app/api/host/destinations/[id]/route");

const HOST_URL = "http://sim/host";
const DEST_URL = "https://2.2.2.2/rpc";
const OTHER_URL = "https://3.3.3.3/rpc";

interface DestEnv extends TestEnv {
  destPubkey: string;
  host: HostRow;
}

/** Receiving nodes routed by their registered URL; an unknown URL fails loudly (no silent fallback). */
function destEnv(hostOver: Partial<HostRow> = {}): DestEnv {
  const env = makeTestEnv();
  const destPubkey = env.sim.addReceiver("dest");
  env.sim.addReceiver("other");
  const routes: Record<string, string> = { [HOST_URL]: "host", [DEST_URL]: "dest", [OTHER_URL]: "other" };
  env.ctx.fiber = gateway(env, routes);
  const host = seedHost(env, { node_rpc_url: HOST_URL, ...hostOver });
  return { ...env, destPubkey, host };
}

function gateway(env: TestEnv, routes: Record<string, string>): Ctx["fiber"] {
  return createFiberGateway({
    mode: "sim",
    hubTransport: env.sim.transport("hub"),
    makeReceiverTransport: (ref) => {
      const node = routes[ref.node_rpc_url ?? ""];
      if (!node) throw new Error(`no sim node for ${ref.node_rpc_url}`);
      return env.sim.transport(node);
    },
    hubTlcExpiryDeltaMs: 4 * HOUR,
  });
}

async function register(env: DestEnv, label = "Second receiving node", url = DEST_URL, node = "dest") {
  const out = await addDestination(env.ctx, env.host, { label, rpcUrl: url, token: "dest-biscuit-token" }, { transport: env.sim.transport(node) });
  if (!out.destination) throw new Error(`register failed: ${JSON.stringify(out.result)}`);
  return out.destination;
}

function calls(env: TestEnv, node: string, method?: string): number {
  return env.sim.calls.filter((c) => c.node === node && (!method || c.method === method)).length;
}

async function invoiceStatus(env: TestEnv, node: string, hash: string): Promise<string> {
  return (await env.sim.transport(node).call<{ status: string }>("get_invoice", [{ payment_hash: hash }])).status;
}

async function lockPay(env: TestEnv, ev: EventRow) {
  const r = seedRsvp(env, ev);
  const res = await startLock(env.ctx, r.id, "system");
  if (!res.ok || !("plan" in res)) throw new Error(`lock failed: ${JSON.stringify(res)}`);
  const payer = env.sim.addPayer({ online: true });
  env.sim.pay(payer, res.plan.invoice, res.plan.tlcExpiryLimitMs);
  markPaymentSent(env.ctx, r.id, res.plan.paymentHash, "system");
  await observeHold(env.ctx, res.plan.holdId);
  return { rsvp: r, plan: res.plan, payer };
}

function holdRow(env: TestEnv, id: string) {
  return env.ctx.db.prepare("SELECT * FROM holds WHERE id = ?").get(id) as { state: string; destination_id: string | null; receiver: string };
}

function eventInput(env: TestEnv, extra: Record<string, unknown> = {}) {
  const start = env.clock.now() + 19 * HOUR;
  return {
    title: "Builders meetup",
    startsAt: start,
    endsAt: start + HOUR,
    timezone: "UTC",
    kind: "in_person" as const,
    place: "Room 1",
    capacity: 10,
    bondCkb: 100,
    releaseCutoffAt: start - 2 * HOUR,
    graceMinutes: 60,
    ...extra,
  };
}

describe("registering a destination", () => {
  it("runs the same connection test as the host's node, seals the token and finds the hub channel", async () => {
    const env = destEnv();
    const d = await register(env);
    expect(d).toMatchObject({ label: "Second receiving node", nodePubkey: env.destPubkey, hubChannelReady: true, reachable: true, liveHolds: 0, isDefault: false });
    // The probe ran on the destination node, and nothing on the host's own node.
    expect(env.sim.calls.filter((c) => c.node === "dest").map((c) => c.method).slice(0, 4)).toEqual(["node_info", "new_invoice", "cancel_invoice", "get_invoice"]);
    expect(calls(env, "host")).toBe(0);
    const row = getDestination(env.ctx, d.id)!;
    expect(row.node_token_enc).not.toContain("dest-biscuit-token");
    expect(env.ctx.box.open(row.node_token_enc!, `host-token:${env.host.id}`)).toBe("dest-biscuit-token");
    const audit = env.ctx.db.prepare("SELECT detail FROM audit_log WHERE entity = 'destination'").all() as { detail: string }[];
    expect(audit.map((a) => a.detail).join()).not.toContain("dest-biscuit-token");
  });

  it("refuses private addresses, unreachable nodes, the host's own node, duplicates and demo accounts", async () => {
    const env = destEnv();
    for (const rpcUrl of ["https://10.1.2.3:8227/", "https://169.254.169.254/", "http://node.example.org/", "file:///etc/passwd"]) {
      await expect(addDestination(env.ctx, env.host, { label: "x", rpcUrl, token: "t" })).rejects.toMatchObject({ status: 400, code: "bad_node_url" });
    }
    expect(env.sim.calls).toHaveLength(0);

    env.sim.faults.set("dest", { unreachable: true });
    const down = await addDestination(env.ctx, env.host, { label: "Down", rpcUrl: DEST_URL, token: "t" }, { transport: env.sim.transport("dest") });
    expect(down).toMatchObject({ destination: null, result: { ok: false, error: expect.stringMatching(/Could not reach/) } });
    env.sim.faults.delete("dest");

    await expect(addDestination(env.ctx, env.host, { label: "Mine", rpcUrl: DEST_URL, token: "t" }, { transport: env.sim.transport("host") })).rejects.toMatchObject({
      status: 409,
      code: "own_node",
    });
    await register(env);
    await expect(register(env, "Again")).rejects.toMatchObject({ status: 409, code: "already_added" });
    expect(env.ctx.db.prepare("SELECT COUNT(*) AS n FROM host_destinations").get()).toEqual({ n: 1 });

    const demo = seedHost(env, { email: `demo-${env.clock.now()}@demo.vowd` });
    await expect(addDestination(env.ctx, demo, { label: "x", rpcUrl: DEST_URL, token: "t" }, { transport: env.sim.transport("dest") })).rejects.toMatchObject({
      status: 403,
      code: "demo_no_destinations",
    });
  });
});

describe("choosing a destination per event", () => {
  it("validates the choice, applies the host default to new events only and labels the event page", async () => {
    const env = destEnv();
    const d = await register(env);
    const own = createEvent(env.ctx, env.host, eventInput(env));
    expect(own.destination_id).toBeNull();

    const chosen = createEvent(env.ctx, env.host, eventInput(env, { destinationId: d.id }));
    expect(chosen.destination_id).toBe(d.id);
    expect(chosen.receiver).toBe("host");

    // Another host's destination, a removed one, or a made-up id are refused.
    const other = seedHost(env);
    expect(() => createEvent(env.ctx, other, eventInput(env, { destinationId: d.id }))).toThrow(expect.objectContaining({ code: "bad_destination" }));
    expect(() => createEvent(env.ctx, env.host, eventInput(env, { destinationId: "nope" }))).toThrow(expect.objectContaining({ code: "bad_destination" }));

    // The default is preselected for new events; an explicit null still means the host's node.
    const host = setDefaultDestination(env.ctx, env.host, d.id);
    expect(createEvent(env.ctx, host, eventInput(env)).destination_id).toBe(d.id);
    expect(createEvent(env.ctx, host, eventInput(env, { destinationId: null })).destination_id).toBeNull();
    expect(getEventRow(env, own.id).destination_id).toBeNull(); // existing events untouched

    await publishEvent(env.ctx, host, getEventRow(env, chosen.id));
    const page = await publicEventDto(env.ctx, chosen.slug);
    expect(page.keptBondGoesTo).toEqual({ kind: "destination", label: "Second receiving node" });
    // The demo-node label belongs to the host's own node, not to a destination.
    expect(page.receiverLabel).toBe("host_node");
    expect(JSON.stringify(page)).not.toContain(DEST_URL);
    expect(JSON.stringify(page)).not.toContain(env.destPubkey);
    await publishEvent(env.ctx, host, getEventRow(env, own.id));
    expect((await publicEventDto(env.ctx, own.slug)).keptBondGoesTo).toEqual({ kind: "host", label: env.host.name });
    const dto = await hostEventDto(env.ctx, getEventRow(env, chosen.id), host);
    expect(dto.destinationId).toBe(d.id);
    // Every place that tells guests who keeps a no-show's bond follows the destination.
    expect(lumaSnippet(dto)).toContain("If you do not show, it goes to Second receiving node.");
    expect(noShowSentence(env.ctx, getEventRow(env, chosen.id))).toBe("Do not show and it goes to Second receiving node.");
    expect(buildIcs(getEventRow(env, chosen.id), { publicUrl: "http://x", now: env.clock.now(), noShow: noShowSentence(env.ctx, getEventRow(env, chosen.id)) })).toContain("it goes to Second receiving node");
    expect(noShowSentence(env.ctx, getEventRow(env, own.id))).toBe("Do not show and the host keeps it.");
  });

  it("publishing needs a ready hub channel to the destination", async () => {
    const env = destEnv();
    const id = "d-no-channel";
    env.ctx.db
      .prepare("INSERT INTO host_destinations (id, host_id, label, node_rpc_url, node_pubkey, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, env.host.id, "Channel opening", OTHER_URL, "03" + "cd".repeat(32), env.clock.now());
    const ev = createEvent(env.ctx, env.host, eventInput(env, { destinationId: id }));
    await expect(publishEvent(env.ctx, env.host, ev)).rejects.toMatchObject({ status: 409, code: "destination_channel_pending" });
    expect(getEventRow(env, ev.id).status).toBe("draft");
  });

  it("a fallback-mode host can send kept bonds to a destination without Vowd's custody", async () => {
    const env = destEnv({ mode: "fallback", node_rpc_url: null, node_pubkey: null, hub_channel_id: null, hub_channel_outpoint: null, is_demo_node: 0 });
    const d = await register(env);
    const ev = await publishEvent(env.ctx, env.host, createEvent(env.ctx, env.host, eventInput(env, { destinationId: d.id })));
    expect(ev.receiver).toBe("host");
    const g = await lockPay(env, ev);
    expect(g.plan.receiver).toBe("host");
    expect(holdRow(env, g.plan.holdId)).toMatchObject({ state: "held", receiver: "host", destination_id: d.id });
    expect((await publicEventDto(env.ctx, ev.slug)).receiverLabel).toBe("host_node");
  });
});

describe("holds on a destination", () => {
  it("are created, released and settled on the destination node", async () => {
    const env = destEnv();
    const d = await register(env);
    const ev = seedEvent(env, env.host, { destination_id: d.id });
    const hostBefore = env.sim.receiverBalance("host");
    const destBefore = env.sim.receiverBalance("dest");

    const a = await lockPay(env, ev);
    expect(a.plan.receiverPubkey).toBe(env.destPubkey);
    // The hop hint names the hub's channel to the destination.
    expect(JSON.stringify(a.plan.sendPayment.hop_hints)).toContain(JSON.parse(getDestination(env.ctx, d.id)!.hub_channel_outpoint!).tx_hash);
    expect(holdRow(env, a.plan.holdId)).toMatchObject({ state: "held", destination_id: d.id });
    expect(calls(env, "dest", "new_invoice")).toBe(2); // the probe and this hold
    expect(calls(env, "host")).toBe(0);

    const b = await lockPay(env, ev);
    const c = recordCheckin(env.ctx, { rsvpId: a.rsvp.id, method: "door_scan" }, "door:test");
    expect(c.ok).toBe(true);
    await flushCheckinCancels(env.ctx, c.ok && !c.duplicate ? c.holdIds : [], "door:test");
    expect(holdRow(env, a.plan.holdId).state).toBe("cancelled");
    expect(await invoiceStatus(env, "dest", a.plan.paymentHash)).toBe("Cancelled");
    expect(env.sim.payerPayment(a.payer, a.plan.paymentHash)?.status).toBe("Failed");

    env.clock.advance(ev.ends_at + ev.grace_minutes * 60_000 - env.clock.now() + 1000);
    env.sim.tick();
    await runSettlement(env.ctx);
    expect(holdRow(env, b.plan.holdId).state).toBe("settled");
    expect(await invoiceStatus(env, "dest", b.plan.paymentHash)).toBe("Paid");
    expect(env.sim.receiverBalance("dest") - destBefore).toBe(100n * CKB);
    expect(env.sim.receiverBalance("host")).toBe(hostBefore);
    expect(calls(env, "host")).toBe(0);
  });

  it("the live-hold cap applies per receiving node", async () => {
    const env = destEnv({ live_hold_cap: 1 });
    const d = await register(env);
    const own = seedEvent(env, env.host);
    const dest = seedEvent(env, env.host, { destination_id: d.id });
    await lockPay(env, own);
    await lockPay(env, dest); // another node: still room
    expect(liveHoldsOnNode(env.ctx, env.hostNodePubkey)).toBe(1);
    expect(liveHoldsOnNode(env.ctx, env.destPubkey)).toBe(1);
    const r = seedRsvp(env, dest);
    expect(await startLock(env.ctx, r.id, "system")).toEqual({ ok: false, reason: "host_cap_reached" });
  });
});

describe("changes never strand a hold", () => {
  it("refuses changing an event's destination or removing a destination while holds on it are live", async () => {
    const env = destEnv();
    const d = await register(env);
    const second = await register(env, "Third receiving node", OTHER_URL, "other");
    const ev = seedEvent(env, env.host, { destination_id: d.id });
    const g = await lockPay(env, ev);

    await expect(updateEvent(env.ctx, env.host, getEventRow(env, ev.id), { destinationId: second.id })).rejects.toThrow(expect.objectContaining({ status: 409, code: "live_holds" }));
    await expect(updateEvent(env.ctx, env.host, getEventRow(env, ev.id), { destinationId: null })).rejects.toThrow(expect.objectContaining({ code: "live_holds" }));
    expect(() => removeDestination(env.ctx, env.host, d.id)).toThrow(expect.objectContaining({ code: "live_holds" }));
    expect(getEventRow(env, ev.id).destination_id).toBe(d.id);

    // Once the hold is released the event may move on; the old hold keeps its own node.
    const c = recordCheckin(env.ctx, { rsvpId: g.rsvp.id, method: "door_scan" }, "door:test");
    await flushCheckinCancels(env.ctx, c.ok && !c.duplicate ? c.holdIds : [], "door:test");
    await updateEvent(env.ctx, env.host, getEventRow(env, ev.id), { destinationId: second.id });
    expect(getEventRow(env, ev.id).destination_id).toBe(second.id);
    expect(holdRow(env, g.plan.holdId).destination_id).toBe(d.id);
    // An open event still sends kept bonds to `second`, so it cannot be removed; `d` now can.
    expect(() => removeDestination(env.ctx, env.host, second.id)).toThrow(expect.objectContaining({ code: "in_use" }));
    removeDestination(env.ctx, env.host, d.id);
    expect((await listDestinationDtos(env.ctx, env.host)).map((x) => x.id)).toEqual([second.id]);
    expect(() => createEvent(env.ctx, env.host, eventInput(env, { destinationId: d.id }))).toThrow(expect.objectContaining({ code: "bad_destination" }));
    // The removed destination's hold still reads from its own node.
    await observeHold(env.ctx, g.plan.holdId);
    expect(env.sim.calls.filter((x) => x.node === "dest" && x.method === "get_invoice").length).toBeGreaterThan(0);
  });

  it("a hold resolves on the node it was created on after the host default changes", async () => {
    const env = destEnv();
    const d = await register(env);
    const ownEv = seedEvent(env, env.host);
    const h1 = await lockPay(env, ownEv); // on the host's own node

    let host = setDefaultDestination(env.ctx, env.host, d.id);
    const destEv = await publishEvent(env.ctx, host, createEvent(env.ctx, host, eventInput(env)));
    expect(destEv.destination_id).toBe(d.id);
    const h2 = await lockPay(env, destEv); // on the destination
    host = setDefaultDestination(env.ctx, host, null);

    const destCallsBefore = calls(env, "dest");
    await requestSettle(env.ctx, h1.plan.holdId, "worker");
    expect(holdRow(env, h1.plan.holdId).state).toBe("settled");
    expect(await invoiceStatus(env, "host", h1.plan.paymentHash)).toBe("Paid");
    expect(calls(env, "dest")).toBe(destCallsBefore); // never asked the wrong node

    const hostCallsBefore = calls(env, "host");
    const c = recordCheckin(env.ctx, { rsvpId: h2.rsvp.id, method: "door_scan" }, "door:test");
    await flushCheckinCancels(env.ctx, c.ok && !c.duplicate ? c.holdIds : [], "door:test");
    expect(holdRow(env, h2.plan.holdId).state).toBe("cancelled");
    expect(await invoiceStatus(env, "dest", h2.plan.paymentHash)).toBe("Cancelled");
    expect(calls(env, "host")).toBe(hostCallsBefore);
  });

  it("the host may switch their own node while only destination holds are live, and those still resolve", async () => {
    const env = destEnv();
    const d = await register(env);
    const ev = seedEvent(env, env.host, { destination_id: d.id });
    const g = await lockPay(env, ev);
    const { host } = await connectNode(env.ctx, env.host, { rpcUrl: OTHER_URL, token: "other-token" }, { transport: env.sim.transport("other") });
    expect(host.node_rpc_url).toBe(OTHER_URL);
    await requestSettle(env.ctx, g.plan.holdId, "worker");
    expect(await invoiceStatus(env, "dest", g.plan.paymentHash)).toBe("Paid");
  });
});

describe("restart", () => {
  it("reconciles live holds across the host's node and a destination", async () => {
    const env = destEnv();
    const d = await register(env);
    const ownEv = seedEvent(env, env.host);
    const destEv = seedEvent(env, env.host, { destination_id: d.id });

    // Paid while the worker was down: both still invoice_open in the database.
    const lockOnly = async (ev: EventRow) => {
      const r = seedRsvp(env, ev);
      const res = await startLock(env.ctx, r.id, "system");
      if (!res.ok || !("plan" in res)) throw new Error("lock failed");
      const payer = env.sim.addPayer({ online: true });
      env.sim.pay(payer, res.plan.invoice, res.plan.tlcExpiryLimitMs);
      markPaymentSent(env.ctx, r.id, res.plan.paymentHash, "system");
      return res.plan;
    };
    const p1 = await lockOnly(ownEv);
    const p2 = await lockOnly(destEv);
    // A settle that reached the destination node before the crash recorded it.
    const p3 = (await lockPay(env, destEv)).plan;
    env.sim.faults.set("dest", { unreachable: true });
    await requestSettle(env.ctx, p3.holdId, "worker");
    env.sim.faults.delete("dest");
    expect(holdRow(env, p3.holdId).state).toBe("settle_requested");
    const preimage = env.ctx.box.open(
      (env.ctx.db.prepare("SELECT preimage_enc FROM holds WHERE id = ?").get(p3.holdId) as { preimage_enc: string }).preimage_enc,
      `preimage:${p3.paymentHash}`,
    );
    await env.sim.transport("dest").call("settle_invoice", [{ payment_hash: p3.paymentHash, payment_preimage: preimage }]);

    // The worker restarts: a fresh Fiber gateway (no cached node clients) on the same database.
    env.ctx.fiber = gateway(env, { [HOST_URL]: "host", [DEST_URL]: "dest", [OTHER_URL]: "other" });
    env.clock.advance(5 * 60_000);
    const rep = await runReconcile(env.ctx);
    expect(rep.summary).toMatchObject({ rebuilt: 3, changed: 3, unreadable: 0 });
    expect(holdRow(env, p1.holdId)).toMatchObject({ state: "held", destination_id: null });
    expect(holdRow(env, p2.holdId)).toMatchObject({ state: "held", destination_id: d.id });
    expect(holdRow(env, p3.holdId).state).toBe("settled");
    expect(env.sim.calls.some((c) => c.node === "host" && c.method === "get_invoice")).toBe(true);
    expect(env.sim.calls.some((c) => c.node === "dest" && c.method === "get_invoice")).toBe(true);
  });
});

describe("routes", () => {
  it("list, add, set the default and remove through the host API", async () => {
    const env = destEnv();
    holder.ctx = env.ctx;
    const s = createSession(env.ctx, env.host.id);
    {
      const req = (method: string, path: string, body?: unknown, csrf = s.csrfToken) =>
        new Request(`http://localhost:41041${path}`, {
          method,
          headers: { cookie: `${SESSION_COOKIE}=${s.token}`, origin: "http://localhost:41041", "x-csrf-token": csrf, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      // CSRF is required for changes, and a bad address is refused before any request.
      expect((await route.POST(req("POST", "/api/host/destinations", { label: "x", rpcUrl: DEST_URL, token: "t" }, "wrong"))).status).toBe(403);
      const bad = await route.POST(req("POST", "/api/host/destinations", { label: "x", rpcUrl: "https://10.0.0.1/", token: "t" }));
      expect(bad.status).toBe(400);
      const noLabel = await route.POST(req("POST", "/api/host/destinations", { label: " ", rpcUrl: DEST_URL, token: "t" }));
      expect(noLabel.status).toBe(400);
      const twoLines = await route.POST(req("POST", "/api/host/destinations", { label: "A\nB", rpcUrl: DEST_URL, token: "t" }));
      expect(twoLines.status).toBe(400);

      const d = await register(env);
      const list = (await (await route.GET(req("GET", "/api/host/destinations"))).json()) as { destinations: { id: string }[]; defaultDestinationId: string | null };
      expect(list).toMatchObject({ destinations: [{ id: d.id }], defaultDestinationId: null });
      const patched = await route.PATCH(req("PATCH", "/api/host/destinations", { destinationId: d.id }));
      expect(((await patched.json()) as { host: { defaultDestinationId: string } }).host.defaultDestinationId).toBe(d.id);
      const del = await byId.DELETE(req("DELETE", `/api/host/destinations/${d.id}`), { params: Promise.resolve({ id: d.id }) });
      expect(del.status).toBe(200);
      expect((env.ctx.db.prepare("SELECT default_destination_id AS v FROM hosts WHERE id = ?").get(env.host.id) as { v: string | null }).v).toBeNull();
    }
  });
});

function getEventRow(env: TestEnv, id: string): EventRow {
  return env.ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(id) as EventRow;
}
