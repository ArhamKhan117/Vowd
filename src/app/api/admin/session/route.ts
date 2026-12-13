// GET /api/admin/session -> {signedIn}: always 200 (see /api/host/session).
import { isAdmin } from "@/lib/server/auth/admin";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const GET = handle(async (req: Request) => json({ signedIn: isAdmin(getContext(), req) }));
