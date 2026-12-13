import { getContext } from "@/lib/server/context";
import { handle, json, requireRsvp } from "@/lib/server/http";
import { issueCodeNonce } from "@/lib/server/services/codes";

export const POST = handle(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  const ctx = getContext();
  return json(await issueCodeNonce(ctx, req, requireRsvp(ctx, req, id)));
});
