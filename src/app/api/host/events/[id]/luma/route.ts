// GET /api/host/events/:id/luma: the Luma panel (connection, linked Luma event, live match).
// POST /api/host/events/:id/luma {lumaEventId}: links a Luma event and syncs it once.
// DELETE /api/host/events/:id/luma: unlinks it and deletes its Luma guest snapshot.
import { z } from "zod";
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json, rateLimit, readJson } from "@/lib/server/http";
import { requireOwnedEvent } from "@/lib/server/services/events";
import { linkLumaEvent, lumaPanel, unlinkLumaEvent } from "@/lib/server/services/luma-sync";

const body = z.object({ lumaEventId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,100}$/, "not a Luma event id") });

type Params = { params: Promise<{ id: string }> };

export const GET = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  return json(lumaPanel(ctx, host, ev));
});

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  const { lumaEventId } = await readJson(req, body);
  rateLimit(ctx, `luma-link:${host.id}`, 10, 60_000);
  return json(await linkLumaEvent(ctx, host, ev, lumaEventId));
});

export const DELETE = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  unlinkLumaEvent(ctx, host, ev);
  return json(lumaPanel(ctx, host, ev));
});
