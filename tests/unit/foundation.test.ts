import { describe, expect, it } from "vitest";
import { webcrypto } from "node:crypto";
import { LogSigner, SecretBox, newPreimage, paymentHashOf, verifyGuestSignature } from "@/lib/server/crypto";
import { decodeTicketQr, encodeTicketQr, ticketTokenMessage } from "@/lib/shared/signing";
import {
  MAX_TLC_EXPIRY_LIMIT_MS,
  MIN_FINAL_EXPIRY_DELTA_MS,
  lockWindowOpensAt,
  planHold,
  postReceivedGuard,
  preflightGuard,
  timelineFromTlcExpiry,
} from "@/lib/shared/timing";
import { ckbToShannons, formatCkb, fromHex, shannonsToCkbString, toHex } from "@/lib/shared/units";

const H = 3_600_000;
const M = 60_000;

describe("timing", () => {
  const lockAt = Date.parse("2026-12-15T18:00:00Z");
  const start = Date.parse("2026-12-16T13:00:00Z");
  const end = Date.parse("2026-12-16T13:45:00Z");

  it("reproduces the worked example (Tue 18:00 lock for the Wed session)", () => {
    const p = planHold({ lockAt, eventStart: start, eventEnd: end, graceMs: H, profile: "standard", receiver: "host", hubHopDeltaMs: 4 * H });
    expect(p.holdMs).toBe(20.75 * H);
    expect(p.finalExpiryDeltaMs).toBe(20.75 * H + 161 * M + 60 * M); // ~24.4 h
    expect(p.tlcExpiryLimitMs).toBe(p.finalExpiryDeltaMs + 8 * H); // ~32.4 h
    expect(p.expectedTlcExpiry).toBe(lockAt + p.finalExpiryDeltaMs + 4 * H);
    // Guard lands about 4.5 h after end plus grace.
    expect((p.expectedGuardAt - (end + H)) / H).toBeCloseTo(4.5, 1);
  });

  it("fallback mode drops the hub hop from T", () => {
    const p = planHold({ lockAt, eventStart: start, eventEnd: end, graceMs: H, profile: "standard", receiver: "hub", hubHopDeltaMs: 4 * H });
    expect(p.tlcExpiryLimitMs).toBe(p.finalExpiryDeltaMs + 4 * H);
  });

  it("expiry demo uses the 160-minute minimum and fails back ~4 h after the lock", () => {
    const p = planHold({ lockAt, eventStart: start, eventEnd: end, graceMs: H, profile: "expiry_demo", receiver: "host", hubHopDeltaMs: 4 * H });
    expect(p.finalExpiryDeltaMs).toBe(MIN_FINAL_EXPIRY_DELTA_MS);
    expect(p.expectedTlcExpiry - lockAt).toBe(160 * M + 4 * H);
    expect(p.expectedFailBackAt - lockAt).toBe(160 * M + 4 * H - 161 * M);
    expect(p.expectedGuardAt - lockAt).toBe(160 * M + 4 * H - 191 * M);
  });

  it("pre-flight refuses outside the 72 h window and over-long events", () => {
    const opens = lockWindowOpensAt(start);
    expect(preflightGuard({ lockAt: opens - 1, eventStart: start, eventEnd: end, graceMs: H, profile: "standard", receiver: "host", hubHopDeltaMs: 4 * H, lockWindowOpensAt: opens }).reason).toBe("outside_lock_window");
    expect(preflightGuard({ lockAt, eventStart: start, eventEnd: start + 25 * H, graceMs: H, profile: "standard", receiver: "host", hubHopDeltaMs: 4 * H, lockWindowOpensAt: opens }).reason).toBe("event_too_long");
    expect(preflightGuard({ lockAt: end + H, eventStart: start, eventEnd: end, graceMs: H, profile: "standard", receiver: "host", hubHopDeltaMs: 4 * H, lockWindowOpensAt: opens }).reason).toBe("event_already_over");
    const ok = preflightGuard({ lockAt: opens, eventStart: start, eventEnd: end, graceMs: H, profile: "standard", receiver: "host", hubHopDeltaMs: 4 * H, lockWindowOpensAt: opens });
    expect(ok.ok).toBe(true);
    expect(ok.plan!.tlcExpiryLimitMs).toBeLessThan(MAX_TLC_EXPIRY_LIMIT_MS);
  });

  it("post-Received guard rejects a TLC that expires too early", () => {
    const tooSoon = end + H + 191 * M; // guard exactly at end plus grace
    expect(postReceivedGuard({ tlcExpiry: tooSoon, eventEnd: end, graceMs: H, profile: "standard" }).ok).toBe(false);
    expect(postReceivedGuard({ tlcExpiry: tooSoon + M, eventEnd: end, graceMs: H, profile: "standard" }).ok).toBe(true);
    const t = timelineFromTlcExpiry(tooSoon);
    expect(t.failBackAt).toBe(tooSoon - 161 * M);
    expect(t.alarmAt).toBe(t.guardAt - 60 * M);
  });
});

describe("units", () => {
  it("round-trips CKB and hex", () => {
    expect(ckbToShannons("100")).toBe(10_000_000_000n);
    expect(ckbToShannons(0.5)).toBe(50_000_000n);
    expect(shannonsToCkbString(10_050_000_000n)).toBe("100.5");
    expect(formatCkb("123456789012")).toBe("1,234.56789012 CKB");
    expect(fromHex(toHex(10_000_000_000n))).toBe(10_000_000_000n);
    expect(() => ckbToShannons("1.123456789")).toThrow();
  });
});

describe("crypto", () => {
  it("seals and opens with AAD binding", () => {
    const box = new SecretBox("ab".repeat(32));
    const sealed = box.seal("0xsecret", "preimage:abc");
    expect(sealed).not.toContain("secret");
    expect(box.open(sealed, "preimage:abc")).toBe("0xsecret");
    expect(() => box.open(sealed, "preimage:other")).toThrow();
  });

  it("makes sha256 hold-invoice preimages", () => {
    const { preimage, paymentHash } = newPreimage();
    expect(paymentHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(paymentHashOf(preimage)).toBe(paymentHash);
  });

  it("signs and verifies log entries", () => {
    const signer = new LogSigner(LogSigner.generatePkcs8());
    const sig = signer.sign("hello");
    expect(LogSigner.verify(signer.publicKeyB64u, "hello", sig)).toBe(true);
    expect(LogSigner.verify(signer.publicKeyB64u, "hellO", sig)).toBe(false);
  });

  it("verifies a WebCrypto P-256 ticket signature and round-trips the QR", async () => {
    const kp = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const spki = Buffer.from(await webcrypto.subtle.exportKey("spki", kp.publicKey)).toString("base64url");
    const msg = ticketTokenMessage({ eventId: "evt_1", ticketId: "ABCDEFGHJK", paymentHash: "0x" + "ab".repeat(32) });
    const sig = Buffer.from(await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, kp.privateKey, Buffer.from(msg))).toString("base64url");
    expect(verifyGuestSignature(spki, msg, sig)).toBe(true);
    expect(verifyGuestSignature(spki, msg + "x", sig)).toBe(false);
    const qr = encodeTicketQr({ e: "evt_1", t: "ABCDEFGHJK", h: "0x" + "ab".repeat(32), s: sig });
    expect(decodeTicketQr(qr)).toEqual({ v: 1, e: "evt_1", t: "ABCDEFGHJK", h: "0x" + "ab".repeat(32), s: sig });
    expect(decodeTicketQr("VOWD1.bad")).toBeNull();
  });
});
