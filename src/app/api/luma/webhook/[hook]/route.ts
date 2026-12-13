// POST /api/luma/webhook/:hook: Luma's signed webhook deliveries. No session: the signature
// (HMAC-SHA256 with the per-webhook secret) is the authentication. See services/luma-webhook.ts.
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { handleLumaWebhook } from "@/lib/server/services/luma-webhook";

type Params = { params: Promise<{ hook: string }> };

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const { status, body } = await handleLumaWebhook(ctx, (await params).hook, req);
  return json(body, { status });
});
