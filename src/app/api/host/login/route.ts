// POST /api/host/login {email}: emails a single-use sign-in link. Same answer for every address.
import { loginSchema, requestMagicLink } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { assertSameOrigin, clientIp, handle, json, readJson } from "@/lib/server/http";

export const POST = handle(async (req: Request) => {
  const ctx = getContext();
  assertSameOrigin(ctx, req);
  const { email } = await readJson(req, loginSchema);
  return json(await requestMagicLink(ctx, email, clientIp(req, ctx.config)));
});
