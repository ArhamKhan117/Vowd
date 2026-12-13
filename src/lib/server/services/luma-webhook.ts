// Luma webhooks (https://help.luma.com/p/webhooks): Luma POSTs guest and event changes to
// /api/luma/webhook/<hook id>, where the hook id is an opaque random value per connection (never
// the secret). Each delivery is signed: Webhook-Signature "t=<unix seconds>,v1=<hex>", the hex
// being HMAC-SHA256 of "<t>.<raw body>" keyed with the webhook's secret (whsec_...). Vowd checks
// the signature over the raw bytes in constant time, refuses timestamps older than five minutes,
// ignores repeated Webhook-Ids, and only marks the linked event for a sync; the sync itself reads
// Luma through the API, so a forged or replayed delivery could at most cause an extra read.
import { createHmac, timingSafeEqual } from "node:crypto";
import { MINUTE_MS } from "@/lib/shared/units";
import type { Ctx } from "../context";
import { HttpError, clientIp, rateLimit } from "../http";
import { hookAad, requestLumaSync, type LumaConnectionRow } from "./luma-sync";

export const LUMA_WEBHOOK_MAX_BYTES = 256 * 1024;
export const LUMA_WEBHOOK_TOLERANCE_MS = 5 * MINUTE_MS;

export type SignatureCheck = "ok" | "malformed" | "stale" | "bad_signature";

export function signLumaPayload(secret: string, timestampS: number, rawBody: Buffer | string): string {
  const mac = createHmac("sha256", secret);
  mac.update(`${timestampS}.`);
  mac.update(rawBody);
  return mac.digest("hex");
}

export function verifyLumaSignature(secret: string, header: string | null, rawBody: Buffer, nowMs: number, toleranceMs = LUMA_WEBHOOK_TOLERANCE_MS): SignatureCheck {
  if (!header || header.length > 1024) return "malformed";
  const parts = new Map<string, string[]>();
  for (const part of header.split(",")) {
    const i = part.indexOf("=");
    if (i <= 0) continue;
    const k = part.slice(0, i).trim();
    parts.set(k, [...(parts.get(k) ?? []), part.slice(i + 1).trim()]);
  }
  const t = parts.get("t")?.[0] ?? "";
  const sigs = parts.get("v1") ?? [];
  if (!/^\d{1,12}$/.test(t) || sigs.length === 0) return "malformed";
  const ts = Number(t);
  if (Math.abs(nowMs - ts * 1000) > toleranceMs) return "stale";
  const expected = Buffer.from(signLumaPayload(secret, ts, rawBody), "utf8");
  // Several v1 values may be present while a secret is rotated; any match is enough.
  for (const sig of sigs) {
    const got = Buffer.from(sig.toLowerCase(), "utf8");
    if (got.length === expected.length && timingSafeEqual(got, expected)) return "ok";
  }
  return "bad_signature";
}

/** Reads the raw body bytes (the signature covers them exactly), refusing more than `max`. */
export async function readRawBody(req: Request, max = LUMA_WEBHOOK_MAX_BYTES): Promise<Buffer> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) throw new HttpError(413, "too_large", "That request is too large.");
  if (!req.body) return Buffer.alloc(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new HttpError(413, "too_large", "That request is too large.");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
const isObj = (v: Json | undefined): v is { [k: string]: Json } => !!v && typeof v === "object" && !Array.isArray(v);

/** The Luma event a delivery is about: data.event.id for guest.* and ticket.*, data.id for event.*. */
export function lumaEventIdOf(payload: Json): string | null {
  if (!isObj(payload) || !isObj(payload.data)) return null;
  const type = typeof payload.type === "string" ? payload.type : "";
  const data = payload.data;
  const id = type.startsWith("event.") ? data.id : isObj(data.event) ? data.event.id : data.event_id;
  return typeof id === "string" && id.length <= 100 ? id : null;
}

export interface WebhookResult {
  status: number;
  body: Record<string, unknown>;
}

export async function handleLumaWebhook(ctx: Pick<Ctx, "db" | "clock" | "box" | "config">, hookId: string, req: Request): Promise<WebhookResult> {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(hookId)) return { status: 410, body: { error: "unknown webhook" } };
  // Unknown hooks are answered before any write or body read. 410 tells Luma to pause a webhook
  // nobody here listens to any more (for example after a disconnect whose delete did not reach Luma).
  const conn = ctx.db.prepare("SELECT * FROM luma_connections WHERE hook_id = ?").get(hookId) as LumaConnectionRow | undefined;
  if (!conn || !conn.webhook_secret_enc) return { status: 410, body: { error: "unknown webhook" } };
  rateLimit(ctx, `luma-hook-ip:${clientIp(req, ctx.config)}`, 120, 60_000);
  rateLimit(ctx, `luma-hook:${hookId}`, 600, 60_000);
  const raw = await readRawBody(req);
  let secret: string;
  try {
    secret = ctx.box.open(conn.webhook_secret_enc, hookAad(hookId));
  } catch {
    return { status: 410, body: { error: "unknown webhook" } };
  }
  const check = verifyLumaSignature(secret, req.headers.get("webhook-signature"), raw, ctx.clock.now());
  if (check !== "ok") return { status: 401, body: { error: `signature ${check}` } };

  const deliveryId = (req.headers.get("webhook-id") ?? "").slice(0, 200);
  if (deliveryId) {
    const fresh = ctx.db.prepare("INSERT OR IGNORE INTO luma_webhook_deliveries (delivery_id, received_at) VALUES (?, ?)").run(`${hookId}:${deliveryId}`, ctx.clock.now());
    if (fresh.changes === 0) return { status: 200, body: { ok: true, duplicate: true } };
  }
  let payload: Json;
  try {
    payload = JSON.parse(raw.toString("utf8")) as Json;
  } catch {
    return { status: 400, body: { error: "bad json" } };
  }
  ctx.db.prepare("UPDATE luma_connections SET last_webhook_at = ? WHERE host_id = ?").run(ctx.clock.now(), conn.host_id);
  const lumaEventId = lumaEventIdOf(payload);
  const queued = lumaEventId ? requestLumaSync(ctx, conn.host_id, lumaEventId) : 0;
  return { status: 200, body: { ok: true, queued } };
}
