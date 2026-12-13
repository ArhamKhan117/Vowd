import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { reportChannel } from "@/lib/server/services/guest-nodes";

export const POST = handle(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  return json(await reportChannel(getContext(), req, id));
});
