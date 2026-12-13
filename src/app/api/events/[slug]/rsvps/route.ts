import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { createRsvp } from "@/lib/server/services/rsvps";

export const POST = handle(async (req: Request, { params }: { params: Promise<{ slug: string }> }) => {
  const { slug } = await params;
  return json(await createRsvp(getContext(), req, slug), { status: 201 });
});
