// POST /api/host/events/:id/repeat: weekly, every 2 weeks or monthly copies, drafts unless published.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { requireOwnedEvent } from "@/lib/server/services/events";
import { repeatEvent, repeatSchema } from "@/lib/server/services/series";

type Params = { params: Promise<{ id: string }> };

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  const input = await readJson(req, repeatSchema);
  return json(await repeatEvent(ctx, host, ev, input), { status: 201 });
});
