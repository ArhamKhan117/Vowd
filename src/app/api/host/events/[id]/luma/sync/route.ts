// POST /api/host/events/:id/luma/sync: "Sync now". Runs the same crash-safe sync as the worker
// (they share a lease, so a sync already in flight is not repeated) and returns the panel.
import { requireHost } from "@/lib/server/auth/session";
import { getContext } from "@/lib/server/context";
import { HttpError, handle, json, rateLimit } from "@/lib/server/http";
import { requireOwnedEvent } from "@/lib/server/services/events";
import { getLink, getLumaConnection, lumaPanel, syncLumaLink } from "@/lib/server/services/luma-sync";

type Params = { params: Promise<{ id: string }> };

const SYNC_WAIT_MS = 20_000;

export const POST = handle(async (req: Request, { params }: Params) => {
  const ctx = getContext();
  const host = requireHost(ctx, req);
  const ev = requireOwnedEvent(ctx, host, (await params).id);
  const conn = getLumaConnection(ctx, host.id);
  if (!conn) throw new HttpError(409, "luma_not_connected", "Connect Luma first.");
  if (!getLink(ctx, ev.id)) throw new HttpError(409, "luma_not_linked", "Link a Luma event first.");
  if (conn.status !== "active") throw new HttpError(409, "luma_key_refused", "Luma refused the saved key. Connect a new key.");
  rateLimit(ctx, `luma-sync:${ev.id}`, 6, 60_000);
  // A large guest list can take minutes to read: answer within 20 s and let the sync finish on
  // its own (the panel refreshes itself), so the request never outlives a proxy timeout.
  const sync = syncLumaLink(ctx, ev.id);
  sync.catch(() => undefined);
  const outcome = await Promise.race([sync, new Promise<null>((r) => setTimeout(() => r(null), SYNC_WAIT_MS))]);
  if (outcome && (outcome.result === "blocked" || outcome.result === "rate_limited")) {
    throw new HttpError(429, "luma_rate_limited", "Luma is rate limiting this calendar. Vowd tries again by itself shortly.");
  }
  return json({ ...lumaPanel(ctx, host, ev), outcome: outcome?.result ?? "running" });
});
