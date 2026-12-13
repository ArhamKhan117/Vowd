// GET /auth/callback?token=: burns the sign-in link, starts a session and goes to the console.
import { NextResponse } from "next/server";
import { SESSION_COOKIE, SESSION_TTL_MS, consumeMagicLink } from "@/lib/server/auth/session";
import { setCookie } from "@/lib/server/auth/cookies";
import { getContext } from "@/lib/server/context";
import { HttpError, clientIp, handle, rateLimit } from "@/lib/server/http";
import { publicBase } from "@/lib/server/services/mail";

function redirect(url: string): NextResponse {
  const res = NextResponse.redirect(url, 303);
  res.headers.set("cache-control", "no-store");
  // The link secret is in this URL; never leak it to the next page's requests.
  res.headers.set("referrer-policy", "no-referrer");
  return res;
}

export const GET = handle(async (req: Request) => {
  const ctx = getContext();
  const base = publicBase(ctx.config);
  try {
    rateLimit(ctx, `callback:ip:${clientIp(req, ctx.config)}`, 30, 15 * 60_000);
  } catch (err) {
    if (err instanceof HttpError && err.status === 429) return redirect(`${base}/host/login?error=rate_limited`);
    throw err;
  }
  const token = new URL(req.url).searchParams.get("token") ?? "";
  const session = consumeMagicLink(ctx, token);
  if (!session) return redirect(`${base}/host/login?error=expired`);
  const res = redirect(`${base}/host`);
  setCookie(res, ctx.config, SESSION_COOKIE, session.token, { maxAgeSeconds: SESSION_TTL_MS / 1000 });
  return res;
});
