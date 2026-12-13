import { describe, expect, it } from "vitest";
import { releaseRsvp } from "@/lib/server/services/rsvps";
import { buildTicket, ticketFingerprint } from "@/lib/server/services/tickets";
import { OFFER_WINDOW_MS, REOFFER_AFTER_LAPSE_MS, claimOffer, expireOffers, expireSeatLeases, promoteWaitlist } from "@/lib/server/services/waitlist";
import { makeTestEnv, seedEvent, seedHost, type TestEnv } from "../../helpers/ctx";
import { apiRequest, httpError, rsvpAs, rsvpRow, type TestGuest } from "./helpers";

async function fullEventWithQueue(env: TestEnv) {
  const ev = seedEvent(env, seedHost(env), { capacity: 1 });
  const a = await rsvpAs(env.ctx, ev);
  const b = await rsvpAs(env.ctx, ev);
  const c = await rsvpAs(env.ctx, ev);
  return { ev, a, b, c };
}

function release(env: TestEnv, g: TestGuest) {
  return releaseRsvp(env.ctx, apiRequest(`/api/rsvps/${g.rsvpId}/release`, { method: "POST", secret: g.rsvpSecret }), g.rsvpId);
}

describe("waitlist offers", () => {
  it("a freed seat becomes one exclusive 2-hour offer, emailed with a claim link", async () => {
    const env = makeTestEnv();
    const { a, b, c } = await fullEventWithQueue(env);
    expect([b.waitlistPosition, c.waitlistPosition]).toEqual([1, 2]);
    await release(env, a);
    const tb = buildTicket(env.ctx, b.rsvpId);
    expect(tb.status).toBe("offered");
    expect(tb.offerExpiresAt).toBe(env.clock.now() + OFFER_WINDOW_MS);
    expect(buildTicket(env.ctx, c.rsvpId).waitlistPosition).toBe(1);
    const mail = env.ctx.db.prepare("SELECT to_email, text_body FROM emails WHERE kind = 'waitlist_offer'").all() as {
      to_email: string;
      text_body: string;
    }[];
    expect(mail).toHaveLength(1);
    expect(mail[0]?.to_email).toBe(b.email);
    expect(mail[0]?.text_body).toContain(`http://localhost:41041/offers/${b.rsvpId}`);
  });

  it("only the offered guest can claim; the other sees the seat was taken and their place in line", async () => {
    const env = makeTestEnv();
    const { a, b, c } = await fullEventWithQueue(env);
    await release(env, a);
    const lost = await httpError(() => claimOffer(env.ctx, c.rsvpId));
    expect(lost.status).toBe(409);
    expect(lost.code).toBe("seat_taken");
    expect(lost.message).toBe("This seat was just taken; you are still number 1");
    expect(lost.extra.waitlistPosition).toBe(1);
    claimOffer(env.ctx, b.rsvpId);
    const tb = buildTicket(env.ctx, b.rsvpId);
    expect(tb.state).toBe("reserved");
    expect(tb.status).toBe("needs_setup");
    expect(tb.seatLeaseExpiresAt).toBe(env.clock.now() + 15 * 60_000);
    // A double tap on Claim is harmless.
    claimOffer(env.ctx, b.rsvpId);
    expect(rsvpRow(env.ctx, b.rsvpId).state).toBe("reserved");
  });

  it("an unclaimed offer expires to the end of the queue and the seat moves on", async () => {
    const env = makeTestEnv();
    const { a, b, c } = await fullEventWithQueue(env);
    await release(env, a);
    env.clock.advance(OFFER_WINDOW_MS - 1);
    expect(expireOffers(env.ctx)).toBe(0);
    env.clock.advance(1);
    expect(expireOffers(env.ctx)).toBe(1);
    expect(rsvpRow(env.ctx, c.rsvpId).state).toBe("offered");
    const tb = buildTicket(env.ctx, b.rsvpId);
    expect(tb.status).toBe("waitlisted");
    expect(tb.waitlistPosition).toBe(1);
    expect(rsvpRow(env.ctx, b.rsvpId).waitlist_position).toBe(3);
    const late = await httpError(() => claimOffer(env.ctx, b.rsvpId));
    expect(late.code).toBe("seat_taken");
    claimOffer(env.ctx, c.rsvpId);
    expect(rsvpRow(env.ctx, c.rsvpId).state).toBe("reserved");
  });

  it("claiming an expired offer before the worker noticed: refused, requeued, next guest offered", async () => {
    const env = makeTestEnv();
    const { a, b, c } = await fullEventWithQueue(env);
    await release(env, a);
    env.clock.advance(OFFER_WINDOW_MS + 1);
    const err = await httpError(() => claimOffer(env.ctx, b.rsvpId));
    expect(err.code).toBe("seat_taken");
    expect(err.message).toBe("This seat was just taken; you are still number 1");
    expect(rsvpRow(env.ctx, b.rsvpId).state).toBe("waitlisted");
    expect(rsvpRow(env.ctx, c.rsvpId).state).toBe("offered");
  });

  it("race: two claims on one offered seat both resolve to one reserved seat", async () => {
    const env = makeTestEnv();
    const { a, b, c } = await fullEventWithQueue(env);
    await release(env, a);
    const results = await Promise.allSettled([
      Promise.resolve().then(() => claimOffer(env.ctx, b.rsvpId)),
      Promise.resolve().then(() => claimOffer(env.ctx, c.rsvpId)),
      Promise.resolve().then(() => claimOffer(env.ctx, b.rsvpId)),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
    const seats = env.ctx.db
      .prepare("SELECT COUNT(*) AS n FROM rsvps WHERE event_id = (SELECT event_id FROM rsvps WHERE id = ?) AND state IN ('reserved','offered')")
      .get(b.rsvpId) as { n: number };
    expect(seats.n).toBe(1);
  });

  it("a guest can leave the waitlist; that frees nothing and promotes nobody", async () => {
    const env = makeTestEnv();
    const { b, c } = await fullEventWithQueue(env);
    const t = await release(env, b);
    expect(t.state).toBe("cancelled");
    expect(t.status).toBe("released");
    expect(t.waitlistPosition).toBeNull();
    expect(buildTicket(env.ctx, c.rsvpId).waitlistPosition).toBe(1);
    const gone = await httpError(() => claimOffer(env.ctx, b.rsvpId));
    expect(gone.code).toBe("offer_gone");
  });

  it("the ticket stream notices when someone ahead in line leaves", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 1 });
    await rsvpAs(env.ctx, ev);
    const b = await rsvpAs(env.ctx, ev);
    const c = await rsvpAs(env.ctx, ev);
    const before = ticketFingerprint(env.ctx, c.rsvpId);
    await release(env, b); // B leaves the waitlist; only B's own version changes
    expect(ticketFingerprint(env.ctx, c.rsvpId)).not.toBe(before);
    expect(buildTicket(env.ctx, c.rsvpId).waitlistPosition).toBe(1);
  });

  it("an offered guest who declines (release) passes the seat to the next person", async () => {
    const env = makeTestEnv();
    const { a, b, c } = await fullEventWithQueue(env);
    await release(env, a);
    await release(env, b);
    expect(rsvpRow(env.ctx, c.rsvpId).state).toBe("offered");
  });

  it("an expired setup lease frees the seat only while someone is waiting", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 1 });
    const a = await rsvpAs(env.ctx, ev);
    env.clock.advance(16 * 60_000);
    expect(expireSeatLeases(env.ctx)).toBe(0);
    expect(rsvpRow(env.ctx, a.rsvpId).state).toBe("reserved");
    const b = await rsvpAs(env.ctx, ev);
    expect(expireSeatLeases(env.ctx)).toBe(1);
    expect(rsvpRow(env.ctx, b.rsvpId).state).toBe("offered");
    expect(buildTicket(env.ctx, a.rsvpId).waitlistPosition).toBe(1);
  });

  it("does not promote for events that are over or not published", async () => {
    const env = makeTestEnv();
    const { ev, a, b } = await fullEventWithQueue(env);
    env.ctx.db.prepare("UPDATE rsvps SET state = 'released' WHERE id = ?").run(a.rsvpId);
    env.ctx.db.prepare("UPDATE events SET status = 'cancelled' WHERE id = ?").run(ev.id);
    expect(promoteWaitlist(env.ctx, ev.id)).toBe(0);
    expect(rsvpRow(env.ctx, b.rsvpId).state).toBe("waitlisted");
    expect(buildTicket(env.ctx, b.rsvpId).status).toBe("event_cancelled");
  });
});

describe("lapsed offers are not re-offered in a loop", () => {
  const offerEmails = (env: TestEnv, to: string) =>
    (env.ctx.db.prepare("SELECT COUNT(*) AS n FROM emails WHERE kind = 'waitlist_offer' AND to_email = ?").get(to) as { n: number }).n;

  it("a lone waiting guest whose offer lapsed is offered again only after 12 hours", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 1, starts_at: env.clock.now() + 40 * 3_600_000, ends_at: env.clock.now() + 41 * 3_600_000 });
    const a = await rsvpAs(env.ctx, ev);
    const b = await rsvpAs(env.ctx, ev);
    await release(env, a);
    expect(offerEmails(env, b.email)).toBe(1);
    env.clock.advance(OFFER_WINDOW_MS);
    expect(expireOffers(env.ctx)).toBe(1);
    expect(rsvpRow(env.ctx, b.rsvpId).state).toBe("waitlisted");
    // The worker sweeps every 15 s; none of those sweeps may re-offer yet.
    env.clock.advance(REOFFER_AFTER_LAPSE_MS - 1);
    expect(promoteWaitlist(env.ctx, ev.id)).toBe(0);
    expect(expireOffers(env.ctx)).toBe(0);
    expect(offerEmails(env, b.email)).toBe(1);
    expect(buildTicket(env.ctx, b.rsvpId)).toMatchObject({ status: "waitlisted", waitlistPosition: 1, offerExpiresAt: null });
    env.clock.advance(1);
    expect(promoteWaitlist(env.ctx, ev.id)).toBe(1);
    expect(offerEmails(env, b.email)).toBe(2);
  });

  it("a lapsed guest yields to everyone who has not had an offer, newcomers included", async () => {
    const env = makeTestEnv();
    const { ev, a, b, c } = await fullEventWithQueue(env);
    await release(env, a);
    env.clock.advance(OFFER_WINDOW_MS);
    expireOffers(env.ctx);
    expect(rsvpRow(env.ctx, c.rsvpId).state).toBe("offered");
    await release(env, c); // C declines the seat
    expect(rsvpRow(env.ctx, b.rsvpId).state).toBe("waitlisted");
    const d = await rsvpAs(env.ctx, ev);
    expect(d.state).toBe("reserved");
    expect(buildTicket(env.ctx, b.rsvpId).waitlistPosition).toBe(1);
  });

  it("a lone guest claiming just after the window still gets the free seat", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env), { capacity: 1 });
    const a = await rsvpAs(env.ctx, ev);
    const b = await rsvpAs(env.ctx, ev);
    await release(env, a);
    env.clock.advance(OFFER_WINDOW_MS + 60_000);
    claimOffer(env.ctx, b.rsvpId);
    expect(buildTicket(env.ctx, b.rsvpId)).toMatchObject({ state: "reserved", status: "needs_setup" });
  });
});


describe("reserving before holds open", () => {
  it("keeps an early seat without a setup lease, so a waiting guest cannot take it after 15 minutes", async () => {
    const env = makeTestEnv();
    const HOUR = 3_600_000;
    // Starts in 5 days: holds open 72 hours before, so in 2 days.
    const ev = seedEvent(env, seedHost(env), { capacity: 1, starts_at: env.clock.now() + 120 * HOUR, ends_at: env.clock.now() + 121 * HOUR, release_cutoff_at: env.clock.now() + 118 * HOUR });
    const early = await rsvpAs(env.ctx, ev);
    const waiting = await rsvpAs(env.ctx, ev);
    const lease = env.ctx.db.prepare("SELECT seat_lease_expires_at AS l FROM rsvps WHERE id = ?").get(early.rsvpId) as { l: number | null };
    expect(lease.l).toBeNull();
    expect(waiting.waitlistPosition).toBe(1);
    env.clock.advance(HOUR);
    expect(expireSeatLeases(env.ctx)).toBe(0);
    expect(rsvpRow(env.ctx, early.rsvpId).state).toBe("reserved");
    const mail = env.ctx.db.prepare("SELECT text_body FROM emails WHERE kind = 'rsvp_reserved'").get() as { text_body: string };
    expect(mail.text_body).toContain("Holds open");
  });
});
