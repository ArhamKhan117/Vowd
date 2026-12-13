import { describe, expect, it } from "vitest";
import { decodeTicketQr, ticketTokenMessage } from "@/lib/shared/signing";
import { getHold, requestCancel } from "@/lib/server/services/holds";
import { listReceipts, verifyLog } from "@/lib/server/services/receipts";
import { lockRsvp, lockSent, openDispute, releaseRsvp, reportLatency } from "@/lib/server/services/rsvps";
import { buildTicket } from "@/lib/server/services/tickets";
import { HOUR, makeTestEnv, seedEvent, seedHost, type TestEnv } from "../../helpers/ctx";
import { TESTNET_ADDRESS, apiRequest, httpError, lockAndHold, makeGuestKeys, rsvpAs, rsvpRow, withMode, type TestGuest } from "./helpers";
import { registerGuestNode } from "@/lib/server/services/guest-nodes";

const CKB = 100_000_000n;

function lock(env: TestEnv, g: TestGuest, ctx = env.ctx) {
  return lockRsvp(ctx, apiRequest(`/api/rsvps/${g.rsvpId}/lock`, { method: "POST", secret: g.rsvpSecret }), g.rsvpId);
}

function release(env: TestEnv, g: TestGuest) {
  return releaseRsvp(env.ctx, apiRequest(`/api/rsvps/${g.rsvpId}/release`, { method: "POST", secret: g.rsvpSecret }), g.rsvpId);
}

async function register(env: TestEnv, g: TestGuest, ctx = env.ctx) {
  return registerGuestNode(
    ctx,
    apiRequest("/api/guest-nodes", { body: { rsvpId: g.rsvpId, nodePubkey: env.sim.addPayer(), ckbAddress: TESTNET_ADDRESS }, secret: g.rsvpSecret }),
  );
}

describe("lock and lock-sent", () => {
  it("happy path: plan with a pinned window, payment through the simulator, signed QR, held ticket", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const g = await rsvpAs(env.ctx, ev);
    const before = rsvpRow(env.ctx, g.rsvpId).version;
    const { plan, payer, ticket } = await lockAndHold(env, ev, g);
    expect(plan.receiver).toBe("host");
    expect(plan.amountShannons).toBe(String(100n * CKB));
    expect(plan.sendPayment.tlc_expiry_limit).toBe(`0x${plan.tlcExpiryLimitMs.toString(16)}`);
    expect(plan.sendPayment.hop_hints?.[0]?.fee_rate).toBe("0x0");
    expect(ticket.status).toBe("held");
    expect(ticket.hold?.state).toBe("held");
    expect(ticket.hold?.paymentHash).toBe(plan.paymentHash);
    expect(ticket.hold?.statusSource).toBe("get_invoice on host node");
    expect(ticket.hold?.invoiceStatus).toBe("Received");
    expect(ticket.callLink).toBe("https://meet.jit.si/vowd-test");
    expect(ticket.seatLeaseExpiresAt).toBeNull();
    expect(ticket.version).toBeGreaterThan(before);
    const qr = decodeTicketQr(ticket.ticketQr ?? "");
    expect(qr).toMatchObject({ e: ev.id, t: g.ticketId, h: plan.paymentHash });
    expect(env.sim.payerBalance(payer)).toBe(300n * CKB);
  });

  it("refuses lock-sent with a bad signature and records nothing", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const g = await rsvpAs(env.ctx, ev);
    await register(env, g);
    const res = await lock(env, g);
    if (res.status !== "ready") throw new Error("no plan");
    const other = await makeGuestKeys();
    const send = (ticketSignature: string, paymentHash = res.plan.paymentHash) =>
      lockSent(env.ctx, apiRequest(`/api/rsvps/${g.rsvpId}/lock-sent`, { body: { paymentHash, ticketSignature }, secret: g.rsvpSecret }), g.rsvpId);
    const message = ticketTokenMessage({ eventId: ev.id, ticketId: g.ticketId, paymentHash: res.plan.paymentHash });
    const foreign = await httpError(async () => send(await other.sign(message)));
    expect(foreign.status).toBe(400);
    expect(foreign.code).toBe("bad_signature");
    const wrongMessage = await httpError(async () => send(await g.keys.sign(message + "x")));
    expect(wrongMessage.code).toBe("bad_signature");
    const unknown = await httpError(async () => send(await g.keys.sign(message), "0x" + "ab".repeat(32)));
    expect(unknown.status).toBe(404);
    expect(getHold(env.ctx, res.plan.holdId)?.payment_sent_at).toBeNull();
    expect(buildTicket(env.ctx, g.rsvpId).ticketQr).toBeNull();
  });

  it("never asks the guest to pay twice: a sent payment answers 'awaiting'", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const g = await rsvpAs(env.ctx, ev);
    await register(env, g);
    const first = await lock(env, g);
    if (first.status !== "ready") throw new Error("no plan");
    const again = await lock(env, g);
    expect(again).toMatchObject({ status: "ready", reused: true });
    const signature = await g.keys.sign(ticketTokenMessage({ eventId: ev.id, ticketId: g.ticketId, paymentHash: first.plan.paymentHash }));
    const t = await lockSent(
      env.ctx,
      apiRequest(`/api/rsvps/${g.rsvpId}/lock-sent`, { body: { paymentHash: first.plan.paymentHash, ticketSignature: signature }, secret: g.rsvpSecret }),
      g.rsvpId,
    );
    expect(t.status).toBe("securing");
    expect(t.ticketQr).not.toBeNull();
    expect(await lock(env, g)).toEqual({ status: "awaiting", holdId: first.plan.holdId, paymentHash: first.plan.paymentHash });
  });

  it("maps refusals: lock window (423), waitlisted, wallet not ready, payments paused", async () => {
    const env = makeTestEnv();
    const host = seedHost(env);
    const far = seedEvent(env, host, { starts_at: env.clock.now() + 100 * HOUR, ends_at: env.clock.now() + 101 * HOUR, release_cutoff_at: env.clock.now() + 90 * HOUR });
    const g = await rsvpAs(env.ctx, far);
    const early = await httpError(() => lock(env, g));
    expect(early.status).toBe(423);
    expect(early.code).toBe("outside_lock_window");
    expect(early.message).toBe("Holds open 72 hours before the start");
    expect(early.extra.opensAt).toBe(far.starts_at - 72 * HOUR);

    const full = seedEvent(env, host, { capacity: 1 });
    await rsvpAs(env.ctx, full);
    const w = await rsvpAs(env.ctx, full);
    expect((await httpError(() => lock(env, w))).code).toBe("waitlisted");

    const ev = seedEvent(env, host);
    const t = await rsvpAs(env.ctx, ev);
    const testnet = withMode(env.ctx, "testnet");
    const notReady = await httpError(() => lock(env, t, testnet));
    expect(notReady.status).toBe(409);
    expect(notReady.code).toBe("wallet_not_ready");

    env.ctx.db.prepare("INSERT INTO system_state (key, value, updated_at) VALUES ('payments_paused', '1', 0)").run();
    const paused = await httpError(() => lock(env, t));
    expect(paused.status).toBe(503);
    expect(paused.message).toBe("Payments paused, try again shortly");
    expect(buildTicket(env.ctx, t.rsvpId).notices).toContain("Payments paused, your hold is safe.");
  });

  it("maps an unreachable receiving node to 503 and puts the RSVP back to needs_setup", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const g = await rsvpAs(env.ctx, ev);
    env.sim.faults.set("host", { unreachable: true });
    const err = await httpError(() => lock(env, g));
    expect(err.status).toBe(503);
    expect(err.code).toBe("node_unavailable");
    expect(buildTicket(env.ctx, g.rsvpId).status).toBe("needs_setup");
    expect(buildTicket(env.ctx, g.rsvpId).hold).toBeNull();
  });
});

describe("release", () => {
  it("before the cutoff: the hold is cancelled, nothing moved, and the seat goes to the waitlist", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 1 });
    const g = await rsvpAs(env.ctx, ev);
    const w = await rsvpAs(env.ctx, ev);
    const { plan, payer } = await lockAndHold(env, ev, g);
    const t = await release(env, g);
    expect(t.status).toBe("released");
    expect(t.hold?.state).toBe("cancelled");
    expect(t.hold?.cancelReason).toBe("free_release");
    expect(t.ticketQr).toBeNull();
    expect(env.sim.payerPayment(payer, plan.paymentHash)?.status).toBe("Failed");
    expect(env.sim.payerBalance(payer)).toBe(400n * CKB);
    expect(env.sim.receiverBalance("host")).toBe(100n * CKB);
    expect(rsvpRow(env.ctx, w.rsvpId).state).toBe("offered");
    const log = listReceipts(env.ctx, ev.id);
    expect(log.map((r) => r.outcome)).toEqual(["released"]);
    expect(verifyLog(env.ctx.log.publicKeyB64u, log).ok).toBe(true);
    // A second tap is harmless.
    expect((await release(env, g)).status).toBe("released");
  });

  it("after the cutoff: released late, the hold stays for settlement, the seat still moves on", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 1 });
    const g = await rsvpAs(env.ctx, ev);
    const w = await rsvpAs(env.ctx, ev);
    const { plan } = await lockAndHold(env, ev, g);
    env.clock.advance(ev.release_cutoff_at - env.clock.now() + 1);
    const t = await release(env, g);
    expect(t.status).toBe("released_late");
    expect(t.lateRelease).toBe(true);
    expect(getHold(env.ctx, plan.holdId)?.state).toBe("held");
    expect(rsvpRow(env.ctx, w.rsvpId).state).toBe("offered");
    expect(listReceipts(env.ctx, ev.id)).toHaveLength(0);
  });

  it("records the release latency once and counts it in the funnel", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const g = await rsvpAs(env.ctx, ev);
    const { plan } = await lockAndHold(env, ev, g);
    const report = (latencyMs: number) =>
      reportLatency(
        env.ctx,
        apiRequest(`/api/rsvps/${g.rsvpId}/latency`, {
          body: { paymentHash: plan.paymentHash, latencyMs, balanceBefore: "30000000000", balanceAfter: "40000000000" },
          secret: g.rsvpSecret,
        }),
        g.rsvpId,
      );
    expect((await httpError(() => report(412))).code).toBe("not_released");
    await release(env, g);
    expect((await report(412)).hold?.releaseLatencyMs).toBe(412);
    expect((await report(999)).hold?.releaseLatencyMs).toBe(412);
    const funnel = env.ctx.db.prepare("SELECT kind, duration_ms, session FROM funnel_events WHERE event_id = ?").all(ev.id) as {
      kind: string;
      duration_ms: number;
      session: string;
    }[];
    expect(funnel).toEqual([{ kind: "release_latency", duration_ms: 412, session: expect.stringMatching(/^lat-[0-9a-f]{16}$/) }]);
  });

  it("a dispute is stored once, raises a host alarm, and only applies to a hold that can be kept", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { starts_at: env.clock.now() + 10 * 60_000, ends_at: env.clock.now() + 55 * 60_000, release_cutoff_at: env.clock.now() - HOUR });
    const g = await rsvpAs(env.ctx, ev);
    const send = () => openDispute(env.ctx, apiRequest(`/api/rsvps/${g.rsvpId}/dispute`, { body: { reason: "I was there, at the back" }, secret: g.rsvpSecret }), g.rsvpId);
    expect((await httpError(send)).code).toBe("nothing_to_dispute");
    await lockAndHold(env, ev, g);
    await send();
    await send();
    const disputes = env.ctx.db.prepare("SELECT reason FROM disputes").all() as { reason: string }[];
    expect(disputes).toEqual([{ reason: "I was there, at the back" }]);
    const alarm = env.ctx.db.prepare("SELECT level, message FROM alarms WHERE scope = 'event' AND scope_id = ?").get(ev.id) as { level: string; message: string };
    expect(alarm).toEqual({ level: "warn", message: `Ticket ${g.ticketId} disputes its outcome` });
  });
});

describe("ticket view", () => {
  it("shows reliability across hosts and the no-check-ins notice", async () => {
    const env = makeTestEnv();
    const ev1 = seedEvent(env, seedHost(env));
    const ev2 = seedEvent(env, seedHost(env));
    const ev3 = seedEvent(env, seedHost(env));
    const a = await rsvpAs(env.ctx, ev1, { email: "rel@example.org" });
    const b = await rsvpAs(env.ctx, ev2, { email: "rel@example.org" });
    const c = await rsvpAs(env.ctx, ev3, { email: "rel@example.org" });
    env.ctx.db.prepare("UPDATE rsvps SET state = 'checked_in' WHERE id IN (?, ?)").run(a.rsvpId, b.rsvpId);
    env.ctx.db.prepare("UPDATE rsvps SET state = 'kept' WHERE id = ?").run(c.rsvpId);
    expect(buildTicket(env.ctx, a.rsvpId).reliability).toEqual({ attended: 2, total: 3 });
    env.ctx.db.prepare("UPDATE events SET no_checkin_alerted_at = 1 WHERE id = ?").run(ev3.id);
    expect(buildTicket(env.ctx, c.rsvpId).notices).toEqual(["No check-ins were recorded, so nothing will be kept."]);
    expect(buildTicket(env.ctx, c.rsvpId).status).toBe("kept");
  });

  it("drops the QR once a re-lock starts, so the door never sees a stale payment hash", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    const g = await rsvpAs(env.ctx, ev);
    const first = await lockAndHold(env, ev, g);
    expect(first.ticket.ticketQr).not.toBeNull();
    await requestCancel(env.ctx, first.plan.holdId, "relock", "system");
    expect(buildTicket(env.ctx, g.rsvpId).status).toBe("needs_setup");
    const again = await lock(env, g);
    if (again.status !== "ready") throw new Error("no plan");
    expect(again.plan.paymentHash).not.toBe(first.plan.paymentHash);
    const t = buildTicket(env.ctx, g.rsvpId);
    expect(t.status).toBe("securing");
    expect(t.ticketQr).toBeNull();
  });
});

