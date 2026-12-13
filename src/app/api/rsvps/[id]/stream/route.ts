import { verifyStreamToken } from "@/lib/server/auth/stream-token";
import { getContext } from "@/lib/server/context";
import type { RsvpRow } from "@/lib/server/db/rows";
import { HttpError, handle } from "@/lib/server/http";
import { authRsvp, streamTicket } from "@/lib/server/services/tickets";

// EventSource cannot set headers, so the stream accepts a read-only stream token (?t=, from
// POST /api/rsvps/:id/stream-token) instead of the RSVP secret.
export const GET = handle(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const ctx = getContext();
  const token = new URL(req.url).searchParams.get("t");
  if (token !== null) {
    const rsvp = ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(id) as RsvpRow | undefined;
    if (!rsvp || !verifyStreamToken(ctx.config, rsvp.id, token, ctx.clock.now())) throw new HttpError(404, "not_found", "Ticket not found");
    return streamTicket(ctx, req, rsvp.id);
  }
  const rsvp = authRsvp(ctx, req, id, { allowQuery: false });
  return streamTicket(ctx, req, rsvp.id);
});
