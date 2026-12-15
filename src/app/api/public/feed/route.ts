// GET /api/public/feed -> totals across Vowd and the next events anyone may join (landing page).
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { publicFeed } from "@/lib/server/services/public-feed";

export const GET = handle(async () => json(publicFeed(getContext())));
