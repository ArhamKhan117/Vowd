// POST /api/host/events/:id/luma-match {csv}: matches a Luma guest export against this event's
// bonded RSVPs. Host only; the upload is not stored.
import { z } from "zod";
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { HttpError, assertSameOrigin, handle, json, readJson } from "@/lib/server/http";
import { requireOwnedEvent } from "@/lib/server/services/events";
import { MAX_LUMA_CSV_BYTES, matchLumaCsv } from "@/lib/server/services/luma-match";

const body = z.object({ csv: z.string().min(1).max(MAX_LUMA_CSV_BYTES) });
// The CSV cap counts characters; as JSON, escapes and non-ASCII names can take several bytes each.
const MAX_BODY_BYTES = 4 * MAX_LUMA_CSV_BYTES;

type Params = { params: Promise<{ id: string }> };

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  assertSameOrigin(ctx, req);
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  const { csv } = await readJson(req, body, { maxBytes: MAX_BODY_BYTES });
  try {
    return json(matchLumaCsv(ctx, ev, csv));
  } catch (err) {
    throw new HttpError(400, "bad_csv", err instanceof Error ? err.message : "Could not read that file");
  }
});
