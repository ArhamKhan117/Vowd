// Helpers shared by every route handler: JSON responses, size-capped body parsing, guest RSVP
// auth, client addresses, rate limits, stream caps and CSRF origin checks.
import { NextResponse } from "next/server";
import type { z } from "zod";
import { getConfig, type Config } from "./config";
import type { Ctx } from "./context";
import { safeEqual, sha256Hex } from "./crypto";
import type { RsvpRow } from "./db/rows";

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export function json<T>(data: T, init: ResponseInit = {}): NextResponse {
  return NextResponse.json(data, { ...init, headers: { "cache-control": "no-store", ...(init.headers ?? {}) } });
}

export function problem(status: number, code: string, message: string, extra: Record<string, unknown> = {}): NextResponse {
  return json({ error: { code, message, ...extra } }, { status });
}

/** Wraps a handler: HttpError becomes a JSON problem; anything else a 500 without internals. */
export function handle<A extends unknown[]>(fn: (...args: A) => Promise<Response>): (...args: A) => Promise<Response> {
  return async (...args: A) => {
    try {
      return await fn(...args);
    } catch (err) {
      if (err instanceof HttpError) return problem(err.status, err.code, err.message, err.extra);
      console.error("[vowd] unhandled route error:", err instanceof Error ? err.message : err);
      return problem(500, "internal", "Something went wrong on our side. Your hold is safe; please try again.");
    }
  };
}

/** Default cap for JSON request bodies; every route but the Luma CSV upload fits well inside it. */
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;

export interface BodyLimit {
  maxBytes?: number;
}

function tooLarge(): HttpError {
  return new HttpError(413, "too_large", "That request is too large.");
}

/**
 * Reads the body as text, refusing more than `maxBytes`. The declared length is checked first and
 * the stream is counted as it arrives, so a client that lies about its length is cut off too.
 */
export async function readBodyText(req: Request, opts: BodyLimit = {}): Promise<string> {
  const max = opts.maxBytes ?? DEFAULT_MAX_BODY_BYTES;
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) throw tooLarge();
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  // TextDecoder drops a leading byte-order mark, as Request.json() does.
  return new TextDecoder().decode(Buffer.concat(chunks, total));
}

async function readJsonValue(req: Request, opts: BodyLimit): Promise<unknown> {
  const text = await readBodyText(req, opts);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, "bad_json", "Request body must be JSON");
  }
}

export async function readJson<S extends z.ZodType>(req: Request, schema: S, opts: BodyLimit = {}): Promise<z.infer<S>> {
  const body = await readJsonValue(req, opts);
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw new HttpError(400, "invalid", parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  }
  return parsed.data;
}

/** For endpoints whose body is optional: empty or malformed JSON reads as `{}`; an oversized body is still refused. */
export async function readOptionalJson(req: Request, opts: BodyLimit = {}): Promise<unknown> {
  try {
    return (await readJsonValue(req, opts)) ?? {};
  } catch (err) {
    if (err instanceof HttpError && err.code === "bad_json") return {};
    throw err;
  }
}

export const RSVP_SECRET_HEADER = "x-vowd-rsvp-secret";

/** Guest endpoints are authenticated by the RSVP secret the guest's browser received at RSVP time. */
export function requireRsvp(ctx: Pick<Ctx, "db">, req: Request, rsvpId: string): RsvpRow {
  const secret = req.headers.get(RSVP_SECRET_HEADER) ?? "";
  const rsvp = ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(rsvpId) as RsvpRow | undefined;
  if (!rsvp || !secret || !safeEqual(sha256Hex(secret), rsvp.secret_hash)) {
    throw new HttpError(404, "not_found", "Ticket not found");
  }
  return rsvp;
}

type ProxyConfig = Pick<Config, "VOWD_TRUSTED_PROXY_HEADER">;

function ambientProxyConfig(): ProxyConfig {
  try {
    return getConfig();
  } catch {
    // Scripts and tests without a full environment: trust no forwarded header.
    return { VOWD_TRUSTED_PROXY_HEADER: undefined };
  }
}

let warnedUntrustedProxy = false;

/**
 * The visitor's address for rate limits. Only the header our own proxy sets is read
 * (VOWD_TRUSTED_PROXY_HEADER); its right-most entry is the address the proxy itself saw, since
 * a proxy appends to whatever the client sent. Without that setting every request is "direct":
 * a forwarded header from the open internet is just a value the client chose.
 * Pass the context's config; without it the process config is used.
 */
export function clientIp(req: Request, config: ProxyConfig = ambientProxyConfig()): string {
  const header = config.VOWD_TRUSTED_PROXY_HEADER;
  if (!header) {
    if (!warnedUntrustedProxy && (req.headers.has("x-forwarded-for") || req.headers.has("cf-connecting-ip"))) {
      warnedUntrustedProxy = true;
      console.warn("[vowd] requests carry a forwarded-address header but VOWD_TRUSTED_PROXY_HEADER is not set: per-address rate limits are shared by every visitor.");
    }
    return "direct";
  }
  const last = (req.headers.get(header) ?? "").split(",").at(-1)?.trim() ?? "";
  if (!last) return "direct";
  return /^[0-9A-Za-z.:%_-]{1,64}$/.test(last) ? last : "malformed";
}

/** Every rate-limit window is at most this long; the purge job relies on it. */
export const MAX_RATE_WINDOW_MS = 60 * 60_000;
const MAX_BUCKET_CHARS = 120;

/** Keeps bucket keys short: a long one keeps its readable prefix and ends in a hash of the whole. */
export function bucketKey(bucket: string): string {
  if (bucket.length <= MAX_BUCKET_CHARS) return bucket;
  return `${bucket.slice(0, MAX_BUCKET_CHARS - 65)}~${sha256Hex(bucket)}`;
}

function assertWindow(windowMs: number): void {
  if (windowMs > MAX_RATE_WINDOW_MS) throw new Error(`rate-limit windows are capped at ${MAX_RATE_WINDOW_MS} ms`);
}

interface WindowRow {
  count: number;
  window_start: number;
}

function readWindow(ctx: Pick<Ctx, "db">, key: string): WindowRow | undefined {
  return ctx.db.prepare("SELECT count, window_start FROM rate_limits WHERE bucket = ?").get(key) as WindowRow | undefined;
}

function bump(ctx: Pick<Ctx, "db" | "clock">, key: string, row: WindowRow | undefined, windowMs: number): void {
  const now = ctx.clock.now();
  if (!row || now - row.window_start >= windowMs) {
    ctx.db
      .prepare("INSERT INTO rate_limits (bucket, count, window_start) VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET count = 1, window_start = excluded.window_start")
      .run(key, now);
    return;
  }
  ctx.db.prepare("UPDATE rate_limits SET count = count + 1 WHERE bucket = ?").run(key);
}

function limited(ctx: Pick<Ctx, "clock">, row: WindowRow | undefined, limit: number, windowMs: number, message: string): HttpError | null {
  const now = ctx.clock.now();
  if (!row || now - row.window_start >= windowMs || row.count < limit) return null;
  return new HttpError(429, "rate_limited", message, { retryAfterMs: row.window_start + windowMs - now });
}

const TOO_MANY = "Too many requests; please wait a moment and try again.";

/** Fixed-window limiter in SQLite so it holds across the web processes. */
export function rateLimit(ctx: Pick<Ctx, "db" | "clock">, bucket: string, limit: number, windowMs: number): void {
  assertWindow(windowMs);
  const key = bucketKey(bucket);
  const row = readWindow(ctx, key);
  const refusal = limited(ctx, row, limit, windowMs, TOO_MANY);
  if (refusal) throw refusal;
  bump(ctx, key, row, windowMs);
}

/**
 * Lockout after repeated failures (wrong secrets, wrong codes): throws 429 once `limit` failures
 * were recorded in the current window. Call it before checking, and recordFailure after a miss,
 * so right answers never count.
 */
export function assertFailuresBelow(
  ctx: Pick<Ctx, "db" | "clock">,
  bucket: string,
  limit: number,
  windowMs: number,
  message = TOO_MANY,
): void {
  assertWindow(windowMs);
  const refusal = limited(ctx, readWindow(ctx, bucketKey(bucket)), limit, windowMs, message);
  if (refusal) throw refusal;
}

export function recordFailure(ctx: Pick<Ctx, "db" | "clock">, bucket: string, windowMs: number): void {
  assertWindow(windowMs);
  const key = bucketKey(bucket);
  bump(ctx, key, readWindow(ctx, key), windowMs);
}

/**
 * In-process cap on concurrent long-lived responses (SSE) per key. Opening one past the cap closes
 * the oldest, so a reloaded tab never locks itself out while a dead connection lingers.
 */
export class StreamSlots {
  private readonly open = new Map<string, { close: () => void }[]>();

  constructor(readonly perKey: number) {}

  /** Registers a stream; call the returned function whenever it ends (safe to call twice). */
  acquire(key: string, close: () => void): () => void {
    const slot = { close };
    const list = this.open.get(key) ?? [];
    list.push(slot);
    this.open.set(key, list);
    const release = () => {
      const current = this.open.get(key);
      if (!current) return;
      const i = current.indexOf(slot);
      if (i >= 0) current.splice(i, 1);
      if (current.length === 0) this.open.delete(key);
    };
    while (list.length > this.perKey) {
      const oldest = list.shift();
      try {
        oldest?.close();
      } catch {
        // The oldest stream was already gone.
      }
    }
    return release;
  }

  count(key: string): number {
    return this.open.get(key)?.length ?? 0;
  }
}

/** CSRF defence for cookie-authenticated (host) mutations: the Origin must be our own. */
export function assertSameOrigin(ctx: Pick<Ctx, "config">, req: Request): void {
  const origin = req.headers.get("origin");
  if (!origin) throw new HttpError(403, "bad_origin", "Missing Origin header");
  const allowed = new Set([new URL(ctx.config.VOWD_PUBLIC_URL).origin]);
  const host = req.headers.get("host");
  if (host) {
    allowed.add(`http://${host}`);
    allowed.add(`https://${host}`);
  }
  if (!allowed.has(origin)) throw new HttpError(403, "bad_origin", "Cross-origin request refused");
}
