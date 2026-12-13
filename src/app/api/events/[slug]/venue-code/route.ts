import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { judgeVenueCode } from "@/lib/server/services/codes";

// Only the standing judge event publishes its venue code (404 for every other event).
export const GET = handle(async (req: Request, { params }: { params: Promise<{ slug: string }> }) => {
  const { slug } = await params;
  return json(judgeVenueCode(getContext(), req, slug));
});
