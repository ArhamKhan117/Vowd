// The wallet's link to Vowd's watchtower gateway: a stable per-wallet token, and no watchtower at
// all when its health check fails (fiber-js would otherwise refuse to start).
import { afterEach, describe, expect, it, vi } from "vitest";
import { TOKEN_RE } from "@/lib/server/watchtower/gateway";
import { watchtowerChannels, watchtowerHealthUrl, watchtowerRpcUrl, watchtowerToken } from "@/lib/client/watchtower";

const keyA = new Uint8Array(32).fill(1);
const keyB = new Uint8Array(32).fill(2);

afterEach(() => vi.unstubAllGlobals());

describe("watchtower link", () => {
  it("derives the same gateway token for a wallet every time, a different one per wallet, in the gateway's format", async () => {
    const a1 = await watchtowerToken(keyA);
    expect(a1).toBe(await watchtowerToken(keyA));
    expect(a1).not.toBe(await watchtowerToken(keyB));
    expect(TOKEN_RE.test(a1)).toBe(true);
    expect(keyA.every((b) => b === 1)).toBe(true); // the caller's key is left untouched
  });

  it("uses the watchtower only when its health check answers ok", async () => {
    expect(watchtowerHealthUrl("wss://tower.example.org/")).toBe("https://tower.example.org/health");
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })));
    const token = await watchtowerToken(keyA);
    expect(await watchtowerRpcUrl("wss://tower.example.org", keyA)).toEqual({ url: `wss://tower.example.org/w/${token}`, token });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ok: false }), { status: 503 })));
    expect(await watchtowerRpcUrl("wss://tower.example.org", keyA)).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new Error("offline"))));
    expect(await watchtowerRpcUrl("wss://tower.example.org", keyA)).toBeNull();
    expect(await watchtowerRpcUrl(null, keyA)).toBeNull();
  });

  it("reads which channels the watchtower holds for this wallet, and says nothing when it cannot tell", async () => {
    const seen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (seen.push(url), new Response(JSON.stringify({ ok: true, channels: ["0xABC"] }), { status: 200 }))));
    expect(await watchtowerChannels("wss://tower.example.org", "t".repeat(48))).toEqual(["0xabc"]);
    expect(seen).toEqual([`https://tower.example.org/s/${"t".repeat(48)}`]);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("x", { status: 500 })));
    expect(await watchtowerChannels("wss://tower.example.org", "t".repeat(48))).toBeNull();
  });
});
