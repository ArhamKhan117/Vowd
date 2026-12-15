// Trusted guests: the host may skip the bond for guests whose wallet has a good record (at least N
// checked-in events and nothing ever kept). The record belongs to the passkey-bound wallet, and
// claiming it needs a signature by an earlier ticket key of that wallet, so a typed email never
// borrows anyone's record. A waived seat has no hold; a waived no-show is logged with nothing to
// settle and ends the wallet's trusted status.
import { describe, expect, it } from "vitest";
import { runSettlement } from "@/lib/server/jobs/settle";
import type { EventRow } from "@/lib/server/db/rows";
import { WAIVED_QR_HASH, waiverProofMessage } from "@/lib/shared/bond";
import { decodeTicketQr, ticketTokenMessage } from "@/lib/shared/signing";
import { approveRequest } from "@/lib/server/services/approvals";
import { buildDashboard } from "@/lib/server/services/dashboard";
import { flushCheckinCancels, liveHoldsForRsvp, recordCheckin } from "@/lib/server/services/holds";
import { registerGuestNode } from "@/lib/server/services/guest-nodes";
import { quorumCount } from "@/lib/server/services/quorum";
import { listReceipts, verifyLog } from "@/lib/server/services/receipts";
import { lockRsvp, releaseRsvp } from "@/lib/server/services/rsvps";
import { buildTicket } from "@/lib/server/services/tickets";
import { claimWaiver, qualifiesForWaiver, walletRecord } from "@/lib/server/services/trusted";
import { eventInputSchema, markExpiryDemo } from "@/lib/server/services/events";
import { seatsTaken } from "@/lib/server/services/waitlist";
import { scanTicket } from "@/lib/server/services/door";
import { statusView } from "@/lib/client/ticket-status";
import { TESTNET_ADDRESS, apiRequest, httpError, lockAndHold, makeGuestKeys, rsvpAs, type TestGuest } from "../api/guest/helpers";
import { hostEnv, rsvpState, seedEvent, type HostEnv } from "../api/host/helpers";
import { HOUR, seedRsvp } from "../helpers/ctx";

const MIN = 60_000;

function event(env: HostEnv, over: Partial<EventRow> = {}): EventRow {
  const start = env.clock.now() + 19 * HOUR;
  return seedEvent(env, env.host, {
    kind: "in_person",
    place: "iHub",
    capacity: 5,
    starts_at: start,
    ends_at: start + HOUR,
    release_cutoff_at: start - 2 * HOUR,
    grace_minutes: 30,
    ...over,
  });
}

async function register(env: HostEnv, g: TestGuest, nodePubkey: string, proof?: { rsvpId: string; rsvpSecret: string }) {
  return registerGuestNode(
    env.ctx,
    apiRequest("/api/guest-nodes", { body: { rsvpId: g.rsvpId, nodePubkey, ckbAddress: TESTNET_ADDRESS, ...(proof ? { proof } : {}) }, secret: g.rsvpSecret }),
  );
}

async function checkIn(env: HostEnv, rsvpId: string) {
  const res = recordCheckin(env.ctx, { rsvpId, method: "name" }, "system");
  if (!res.ok || res.duplicate || res.late) throw new Error(`check-in failed: ${JSON.stringify(res)}`);
  await flushCheckinCancels(env.ctx, res.holdIds, "system");
}

/**
 * One wallet (a sim payer) checked in to `n` events under one email. Returns the ticket that
 * created the wallet (the only one accepted as proof) as `last`, and the latest as `latest`.
 */
async function buildRecord(env: HostEnv, email: string, n: number): Promise<{ payer: string; last: TestGuest; latest: TestGuest }> {
  let payer: string | null = null;
  let first: TestGuest | null = null;
  let last: TestGuest | null = null;
  for (let i = 0; i < n; i++) {
    const e = event(env);
    const g = await rsvpAs(env.ctx, e, { email });
    if (payer === null) {
      ({ payer } = await lockAndHold(env, e, g));
    } else {
      await register(env, g, payer);
      const lock = await lockRsvp(env.ctx, apiRequest(`/api/rsvps/${g.rsvpId}/lock`, { method: "POST", secret: g.rsvpSecret }), g.rsvpId);
      if (lock.status !== "ready") throw new Error("lock");
      env.sim.pay(payer, lock.plan.invoice, lock.plan.tlcExpiryLimitMs);
      const { lockSent } = await import("@/lib/server/services/rsvps");
      const sig = await g.keys.sign(ticketTokenMessage({ eventId: e.id, ticketId: g.ticketId, paymentHash: lock.plan.paymentHash }));
      await lockSent(env.ctx, apiRequest(`/api/rsvps/${g.rsvpId}/lock-sent`, { body: { paymentHash: lock.plan.paymentHash, ticketSignature: sig }, secret: g.rsvpSecret }), g.rsvpId);
    }
    await checkIn(env, g.rsvpId);
    first ??= g;
    last = g;
  }
  return { payer: payer!, last: first!, latest: last! };
}

async function claim(env: HostEnv, g: TestGuest, prior: TestGuest, eventId: string, signer = prior.keys) {
  const signature = await signer.sign(waiverProofMessage({ rsvpId: g.rsvpId, priorRsvpId: prior.rsvpId }));
  const ticketSignature = await g.keys.sign(ticketTokenMessage({ eventId, ticketId: g.ticketId, paymentHash: WAIVED_QR_HASH }));
  return claimWaiver(env.ctx, apiRequest(`/api/rsvps/${g.rsvpId}/waive-bond`, { body: { proof: { rsvpId: prior.rsvpId, signature }, ticketSignature }, secret: g.rsvpSecret }), g.rsvpId);
}

function entries(env: HostEnv, eventId: string): string[] {
  return listReceipts(env.ctx, eventId).map((r) => {
    const b = JSON.parse(r.body) as { method: string; outcome: string };
    return `${b.method}:${b.outcome}`;
  });
}

describe("trusted guests: the bond is waived for a wallet with a good record", () => {
  it("a wallet with 2 check-ins and nothing kept reserves with no hold, keeps a valid QR and checks in", async () => {
    const env = hostEnv();
    const email = "ada@example.org";
    const { payer, last } = await buildRecord(env, email, 2);
    const node = env.ctx.db.prepare("SELECT guest_node_id FROM rsvps WHERE id = ?").get(last.rsvpId) as { guest_node_id: string };
    expect(walletRecord(env.ctx, node.guest_node_id)).toEqual({ checkedInEvents: 2, clean: true });

    const e = event(env, { trusted_waiver: 1, capacity: 2 });
    const g = await rsvpAs(env.ctx, e, { email });
    await register(env, g, payer);
    const t = await claim(env, g, last, e.id);
    expect(t).toMatchObject({ state: "waived", status: "waived", bondWaived: true, hold: null, seatLeaseExpiresAt: null });
    expect(decodeTicketQr(t.ticketQr!)?.h).toBe(WAIVED_QR_HASH);
    expect(statusView(t).body).toBe("No bond needed: your attendance record. Show this code at the door.");
    expect(liveHoldsForRsvp(env.ctx, g.rsvpId)).toEqual([]);
    expect(seatsTaken(env.ctx, e.id)).toBe(1);
    // No lock is possible on a waived seat.
    const err = await httpError(() => lockRsvp(env.ctx, apiRequest(`/api/rsvps/${g.rsvpId}/lock`, { method: "POST", secret: g.rsvpSecret }), g.rsvpId));
    expect(err.code).toBe("bad_state");
    // Claiming again is harmless.
    expect((await claim(env, g, last, e.id)).state).toBe("waived");

    const door = { event: e, doorTokenId: "door-1", label: "Door 1" } as Parameters<typeof scanTicket>[1];
    const scan = await scanTicket(env.ctx, door, t.ticketQr!);
    expect(scan).toMatchObject({ result: "checked_in", releaseStatus: "no_hold" });
    expect(rsvpState(env, g.rsvpId)).toBe("checked_in");
    expect(entries(env, e.id)).toEqual(["door_scan:released"]);
    // A check-in with no bond behind it does not add to the record (only a held bond released by
    // a check-in does), so a waived seat never builds trust on itself.
    expect(walletRecord(env.ctx, node.guest_node_id).checkedInEvents).toBe(2);

    // The host sees only that the bond was waived.
    const dash = await buildDashboard(env.ctx, env.host, e);
    const row = dash.rows.find((r) => r.rsvpId === g.rsvpId)!;
    expect(row).toMatchObject({ bondWaived: true, hold: null, ticketStatus: "checked_in" });
    expect(dash.counts.waived).toBe(1);
  });

  it("below the threshold, or with an event that does not offer it, the normal bond flow is unchanged", async () => {
    const env = hostEnv();
    const email = "bo@example.org";
    const { payer, last } = await buildRecord(env, email, 1);
    const e = event(env, { trusted_waiver: 1 });
    const g = await rsvpAs(env.ctx, e, { email });
    await register(env, g, payer);
    expect((await httpError(() => claim(env, g, last, e.id))).code).toBe("not_trusted");
    expect(rsvpState(env, g.rsvpId)).toBe("reserved");
    const lock = await lockRsvp(env.ctx, apiRequest(`/api/rsvps/${g.rsvpId}/lock`, { method: "POST", secret: g.rsvpSecret }), g.rsvpId);
    expect(lock.status).toBe("ready");

    const off = event(env);
    const h = await rsvpAs(env.ctx, off, { email });
    await register(env, h, payer);
    expect((await httpError(() => claim(env, h, last, off.id))).code).toBe("no_waiver");
  });

  it("a ticket linked to the wallet by email alone is no proof, even signed by its own key", async () => {
    const env = hostEnv();
    const email = "vic@example.org";
    const { payer, last, latest } = await buildRecord(env, email, 2);
    // The intruder books a plain event with the victim's email and their own ticket key, and
    // registers the victim's (public) node key: linked by email alone.
    const plain = event(env);
    const own = await rsvpAs(env.ctx, plain, { email });
    await register(env, own, payer);
    const e = event(env, { trusted_waiver: 1 });
    const intruder = await rsvpAs(env.ctx, e, { email });
    await register(env, intruder, payer);
    expect((await httpError(() => claim(env, intruder, own, e.id))).code).toBe("not_trusted");
    expect(rsvpState(env, intruder.rsvpId)).toBe("reserved");
    // A later ticket of the wallet is not accepted either (it may have been linked by email):
    // only the ticket that created the wallet proves it, and that one works.
    expect(latest.rsvpId).not.toBe(last.rsvpId);
    const e2 = event(env, { trusted_waiver: 1 });
    const g = await rsvpAs(env.ctx, e2, { email });
    await register(env, g, payer);
    expect((await httpError(() => claim(env, g, latest, e2.id))).code).toBe("not_trusted");
    expect((await claim(env, g, last, e2.id)).state).toBe("waived");
  });

  it("a typed email never borrows a record: the proof needs an earlier ticket key of the same wallet", async () => {
    const env = hostEnv();
    const email = "cy@example.org";
    const { payer, last } = await buildRecord(env, email, 2);
    const e = event(env, { trusted_waiver: 1 });
    // Someone else types Cy's email and registers Cy's (public) node key: linking is allowed for
    // the same email, but they hold none of Cy's ticket keys.
    const intruder = await rsvpAs(env.ctx, e, { email });
    await register(env, intruder, payer);
    const stranger = await makeGuestKeys();
    expect((await httpError(() => claim(env, intruder, last, e.id, stranger))).code).toBe("not_trusted");
    // Their own earlier ticket proves nothing about Cy's wallet either.
    const other = await rsvpAs(env.ctx, event(env), { email: "zed@example.org" });
    await lockAndHold(env, event(env), other).catch(() => undefined);
    expect((await httpError(() => claim(env, intruder, other, e.id))).code).toBe("not_trusted");
    expect(rsvpState(env, intruder.rsvpId)).toBe("reserved");
  });

  it("anything ever kept (a no-show, a late arrival) means no waiver", async () => {
    const env = hostEnv();
    const email = "di@example.org";
    const { payer, last } = await buildRecord(env, email, 2);
    // A no-show at a third event, kept at end plus grace.
    const e3 = event(env, { host_confirmed_at: null });
    const g3 = await rsvpAs(env.ctx, e3, { email });
    await register(env, g3, payer);
    const lock = await lockRsvp(env.ctx, apiRequest(`/api/rsvps/${g3.rsvpId}/lock`, { method: "POST", secret: g3.rsvpSecret }), g3.rsvpId);
    if (lock.status !== "ready") throw new Error("lock");
    env.sim.pay(payer, lock.plan.invoice, lock.plan.tlcExpiryLimitMs);
    const { lockSent } = await import("@/lib/server/services/rsvps");
    const sig = await g3.keys.sign(ticketTokenMessage({ eventId: e3.id, ticketId: g3.ticketId, paymentHash: lock.plan.paymentHash }));
    await lockSent(env.ctx, apiRequest(`/api/rsvps/${g3.rsvpId}/lock-sent`, { body: { paymentHash: lock.plan.paymentHash, ticketSignature: sig }, secret: g3.rsvpSecret }), g3.rsvpId);
    env.ctx.db.prepare("UPDATE events SET host_confirmed_at = ? WHERE id = ?").run(e3.starts_at, e3.id);
    env.clock.t = e3.ends_at + 31 * MIN;
    await runSettlement(env.ctx);
    expect(rsvpState(env, g3.rsvpId)).toBe("kept");

    const e = event(env, { trusted_waiver: 1 });
    const g = await rsvpAs(env.ctx, e, { email });
    await register(env, g, payer);
    expect((await httpError(() => claim(env, g, last, e.id))).code).toBe("not_trusted");
  });

  it("a waived no-show is logged with nothing to settle and loses trusted status from then on", async () => {
    const env = hostEnv();
    const email = "eve@example.org";
    const { payer, last } = await buildRecord(env, email, 2);
    const e = event(env, { trusted_waiver: 1 });
    const g = await rsvpAs(env.ctx, e, { email });
    await register(env, g, payer);
    await claim(env, g, last, e.id);
    // Someone else checks in, so the event took place.
    const other = await rsvpAs(env.ctx, e);
    await lockAndHold(env, e, other);
    await checkIn(env, other.rsvpId);
    const settles = env.sim.calls.filter((c) => c.method === "settle_invoice").length;

    env.clock.t = e.ends_at + e.grace_minutes * MIN;
    await runSettlement(env.ctx);
    expect(rsvpState(env, g.rsvpId)).toBe("no_show");
    expect(env.sim.calls.filter((c) => c.method === "settle_invoice").length).toBe(settles);
    expect(entries(env, e.id)).toEqual(["name:released", "no_show:no_bond"]);
    expect(verifyLog(env.ctx.log.publicKeyB64u, listReceipts(env.ctx, e.id)).ok).toBe(true);
    // Idempotent.
    await runSettlement(env.ctx);
    expect(entries(env, e.id)).toHaveLength(2);
    const t = buildTicket(env.ctx, g.rsvpId);
    expect(t.status).toBe("no_show");
    expect(statusView(t).headline).toBe("No check-in was recorded");

    const next = event(env, { trusted_waiver: 1, starts_at: env.clock.now() + 19 * HOUR, ends_at: env.clock.now() + 20 * HOUR, release_cutoff_at: env.clock.now() + 17 * HOUR });
    const g2 = await rsvpAs(env.ctx, next, { email });
    await register(env, g2, payer);
    expect((await httpError(() => claim(env, g2, last, next.id))).code).toBe("not_trusted");
  });

  it("a waived seat released after the cutoff is logged against the record; before it, it is free", async () => {
    const env = hostEnv();
    const email = "fay@example.org";
    const { payer, last } = await buildRecord(env, email, 2);
    const e = event(env, { trusted_waiver: 1, host_confirmed_at: null });
    const g = await rsvpAs(env.ctx, e, { email });
    await register(env, g, payer);
    await claim(env, g, last, e.id);
    env.clock.t = e.release_cutoff_at + MIN;
    const t = await releaseRsvp(env.ctx, apiRequest(`/api/rsvps/${g.rsvpId}/release`, { method: "POST", secret: g.rsvpSecret }), g.rsvpId);
    expect(t).toMatchObject({ status: "released_late", lateRelease: true });
    expect(seatsTaken(env.ctx, e.id)).toBe(0);
    env.ctx.db.prepare("UPDATE events SET host_confirmed_at = ? WHERE id = ?").run(e.starts_at, e.id);
    env.clock.t = e.ends_at + e.grace_minutes * MIN;
    await runSettlement(env.ctx);
    expect(entries(env, e.id)).toEqual(["late_release:no_bond"]);
    const node = (env.ctx.db.prepare("SELECT guest_node_id FROM rsvps WHERE id = ?").get(g.rsvpId) as { guest_node_id: string }).guest_node_id;
    expect(walletRecord(env.ctx, node).clean).toBe(false);
  });

  it("without evidence the event took place, nothing is logged against a waived guest", async () => {
    const env = hostEnv();
    const email = "gil@example.org";
    const { payer, last } = await buildRecord(env, email, 2);
    const e = event(env, { trusted_waiver: 1 });
    const g = await rsvpAs(env.ctx, e, { email });
    await register(env, g, payer);
    await claim(env, g, last, e.id);
    env.clock.t = e.ends_at + e.grace_minutes * MIN + MIN;
    await runSettlement(env.ctx);
    expect(rsvpState(env, g.rsvpId)).toBe("waived");
    expect(entries(env, e.id)).toEqual([]);
  });

  it("a waived seat counts toward the minimum from the waiver, and one wallet gets one waived seat per event", async () => {
    const env = hostEnv();
    const email = "hal@example.org";
    const { payer, last } = await buildRecord(env, email, 2);
    const e = event(env, { trusted_waiver: 1, quorum_min: 1, quorum_decide_at: env.clock.now() + 17 * HOUR });
    const g = await rsvpAs(env.ctx, e, { email });
    await register(env, g, payer);
    env.clock.advance(MIN);
    const at = env.clock.now();
    await claim(env, g, last, e.id);
    expect(quorumCount(env.ctx, e.id, at - 1)).toBe(0);
    expect(quorumCount(env.ctx, e.id, at)).toBe(1);
    expect(env.ctx.db.prepare("SELECT quorum_met_at FROM events WHERE id = ?").get(e.id)).toEqual({ quorum_met_at: at });

    // The same wallet booking a second seat with another email (proving the wallet) pays the bond.
    const twin = await rsvpAs(env.ctx, e, { email: "hal2@example.org" });
    await register(env, twin, payer, { rsvpId: last.rsvpId, rsvpSecret: last.rsvpSecret });
    expect((await httpError(() => claim(env, twin, last, e.id))).code).toBe("already_waived");
  });

  it("on an approval event the waiver goes with the request, and approval confirms the seat", async () => {
    const env = hostEnv();
    const email = "ivy@example.org";
    const { payer, last } = await buildRecord(env, email, 2);
    const start = env.clock.now() + 19 * HOUR;
    const e = event(env, { trusted_waiver: 1, approval_required: 1, approval_decide_at: start - 2 * HOUR });
    const g = await rsvpAs(env.ctx, e, { email });
    expect(g.state).toBe("requested");
    await register(env, g, payer);
    const t = await claim(env, g, last, e.id);
    expect(t).toMatchObject({ state: "requested", status: "requested", bondWaived: true, ticketQr: null });
    expect(approveRequest(env.ctx, env.host, g.rsvpId).state).toBe("waived");
    expect(buildTicket(env.ctx, g.rsvpId)).toMatchObject({ status: "waived" });
    expect(buildTicket(env.ctx, g.rsvpId).ticketQr).not.toBeNull();
  });

  it("a guest who already started locking keeps the bond path", async () => {
    const env = hostEnv();
    const email = "jo@example.org";
    const { payer, last } = await buildRecord(env, email, 2);
    const e = event(env, { trusted_waiver: 1 });
    const g = await rsvpAs(env.ctx, e, { email });
    await register(env, g, payer);
    await lockRsvp(env.ctx, apiRequest(`/api/rsvps/${g.rsvpId}/lock`, { method: "POST", secret: g.rsvpSecret }), g.rsvpId);
    expect((await httpError(() => claim(env, g, last, e.id))).code).toBe("bad_state");
  });
});

describe("review 5: a trusted record only counts check-ins backed by a held bond", () => {
  it("check-ins of seats that never locked a bond (by name, or with the judge venue code) build no record", () => {
    const env = hostEnv();
    const node = "w1";
    env.ctx.db
      .prepare("INSERT INTO guest_nodes (id, guest_id, node_pubkey, ckb_address, state, device_id, created_at, updated_at) VALUES (?, NULL, ?, 'ckt1qsim', 'ready', '', 0, 0)")
      .run(node, `02${"a".repeat(64)}`);
    for (const profile of ["judge_sandbox", "standard"] as const) {
      const e = event(env, { hold_profile: profile });
      const r = seedRsvp(env, e, { state: "reserved", guest_node_id: node });
      env.clock.t = e.starts_at + MIN;
      expect(recordCheckin(env.ctx, { rsvpId: r.id, method: profile === "judge_sandbox" ? "self_code" : "name" }, "system")).toMatchObject({ ok: true, late: false });
      env.clock.t = e.starts_at - 19 * HOUR;
    }
    expect(env.ctx.db.prepare("SELECT COUNT(*) AS n FROM holds").get()).toEqual({ n: 0 });
    expect(walletRecord(env.ctx, node)).toEqual({ checkedInEvents: 0, clean: true });
    const victim = event(env, { trusted_waiver: 1, trusted_min_checkins: 2 });
    expect(qualifiesForWaiver(env.ctx, victim, node)).toBe(false);
  });

  it("a held bond released by the check-in counts, except at demo events", async () => {
    const env = hostEnv();
    const { last } = await buildRecord(env, "kim@example.org", 1);
    const node = (env.ctx.db.prepare("SELECT guest_node_id FROM rsvps WHERE id = ?").get(last.rsvpId) as { guest_node_id: string }).guest_node_id;
    expect(walletRecord(env.ctx, node).checkedInEvents).toBe(1);
    // The same history at an expiry demo or the judge sandbox does not count.
    env.ctx.db.prepare("UPDATE events SET hold_profile = 'expiry_demo' WHERE id = (SELECT event_id FROM rsvps WHERE id = ?)").run(last.rsvpId);
    expect(walletRecord(env.ctx, node).checkedInEvents).toBe(0);
  });

  it("hosts cannot choose a demo profile; the expiry demo is an operator step on a plain draft", () => {
    expect(eventInputSchema.shape.holdProfile.safeParse("judge_sandbox").success).toBe(false);
    expect(eventInputSchema.shape.holdProfile.safeParse("expiry_demo").success).toBe(false);
    expect(eventInputSchema.shape.holdProfile.safeParse("standard").success).toBe(true);
    const env = hostEnv();
    const draft = event(env, { status: "draft" });
    expect(markExpiryDemo(env.ctx, draft.id).hold_profile).toBe("expiry_demo");
    expect(() => markExpiryDemo(env.ctx, event(env).id)).toThrow(expect.objectContaining({ code: "not_a_plain_draft" }));
    expect(() => markExpiryDemo(env.ctx, event(env, { status: "draft", late_share_pct: 50, doors_close_at: env.clock.now() + 20 * HOUR }).id)).toThrow(
      expect.objectContaining({ code: "not_a_plain_draft" }),
    );
  });
});
