import { describe, expect, it, vi } from "vitest";
import type { Ctx } from "@/lib/server/context";
import type { DoorLinkDto, DoorGuestDto, ScanResultDto } from "@/lib/shared/api";
import { observeHold } from "@/lib/server/services/holds";
import { encodeTicketQr, ticketTokenMessage } from "@/lib/shared/signing";
import { body, heldGuest, holdState, hostEnv, hostRequest, params, plainRequest, rpcCount, rsvpState, seedEvent, seedRsvp, type HostEnv } from "./helpers";

const holder = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/server/context", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/server/context")>();
  return { ...mod, getContext: () => holder.ctx as Ctx };
});

const doorLinks = await import("@/app/api/host/events/[id]/door-links/route");
const doorLink = await import("@/app/api/host/events/[id]/door-links/[linkId]/route");
const doorInfo = await import("@/app/api/door/[token]/route");
const scan = await import("@/app/api/door/[token]/scan/route");
const byName = await import("@/app/api/door/[token]/checkin-by-name/route");
const search = await import("@/app/api/door/[token]/search/route");

type Scan = ScanResultDto & { paymentHash?: string | null };

async function setup(): Promise<{ env: HostEnv; ev: ReturnType<typeof seedEvent>; token: string; link: DoorLinkDto }> {
  const env = hostEnv();
  holder.ctx = env.ctx;
  const ev = seedEvent(env, env.host, { capacity: 20, kind: "in_person", place: "iHub" });
  const res = await doorLinks.POST(hostRequest(env, `/api/host/events/${ev.id}/door-links`, { body: { label: "Main door" } }), params({ id: ev.id }));
  expect(res.status).toBe(201);
  const link = await body<DoorLinkDto>(res);
  const token = link.url.split("/door/")[1]!;
  return { env, ev, token, link };
}

async function doScan(token: string, qr: string): Promise<Scan> {
  const res = await scan.POST(plainRequest(`/api/door/${token}/scan`, { body: { qr } }), params({ token }));
  expect(res.status).toBe(200);
  return body<Scan>(res);
}

describe("door links", () => {
  it("are shown once, stored as hashes, listed without the secret, and stop working when revoked", async () => {
    const { env, ev, token, link } = await setup();
    expect(link.url).toBe(`http://localhost:41041/door/${token}`);
    const stored = env.ctx.db.prepare("SELECT token_hash FROM door_tokens").get() as { token_hash: string };
    expect(stored.token_hash).not.toContain(token);

    const list = await body<DoorLinkDto[]>(await doorLinks.GET(hostRequest(env, `/api/host/events/${ev.id}/door-links`), params({ id: ev.id })));
    expect(list).toEqual([{ ...link, url: "" }]);

    const info = await doorInfo.GET(plainRequest(`/api/door/${token}`), params({ token }));
    expect(info.status).toBe(200);
    expect(await body(info)).toMatchObject({ event: { id: ev.id, title: ev.title, kind: "in_person" }, counts: { held: 0, checkedIn: 0 }, doorLabel: "Main door" });

    const del = await doorLink.DELETE(
      hostRequest(env, `/api/host/events/${ev.id}/door-links/${link.id}`, { method: "DELETE" }),
      params({ id: ev.id, linkId: link.id }),
    );
    expect(del.status).toBe(200);
    expect((await body<DoorLinkDto>(del)).revokedAt).toBe(env.clock.now());
    expect((await doorInfo.GET(plainRequest(`/api/door/${token}`), params({ token }))).status).toBe(403);
    const g = await heldGuest(env, ev);
    const after = await scan.POST(plainRequest(`/api/door/${token}/scan`, { body: { qr: g.qr } }), params({ token }));
    expect(after.status).toBe(403);
    expect(holdState(env, g.holdId)).toBe("held");
    expect((await doorInfo.GET(plainRequest("/api/door/not-a-real-door-link-value"), params({ token: "not-a-real-door-link-value" }))).status).toBe(404);
  });

  it("belong to one host: another host cannot list or revoke them", async () => {
    const { env, ev, link } = await setup();
    // Same database, different signed-in host.
    const { createSession } = await import("@/lib/server/auth/session");
    const { seedHost } = await import("./helpers");
    const intruder = seedHost(env, { email: "other@example.org" });
    const s = createSession(env.ctx, intruder.id);
    const asOther: HostEnv = { ...env, host: intruder, cookie: `vowd_session=${s.token}`, csrf: s.csrfToken };
    expect((await doorLinks.GET(hostRequest(asOther, `/api/host/events/${ev.id}/door-links`), params({ id: ev.id }))).status).toBe(404);
    const del = await doorLink.DELETE(
      hostRequest(asOther, `/api/host/events/${ev.id}/door-links/${link.id}`, { method: "DELETE" }),
      params({ id: ev.id, linkId: link.id }),
    );
    expect(del.status).toBe(404);
  });
});

describe("scanning", () => {
  it("checks a guest in and releases the hold with one high-priority cancel", async () => {
    const { env, ev, token } = await setup();
    const g = await heldGuest(env, ev, { name: "Amina Otieno" });
    const before = env.sim.payerBalance(g.payer);
    const res = await doScan(token, g.qr);
    expect(res).toMatchObject({ result: "checked_in", name: "Amina Otieno", ticketId: g.rsvp.ticket_id, releaseStatus: "released", paymentHash: g.paymentHash });
    expect(holdState(env, g.holdId)).toBe("cancelled");
    expect(rsvpState(env, g.rsvp.id)).toBe("checked_in");
    expect(rpcCount(env, "cancel_invoice")).toBe(1);
    expect(env.sim.payerPayment(g.payer, g.paymentHash)?.status).toBe("Failed");
    expect(env.sim.payerBalance(g.payer)).toBe(before + 100n * 100_000_000n);
    const checkin = env.ctx.db.prepare("SELECT method, guest_signature, door_token_id FROM checkins WHERE rsvp_id = ?").get(g.rsvp.id) as {
      method: string;
      guest_signature: string;
      door_token_id: string;
    };
    expect(checkin.method).toBe("door_scan");
    expect(checkin.guest_signature).toBe(g.qr.split(".")[4]);
    expect(checkin.door_token_id).toBeTruthy();
    const info = await body<{ counts: { held: number; checkedIn: number } }>(await doorInfo.GET(plainRequest(`/api/door/${token}`), params({ token })));
    expect(info.counts).toMatchObject({ held: 0, checkedIn: 1 });
  });

  it("a duplicate scan reports who checked the guest in and never cancels twice", async () => {
    const { env, ev, token } = await setup();
    const g = await heldGuest(env, ev, { name: "Brian" });
    const first = await doScan(token, g.qr);
    expect(first.result).toBe("checked_in");
    env.clock.advance(5 * 60_000);
    const second = await doScan(token, g.qr);
    expect(second).toEqual({ result: "duplicate", name: "Brian", ticketId: g.rsvp.ticket_id, at: (first as { at: number }).at, byDoor: "Main door" });
    expect(rpcCount(env, "cancel_invoice")).toBe(1);
    // A screenshot of the same QR at a second door is the same ticket: still one check-in.
    const res2 = await doorLinks.POST(hostRequest(env, `/api/host/events/${ev.id}/door-links`, { body: {} }), params({ id: ev.id }));
    const token2 = (await body<DoorLinkDto>(res2)).url.split("/door/")[1]!;
    expect((await doScan(token2, g.qr)).result).toBe("duplicate");
    expect(rpcCount(env, "cancel_invoice")).toBe(1);
  });

  it("refuses a forged signature, a ticket for another event and garbage", async () => {
    const { env, ev, token } = await setup();
    const g = await heldGuest(env, ev);
    const forger = (await import("./helpers")).guestKey();
    const forged = encodeTicketQr({
      e: ev.id,
      t: g.rsvp.ticket_id,
      h: g.paymentHash,
      s: forger.sign(ticketTokenMessage({ eventId: ev.id, ticketId: g.rsvp.ticket_id, paymentHash: g.paymentHash })),
    });
    expect((await doScan(token, forged)).result).toBe("invalid");

    // The guest's own key, but over a payment hash that is not this ticket's hold.
    const otherHash = "0x" + "ab".repeat(32);
    const wrongHash = encodeTicketQr({
      e: ev.id,
      t: g.rsvp.ticket_id,
      h: otherHash,
      s: g.key.sign(ticketTokenMessage({ eventId: ev.id, ticketId: g.rsvp.ticket_id, paymentHash: otherHash })),
    });
    expect((await doScan(token, wrongHash)).result).toBe("invalid");

    const otherEvent = seedEvent(env, env.host);
    const og = await heldGuest(env, otherEvent);
    expect(await doScan(token, og.qr)).toEqual({ result: "wrong_event", reason: "This ticket is for a different event." });
    expect((await doScan(token, "hello")).result).toBe("invalid");

    expect(rpcCount(env, "cancel_invoice")).toBe(0);
    expect(holdState(env, g.holdId)).toBe("held");
    expect(holdState(env, og.holdId)).toBe("held");
  });

  it("guest offline at the door: checked in at once, the money returns when their browser reconnects", async () => {
    const { env, ev, token } = await setup();
    const g = await heldGuest(env, ev, { online: false });
    const res = await doScan(token, g.qr);
    expect(res.result).toBe("checked_in");
    expect(rpcCount(env, "cancel_invoice")).toBe(1);
    // The receiving node cancelled; the TLC fails back to the guest only when they reconnect.
    expect(env.sim.payerPayment(g.payer, g.paymentHash)?.status).toBe("Inflight");
    env.sim.setPayerOnline(g.payer, true);
    expect(env.sim.payerPayment(g.payer, g.paymentHash)?.status).toBe("Failed");
  });

  it("receiving node unreachable: release_sent, the check-in stands and the worker finishes the cancel", async () => {
    const { env, ev, token } = await setup();
    const g = await heldGuest(env, ev);
    env.sim.faults.set("host", { unreachable: true });
    const res = await doScan(token, g.qr);
    expect(res).toMatchObject({ result: "checked_in", releaseStatus: "release_sent" });
    expect(holdState(env, g.holdId)).toBe("cancel_requested");
    expect(rsvpState(env, g.rsvp.id)).toBe("checked_in");
    // A second scan while the node is down does not try again; the worker owns the retry.
    const callsBefore = rpcCount(env, "cancel_invoice");
    expect((await doScan(token, g.qr)).result).toBe("duplicate");
    expect(rpcCount(env, "cancel_invoice")).toBe(callsBefore);
    env.sim.faults.delete("host");
    await observeHold(env.ctx, g.holdId);
    expect(holdState(env, g.holdId)).toBe("cancelled");
  });

  it("a guest with no hold yet is checked in with no_hold; a waitlisted guest is not admitted", async () => {
    const { env, ev, token } = await setup();
    const reserved = seedRsvp(env, ev, { state: "reserved" });
    const res = await byName.POST(plainRequest(`/api/door/${token}/checkin-by-name`, { body: { rsvpId: reserved.id } }), params({ token }));
    expect(await body(res)).toMatchObject({ result: "checked_in", releaseStatus: "no_hold" });
    const waiting = seedRsvp(env, ev, { state: "waitlisted", waitlist_position: 1, seat_lease_expires_at: null });
    const res2 = await byName.POST(plainRequest(`/api/door/${token}/checkin-by-name`, { body: { rsvpId: waiting.id } }), params({ token }));
    expect((await body<Scan>(res2)).result).toBe("not_admissible");
  });
});

describe("check-in by name and search", () => {
  it("checks in by name without a signature, recording the door link", async () => {
    const { env, ev, token } = await setup();
    const g = await heldGuest(env, ev, { name: "Chidi Okafor" });
    const res = await byName.POST(plainRequest(`/api/door/${token}/checkin-by-name`, { body: { rsvpId: g.rsvp.id } }), params({ token }));
    expect(await body(res)).toMatchObject({ result: "checked_in", name: "Chidi Okafor", releaseStatus: "released" });
    const c = env.ctx.db.prepare("SELECT method, guest_signature, door_token_id FROM checkins WHERE rsvp_id = ?").get(g.rsvp.id) as {
      method: string;
      guest_signature: string | null;
      door_token_id: string | null;
    };
    expect(c.method).toBe("name");
    expect(c.guest_signature).toBeNull();
    expect(c.door_token_id).toBeTruthy();
    expect(rpcCount(env, "cancel_invoice")).toBe(1);
    // A guest of another event cannot be checked in through this door.
    const other = seedRsvp(env, seedEvent(env, env.host));
    const res2 = await byName.POST(plainRequest(`/api/door/${token}/checkin-by-name`, { body: { rsvpId: other.id } }), params({ token }));
    expect(res2.status).toBe(404);
  });

  it("finds guests by name (2+ characters, at most 20) and never returns emails", async () => {
    const { env, ev, token } = await setup();
    const g = await heldGuest(env, ev, { name: "Dorcas Wanjiru" });
    for (let i = 0; i < 25; i++) {
      const r = seedRsvp(env, ev);
      env.ctx.db.prepare("UPDATE guests SET name = ? WHERE id = ?").run(`Walker ${i}`, r.guest_id);
    }
    const get = async (q: string) => {
      const res = await search.GET(plainRequest(`/api/door/${token}/search?q=${encodeURIComponent(q)}`), params({ token }));
      expect(res.status).toBe(200);
      return { list: await body<DoorGuestDto[]>(res.clone()), raw: await res.text() };
    };
    expect((await get("d")).list).toEqual([]);
    const hit = await get("wanj");
    expect(hit.list).toEqual([{ rsvpId: g.rsvp.id, ticketId: g.rsvp.ticket_id, name: "Dorcas Wanjiru", status: "held", checkedInAt: null }]);
    expect(hit.raw).not.toContain("@");
    expect((await get("walker")).list).toHaveLength(20);
    expect((await get("%%")).list).toEqual([]); // LIKE wildcards are literal
  });
});
