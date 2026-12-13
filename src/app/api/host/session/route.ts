// GET /api/host/session -> {signedIn}: always 200, so the console can check the session without a
// 401 showing up as a console error for signed-out visitors.
import { readHostSession } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const GET = handle(async (req: Request) => json({ signedIn: readHostSession(getContext(), req) !== null }));
