import { getContext } from "@/lib/server/context";
import { handle } from "@/lib/server/http";
import { loadPublicEvent } from "@/lib/server/services/events-public";
import { noShowSentence } from "@/lib/server/services/destinations";
import { buildIcs, icsResponse } from "@/lib/server/services/ics";

export const GET = handle(async (_req: Request, { params }: { params: Promise<{ slug: string }> }) => {
  const { slug } = await params;
  const ctx = getContext();
  const { event } = loadPublicEvent(ctx, slug);
  return icsResponse(buildIcs(event, { publicUrl: ctx.config.VOWD_PUBLIC_URL, now: ctx.clock.now(), mode: ctx.config.FIBER_MODE, noShow: noShowSentence(ctx, event) }), event.slug);
});
