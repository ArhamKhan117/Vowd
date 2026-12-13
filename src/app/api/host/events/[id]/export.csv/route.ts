// GET /api/host/events/:id/export.csv: guests with names and emails (host only).
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { handle } from "@/lib/server/http";
import { attendeeCsv, csvFilename } from "@/lib/server/services/csv";
import { requireOwnedEvent } from "@/lib/server/services/events";

type Params = { params: Promise<{ id: string }> };

export const GET = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  return new Response(attendeeCsv(ctx, ev), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${csvFilename(ev)}"`,
      "cache-control": "no-store",
    },
  });
});
