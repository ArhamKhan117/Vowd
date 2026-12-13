// POST /api/door/:token/scan {qr}: verifies the guest-signed ticket and checks the guest in.
import { requireDoor } from "@/lib/server/auth/door";
import { getContext } from "@/lib/server/context";
import { handle, json, rateLimit, readJson } from "@/lib/server/http";
import { scanSchema, scanTicket } from "@/lib/server/services/door";

type Params = { params: Promise<{ token: string }> };

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const door = requireDoor(ctx, (await params).token);
  rateLimit(ctx, `door:${door.doorTokenId}`, 240, 60_000);
  const { qr } = await readJson(req, scanSchema);
  return json(await scanTicket(ctx, door, qr));
});
