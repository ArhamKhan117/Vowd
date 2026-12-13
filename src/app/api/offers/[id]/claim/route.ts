import { getContext } from "@/lib/server/context";
import { handle, json, requireRsvp } from "@/lib/server/http";
import { buildTicket } from "@/lib/server/services/tickets";
import { claimOffer } from "@/lib/server/services/waitlist";

export const POST = handle(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const ctx = getContext();
  const rsvp = requireRsvp(ctx, req, id);
  claimOffer(ctx, rsvp.id);
  return json(buildTicket(ctx, rsvp.id));
});
