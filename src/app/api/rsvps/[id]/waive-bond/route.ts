// POST /api/rsvps/:id/waive-bond: a guest with a good record (on the wallet this browser holds)
// confirms the seat with no bond.
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { claimWaiver } from "@/lib/server/services/trusted";

export const POST = handle(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const { id } = await params;
  return json(await claimWaiver(getContext(), req, id));
});
