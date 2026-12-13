import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { publicEventDto } from "@/lib/server/services/events-public";

export const GET = handle(async (_req: Request, { params }: { params: Promise<{ slug: string }> }) => {
  const { slug } = await params;
  return json(await publicEventDto(getContext(), slug));
});
