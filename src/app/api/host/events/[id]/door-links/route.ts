// GET /api/host/events/:id/door-links (urls are empty: only hashes are stored) and POST {label?}
// (the response's url is the only time the full link is shown).
import { createDoorLink, createDoorLinkSchema, listDoorLinks } from "@/lib/server/auth/door";
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { requireOwnedEvent } from "@/lib/server/services/events";

type Params = { params: Promise<{ id: string }> };

export const GET = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  return json(listDoorLinks(ctx, requireOwnedEvent(ctx, host, (await params).id)));
});

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  const { label } = await readJson(req, createDoorLinkSchema);
  return json(createDoorLink(ctx, host, ev, label), { status: 201 });
});
