// POST /api/admin/logout: clears the operator cookie.
import { ADMIN_COOKIE } from "@/lib/server/auth/admin";
import { clearCookie } from "@/lib/server/auth/cookies";
import { getContext } from "@/lib/server/context";
import { assertSameOrigin, handle, json } from "@/lib/server/http";

export const POST = handle(async (req: Request) => {
  const ctx = getContext();
  assertSameOrigin(ctx, req);
  const res = json({ ok: true });
  clearCookie(res, ctx.config, ADMIN_COOKIE);
  return res;
});
