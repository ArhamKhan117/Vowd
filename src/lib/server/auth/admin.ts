// Operator access to the admin overview: an httpOnly cookie set after entering VOWD_ADMIN_SECRET,
// or the secret itself in `x-admin-secret` for scripts. The cookie value is an HMAC bound to the
// current admin secret, so rotating the secret signs every admin out. Wrong header secrets are
// counted per address, like the login form, so the header is no faster way to guess.
import { z } from "zod";
import type { Config } from "../config";
import type { Ctx } from "../context";
import { hmacHex, safeEqual, sha256Hex } from "../crypto";
import { HttpError, assertFailuresBelow, clientIp, recordFailure } from "../http";
import { readCookie } from "./cookies";

export const ADMIN_COOKIE = "vowd_admin";
export const ADMIN_HEADER = "x-admin-secret";
export const ADMIN_COOKIE_MAX_AGE_S = 12 * 60 * 60;

export const adminLoginSchema = z.object({ secret: z.string().min(1).max(500) });

export function adminCookieValue(config: Pick<Config, "VOWD_SESSION_SECRET" | "VOWD_ADMIN_SECRET">): string {
  return hmacHex(config.VOWD_SESSION_SECRET, `vowd-admin:v1:${sha256Hex(config.VOWD_ADMIN_SECRET)}`);
}

/** Constant-time comparison: hashing first makes the lengths equal. */
export function checkAdminSecret(config: Pick<Config, "VOWD_ADMIN_SECRET">, secret: string): boolean {
  return safeEqual(sha256Hex(secret), sha256Hex(config.VOWD_ADMIN_SECRET));
}

/** Wrong `x-admin-secret` values allowed per address before a 15-minute lockout. */
export const ADMIN_HEADER_FAILURES = 10;
const ADMIN_HEADER_WINDOW_MS = 15 * 60_000;

type AdminCtx = Pick<Ctx, "config" | "db" | "clock">;

/** Throws 429 while the caller's address is locked out of the header path. */
export function isAdmin(ctx: AdminCtx, req: Request): boolean {
  const cookie = readCookie(req, ADMIN_COOKIE);
  if (cookie && safeEqual(cookie, adminCookieValue(ctx.config))) return true;
  const header = req.headers.get(ADMIN_HEADER);
  if (!header) return false;
  const bucket = `admin-header:${clientIp(req, ctx.config)}`;
  assertFailuresBelow(ctx, bucket, ADMIN_HEADER_FAILURES, ADMIN_HEADER_WINDOW_MS, "Too many wrong admin secrets. Wait 15 minutes and try again.");
  if (checkAdminSecret(ctx.config, header)) return true;
  recordFailure(ctx, bucket, ADMIN_HEADER_WINDOW_MS);
  return false;
}

export function requireAdmin(ctx: AdminCtx, req: Request): void {
  if (!isAdmin(ctx, req)) throw new HttpError(401, "admin_required", "Admin sign-in required.");
}
