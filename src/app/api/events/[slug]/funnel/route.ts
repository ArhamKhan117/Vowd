import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { recordFunnel } from "@/lib/server/services/events-public";

export const POST = handle(async (req: Request, { params }: { params: Promise<{ slug: string }> }) => {
  const { slug } = await params;
  return json(await recordFunnel(getContext(), req, slug));
});
