// POST /api/host/demo-login: opens a fresh, isolated demo host account and signs it in, so a
// judge can try the host side without email. Each account is new and only sees its own events.
// Enabled only with VOWD_DEMO_HOSTS=1; the UI labels it as a demo account.
import { SESSION_COOKIE, SESSION_TTL_MS, createSession } from "@/lib/server/auth/session";
import { setCookie } from "@/lib/server/auth/cookies";
import { audit } from "@/lib/server/audit";
import { getContext } from "@/lib/server/context";
import { randomId } from "@/lib/server/crypto";
import { HttpError, assertSameOrigin, clientIp, handle, json, rateLimit } from "@/lib/server/http";

export const POST = handle(async (req: Request) => {
  const ctx = getContext();
  if (ctx.config.VOWD_DEMO_HOSTS !== "1") throw new HttpError(404, "not_found", "Demo accounts are not enabled here");
  assertSameOrigin(ctx, req);
  rateLimit(ctx, `demo-login:ip:${clientIp(req, ctx.config)}`, 10, 60 * 60_000);
  const id = randomId();
  const email = `demo-${id.toLowerCase().replace(/[^a-z0-9]/g, "")}@demo.vowd`;
  ctx.db
    .prepare("INSERT INTO hosts (id, email, name, created_at) VALUES (?, ?, ?, ?)")
    .run(id, email, "Demo host", ctx.clock.now());
  const session = createSession(ctx, id);
  audit(ctx, `host:${id}`, "host", id, "demo_account_created", {});
  const res = json({ ok: true, demo: true, csrfToken: session.csrfToken });
  setCookie(res, ctx.config, SESSION_COOKIE, session.token, { maxAgeSeconds: SESSION_TTL_MS / 1000 });
  return res;
});

/** GET: whether demo accounts are enabled, so the sign-in page can offer the button. */
export const GET = handle(async () => json({ enabled: getContext().config.VOWD_DEMO_HOSTS === "1" }));
