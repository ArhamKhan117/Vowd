// POST /api/host/logout: ends the session (CSRF-checked when there is one) and clears the cookie.
import { clearCookie } from "@/lib/server/auth/cookies";
import { SESSION_COOKIE, destroySession, readHostSession, requireHostSession } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const POST = handle(async (req: Request) => {
  const ctx = getContext();
  if (readHostSession(ctx, req)) destroySession(ctx, requireHostSession(ctx, req).tokenHash);
  const res = json({ ok: true });
  clearCookie(res, ctx.config, SESSION_COOKIE);
  return res;
});
