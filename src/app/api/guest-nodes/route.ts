import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { registerGuestNode } from "@/lib/server/services/guest-nodes";

export const POST = handle(async (req: Request) => json(await registerGuestNode(getContext(), req)));
