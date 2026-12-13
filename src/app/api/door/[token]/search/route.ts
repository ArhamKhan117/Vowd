// GET /api/door/:token/search?q=: guests by name (at least 2 characters, at most 20 results,
// never emails).
import { requireDoor } from "@/lib/server/auth/door";
import { getContext } from "@/lib/server/context";
import { handle, json, rateLimit } from "@/lib/server/http";
import { searchGuests } from "@/lib/server/services/door";

type Params = { params: Promise<{ token: string }> };

export const GET = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const door = requireDoor(ctx, (await params).token);
  rateLimit(ctx, `door-search:${door.doorTokenId}`, 120, 60_000);
  return json(searchGuests(ctx, door, new URL(req.url).searchParams.get("q") ?? ""));
});
