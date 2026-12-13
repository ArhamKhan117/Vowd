// POST /api/door/:token/checkin-by-name {rsvpId}: for guests without their QR (no signature;
// the door link that did it is recorded).
import { requireDoor } from "@/lib/server/auth/door";
import { getContext } from "@/lib/server/context";
import { handle, json, rateLimit, readJson } from "@/lib/server/http";
import { checkinByName, checkinByNameSchema } from "@/lib/server/services/door";

type Params = { params: Promise<{ token: string }> };

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const door = requireDoor(ctx, (await params).token);
  rateLimit(ctx, `door:${door.doorTokenId}`, 240, 60_000);
  const { rsvpId } = await readJson(req, checkinByNameSchema);
  return json(await checkinByName(ctx, door, rsvpId));
});
