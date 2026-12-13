import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { getTicket } from "@/lib/server/services/rsvps";

export const GET = handle(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  return json(getTicket(getContext(), req, id));
});
