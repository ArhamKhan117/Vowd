// GET /api/host/luma: the host's Luma connection (never the key).
// POST /api/host/luma {apiKey}: validates the key with Luma, seals it and registers a webhook.
// DELETE /api/host/luma: removes the key, the webhook and every Luma guest snapshot.
import { z } from "zod";
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json, rateLimit, readJson } from "@/lib/server/http";
import { connectLuma, connectionDto, disconnectLuma, getLumaConnection } from "@/lib/server/services/luma-sync";

const body = z.object({ apiKey: z.string().min(1).max(1024) });

export const GET = handle(async (req: Request) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const conn = getLumaConnection(ctx, host.id);
  return json({ connection: conn ? connectionDto(conn) : null });
});

export const POST = handle(async (req: Request) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const { apiKey } = await readJson(req, body);
  rateLimit(ctx, `luma-connect:${host.id}`, 10, 10 * 60_000);
  return json({ connection: await connectLuma(ctx, host, apiKey) });
});

export const DELETE = handle(async (req: Request) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  await disconnectLuma(ctx, host);
  return json({ connection: null });
});
