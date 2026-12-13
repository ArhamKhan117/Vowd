// GET /api/door/:token: what the scanner shows above the camera.
import { requireDoor } from "@/lib/server/auth/door";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { doorInfo } from "@/lib/server/services/door";

type Params = { params: Promise<{ token: string }> };

export const GET = handle(async (_req: Request, { params }: Params) => {
  const ctx = getContext();
  return json(doorInfo(ctx, requireDoor(ctx, (await params).token)));
});
