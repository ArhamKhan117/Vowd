import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DEFAULT_MAX_BODY_BYTES,
  HttpError,
  MAX_RATE_WINDOW_MS,
  StreamSlots,
  assertFailuresBelow,
  bucketKey,
  clientIp,
  rateLimit,
  readJson,
  readOptionalJson,
  recordFailure,
} from "@/lib/server/http";
import { makeTestEnv } from "../helpers/ctx";
import { httpError } from "./guest/helpers";

const behindCaddy = { VOWD_TRUSTED_PROXY_HEADER: "x-forwarded-for" };
const exposed = { VOWD_TRUSTED_PROXY_HEADER: undefined };

function withHeaders(headers: Record<string, string>): Request {
  return new Request("http://localhost/x", { headers });
}

/** A body that arrives in chunks with no Content-Length, like a chunked upload. */
function streamed(bytes: number): Request {
  const chunk = new TextEncoder().encode("x".repeat(1024));
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= bytes) return controller.close();
      controller.enqueue(chunk);
      sent += chunk.byteLength;
    },
  });
  return new Request("http://localhost/x", { method: "POST", body, duplex: "half" } as RequestInit);
}

describe("clientIp", () => {
  it("ignores forwarded-address headers unless our own proxy's header is configured", () => {
    const spoofed = withHeaders({ "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "198.51.100.1" });
    expect(clientIp(spoofed, exposed)).toBe("direct");
    // cf-connecting-ip is not the configured header, so it is never read.
    expect(clientIp(spoofed, behindCaddy)).toBe("198.51.100.1");
  });

  it("takes the right-most entry: the address the proxy itself saw", () => {
    const req = withHeaders({ "x-forwarded-for": "10.9.9.9, 1.2.3.4, 203.0.113.7" });
    expect(clientIp(req, behindCaddy)).toBe("203.0.113.7");
    expect(clientIp(withHeaders({ "x-forwarded-for": "2001:db8::1" }), behindCaddy)).toBe("2001:db8::1");
    expect(clientIp(withHeaders({}), behindCaddy)).toBe("direct");
    expect(clientIp(withHeaders({ "x-forwarded-for": "<script>" }), behindCaddy)).toBe("malformed");
  });

  it("keeps rate-limit bucket keys short and distinct", () => {
    expect(bucketKey("login:ip:1.2.3.4")).toBe("login:ip:1.2.3.4");
    const long = `code:ip:${"a".repeat(500)}`;
    const other = `code:ip:${"a".repeat(499)}b`;
    expect(bucketKey(long).length).toBeLessThanOrEqual(120);
    expect(bucketKey(long).startsWith("code:ip:")).toBe(true);
    expect(bucketKey(long)).not.toBe(bucketKey(other));
    const env = makeTestEnv();
    rateLimit(env.ctx, long, 5, 60_000);
    const stored = env.ctx.db.prepare("SELECT bucket FROM rate_limits").all() as { bucket: string }[];
    expect(stored.map((r) => r.bucket.length)).toEqual([bucketKey(long).length]);
  });

  it("refuses rate-limit windows longer than the purge job keeps rows", () => {
    const env = makeTestEnv();
    expect(() => rateLimit(env.ctx, "x", 1, MAX_RATE_WINDOW_MS + 1)).toThrow(/capped/);
  });
});

describe("readJson", () => {
  const schema = z.object({ note: z.string() });

  it("refuses a body over the cap, by declared length or as it streams in", async () => {
    const big = JSON.stringify({ note: "x".repeat(DEFAULT_MAX_BODY_BYTES) });
    const declared = new Request("http://localhost/x", { method: "POST", body: big, headers: { "content-type": "application/json" } });
    const err = await httpError(() => readJson(declared, schema));
    expect([err.status, err.code]).toEqual([413, "too_large"]);
    const chunked = await httpError(() => readJson(streamed(DEFAULT_MAX_BODY_BYTES + 4096), schema));
    expect([chunked.status, chunked.code]).toEqual([413, "too_large"]);
  });

  it("reads bodies within the cap, and a route can raise its own cap", async () => {
    const body = JSON.stringify({ note: "y".repeat(100_000) });
    const make = () => new Request("http://localhost/x", { method: "POST", body });
    expect((await httpError(() => readJson(make(), schema))).status).toBe(413);
    expect((await readJson(make(), schema, { maxBytes: 200_000 })).note).toHaveLength(100_000);
    const bad = await httpError(() => readJson(new Request("http://localhost/x", { method: "POST", body: "{nope" }), schema));
    expect(bad.code).toBe("bad_json");
  });

  it("readOptionalJson treats a missing or broken body as {} but still refuses an oversized one", async () => {
    expect(await readOptionalJson(new Request("http://localhost/x", { method: "POST" }))).toEqual({});
    expect(await readOptionalJson(new Request("http://localhost/x", { method: "POST", body: "{nope" }))).toEqual({});
    expect(await readOptionalJson(new Request("http://localhost/x", { method: "POST", body: '{"a":1}' }))).toEqual({ a: 1 });
    expect((await httpError(() => readOptionalJson(streamed(DEFAULT_MAX_BODY_BYTES + 4096)))).status).toBe(413);
  });
});

describe("failure lockout", () => {
  it("counts only recorded failures and locks out once the limit is reached", () => {
    const env = makeTestEnv();
    for (let i = 0; i < 3; i++) assertFailuresBelow(env.ctx, "wrong:x", 3, 60_000); // checks alone never count
    for (let i = 0; i < 3; i++) recordFailure(env.ctx, "wrong:x", 60_000);
    let err: unknown;
    try {
      assertFailuresBelow(env.ctx, "wrong:x", 3, 60_000, "Locked for now.");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(429);
    expect((err as HttpError).message).toBe("Locked for now.");
    env.clock.advance(60_000);
    expect(() => assertFailuresBelow(env.ctx, "wrong:x", 3, 60_000)).not.toThrow();
  });
});

describe("StreamSlots", () => {
  it("closes the oldest stream once a key has too many, and frees a slot on release", () => {
    const slots = new StreamSlots(2);
    const closed: string[] = [];
    const releases = ["a", "b", "c"].map((name) => {
      let release: () => void = () => {};
      release = slots.acquire("k", () => {
        closed.push(name);
        release();
      });
      return release;
    });
    expect(closed).toEqual(["a"]);
    expect(slots.count("k")).toBe(2);
    releases[1]!();
    releases[1]!();
    expect(slots.count("k")).toBe(1);
    releases[2]!();
    expect(slots.count("k")).toBe(0);
    expect(slots.count("other")).toBe(0);
  });
});
