import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { releaseRsvp } from "@/lib/server/services/rsvps";

export const POST = handle(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  return json(await releaseRsvp(getContext(), req, id));
});
