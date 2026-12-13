import { describe, expect, it } from "vitest";
import { STREAM_TOKEN_TTL_MS, mintStreamToken, verifyStreamToken } from "@/lib/server/auth/stream-token";

const config = { VOWD_SESSION_SECRET: "s".repeat(64) };

describe("stream tokens", () => {
  it("are bound to one RSVP and expire", () => {
    const now = 1_800_000_000_000;
    const { token, expiresAt } = mintStreamToken(config, "rsvp-a", now);
    expect(expiresAt).toBe(now + STREAM_TOKEN_TTL_MS);
    expect(verifyStreamToken(config, "rsvp-a", token, now)).toBe(true);
    expect(verifyStreamToken(config, "rsvp-b", token, now)).toBe(false);
    expect(verifyStreamToken(config, "rsvp-a", token, expiresAt + 1)).toBe(false);
    expect(verifyStreamToken({ VOWD_SESSION_SECRET: "t".repeat(64) }, "rsvp-a", token, now)).toBe(false);
    expect(verifyStreamToken(config, "rsvp-a", `${expiresAt + 10 * STREAM_TOKEN_TTL_MS}.${token.split(".")[1]}`, now)).toBe(false);
    expect(verifyStreamToken(config, "rsvp-a", "garbage", now)).toBe(false);
  });
});
