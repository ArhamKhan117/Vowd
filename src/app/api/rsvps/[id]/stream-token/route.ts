// POST /api/rsvps/:id/stream-token -> {token, expiresAt}: a read-only token for the ticket
// stream URL, so the RSVP secret never appears in a URL.
import { mintStreamToken } from "@/lib/server/auth/stream-token";
import { getContext } from "@/lib/server/context";
import { handle, json, requireRsvp } from "@/lib/server/http";

export const POST = handle(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const ctx = getContext();
  const rsvp = requireRsvp(ctx, req, id);
  return json(mintStreamToken(ctx.config, rsvp.id, ctx.clock.now()));
});
