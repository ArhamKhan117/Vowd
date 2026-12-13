// POST /api/host/luma-prefill {url}: one-time prefill from a public Luma page (no sync).
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json, rateLimit, readJson } from "@/lib/server/http";
import { lumaPrefill, lumaPrefillSchema } from "@/lib/server/services/luma";

export const POST = handle(async (req: Request) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const { url } = await readJson(req, lumaPrefillSchema);
  rateLimit(ctx, `luma:${host.id}`, 10, 60_000);
  return json(await lumaPrefill(url));
});
