// Ticket key, ticket records, secret import from email links, QR payload and the API client.
import { afterEach, describe, expect, it } from "vitest";
import { ApiClientError, api, paths, request, serverNow, setFetch, toApiClientError } from "@/lib/client/api";
import {
  generateTicketKey,
  importSecretFromLocation,
  memoryStorage,
  parseSecretFragment,
  saveNewTicket,
  signWithTicketKey,
  ticketForEvent,
  updateTicket,
} from "@/lib/client/ticket-store";
import { verifyGuestSignature } from "@/lib/server/crypto";
import { codeCheckinMessage, decodeTicketQr, encodeTicketQr, ticketTokenMessage } from "@/lib/shared/signing";

const HASH = "0x" + "ab".repeat(32);

describe("ticket key", () => {
  it("signs in WebCrypto's raw r||s form that the server verifies", async () => {
    const key = await generateTicketKey();
    expect(key.pair.privateKey.extractable).toBe(false);
    const msg = ticketTokenMessage({ eventId: "evt_123456", ticketId: "ABCDEFGH12", paymentHash: HASH });
    const sig = await signWithTicketKey(key.pair, msg);
    expect(sig).toMatch(/^[A-Za-z0-9_-]{86}$/); // 64 bytes
    expect(verifyGuestSignature(key.publicKey, msg, sig)).toBe(true);
    expect(verifyGuestSignature(key.publicKey, msg + "x", sig)).toBe(false);
    const code = codeCheckinMessage({ ticketId: "ABCDEFGH12", code: "123456", nonce: "n".repeat(20), purpose: "online_code" });
    expect(verifyGuestSignature(key.publicKey, code, await signWithTicketKey(key.pair, code))).toBe(true);
  });

  it("produces a QR payload the door decoder accepts", async () => {
    const key = await generateTicketKey();
    const s = await signWithTicketKey(key.pair, ticketTokenMessage({ eventId: "evt_123456", ticketId: "ABCDEFGH12", paymentHash: HASH }));
    const qr = encodeTicketQr({ e: "evt_123456", t: "ABCDEFGH12", h: HASH, s });
    expect(decodeTicketQr(qr)).toEqual({ v: 1, e: "evt_123456", t: "ABCDEFGH12", h: HASH, s });
  });
});

describe("ticket records", () => {
  it("stores tickets per RSVP and finds the newest for an event", async () => {
    const s = memoryStorage();
    const key = await generateTicketKey();
    await saveNewTicket(s, { rsvpId: "r1", eventSlug: "meetup", eventId: "e1", ticketId: "T1", rsvpSecret: "s".repeat(43), key }, 1);
    await saveNewTicket(s, { rsvpId: "r2", eventSlug: "meetup", eventId: "e1", ticketId: "T2", rsvpSecret: "t".repeat(43), key }, 2);
    expect((await ticketForEvent(s, "meetup"))?.rsvpId).toBe("r2");
    expect(await ticketForEvent(s, "other")).toBeNull();
    expect((await updateTicket(s, "r1", { nodePubkey: "02aa" }))?.nodePubkey).toBe("02aa");
    expect(await updateTicket(s, "missing", {})).toBeNull();
  });

  it("parses #s= from an email link", () => {
    const secret = "A".repeat(43);
    expect(parseSecretFragment(`#s=${secret}`)).toBe(secret);
    expect(parseSecretFragment("#s=short")).toBeNull();
    expect(parseSecretFragment("#s=bad%20chars" + "x".repeat(20))).toBeNull();
    expect(parseSecretFragment("")).toBeNull();
  });

  it("imports the secret, keeps an existing ticket key and strips the fragment", async () => {
    const s = memoryStorage();
    const key = await generateTicketKey();
    await saveNewTicket(s, { rsvpId: "r1", eventSlug: "meetup", eventId: "e1", ticketId: "T1", rsvpSecret: "old".repeat(10), key });
    let replaced: string | null = null;
    const loc = { hash: `#s=${"N".repeat(43)}`, pathname: "/t/r1", search: "" } as Location;
    const hist = { state: null, replaceState: (_s: unknown, _t: string, url: string) => void (replaced = url) } as unknown as History;
    const rec = await importSecretFromLocation(s, "r1", loc, hist);
    expect(rec?.rsvpSecret).toBe("N".repeat(43));
    expect(rec?.ticketKey).toBe(key.pair);
    expect(replaced).toBe("/t/r1");
    // A browser that never saw the RSVP gets a record without a ticket key.
    const fresh = await importSecretFromLocation(s, "r9", loc, hist);
    expect(fresh).toMatchObject({ rsvpId: "r9", ticketKey: null, eventSlug: null });
    expect(await importSecretFromLocation(s, "r1", { ...loc, hash: "" } as Location, hist)).toBeNull();
  });
});

describe("API client", () => {
  afterEach(() => setFetch((i, init) => fetch(i, init)));

  it("sends the RSVP secret header and parses ApiError bodies", async () => {
    let seen: Headers | null = null;
    setFetch(async (_url, init) => {
      seen = new Headers(init?.headers);
      return new Response(JSON.stringify({ error: { code: "seat_taken", message: "This seat was just taken; you are still number 2", waitlistPosition: 2 } }), { status: 409 });
    });
    const err = await api.claimOffer("r1", "secret-value").catch((e: unknown) => e);
    expect(seen!.get("x-vowd-rsvp-secret")).toBe("secret-value");
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err).toMatchObject({ status: 409, code: "seat_taken", extra: { waitlistPosition: 2 } });
  });

  it("maps transport failures and bare statuses", async () => {
    setFetch(async () => {
      throw new TypeError("Failed to fetch");
    });
    const err = (await request("/x").catch((e: unknown) => e)) as ApiClientError;
    expect(err.isNetwork).toBe(true);
    expect(toApiClientError(503, null).code).toBe("unavailable");
    expect(toApiClientError(404, "nope").code).toBe("not_found");
  });

  it("tracks the server clock from serverTime fields", async () => {
    const ahead = Date.now() + 3_600_000;
    setFetch(async () => new Response(JSON.stringify({ serverTime: ahead }), { status: 200 }));
    await request("/x");
    expect(Math.abs(serverNow() - ahead)).toBeLessThan(2_000);
  });

  it("builds the stream URL with a read-only stream token, never the RSVP secret", () => {
    expect(paths.stream("r 1", "123.ab+c")).toBe("/api/rsvps/r%201/stream?t=123.ab%2Bc");
  });
});
