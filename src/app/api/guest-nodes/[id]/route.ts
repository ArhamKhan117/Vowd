import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { guestNodeDto, requireGuestNode } from "@/lib/server/services/guest-nodes";

export const GET = handle(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const ctx = getContext();
  return json(guestNodeDto(ctx, requireGuestNode(ctx, req, id).node));
});
