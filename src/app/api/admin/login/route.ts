// POST /api/admin/login {secret}: sets the operator cookie.
import { ADMIN_COOKIE, ADMIN_COOKIE_MAX_AGE_S, adminCookieValue, adminLoginSchema, checkAdminSecret } from "@/lib/server/auth/admin";
import { setCookie } from "@/lib/server/auth/cookies";
import { audit } from "@/lib/server/audit";
import { getContext } from "@/lib/server/context";
import { HttpError, assertSameOrigin, clientIp, handle, json, rateLimit, readJson } from "@/lib/server/http";

export const POST = handle(async (req: Request) => {
  const ctx = getContext();
  assertSameOrigin(ctx, req);
  rateLimit(ctx, `admin-login:${clientIp(req, ctx.config)}`, 5, 15 * 60_000);
  const { secret } = await readJson(req, adminLoginSchema);
  if (!checkAdminSecret(ctx.config, secret)) throw new HttpError(401, "wrong_secret", "That admin secret is not right.");
  audit(ctx, "admin", "admin", "session", "signed_in", {});
  const res = json({ ok: true });
  setCookie(res, ctx.config, ADMIN_COOKIE, adminCookieValue(ctx.config), { maxAgeSeconds: ADMIN_COOKIE_MAX_AGE_S, sameSite: "strict" });
  return res;
});
