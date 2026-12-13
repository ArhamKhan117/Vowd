// Keeps linked Luma guest lists fresh: every 5 minutes for events that are upcoming or live, and
// on the next pass after a Luma webhook or a reconnect asks for it. Each sync is crash-safe (a
// lease that expires, and a snapshot swapped in one transaction) and idempotent (the snapshot is
// replaced, never appended). Calls are sequential, and a 429 or a low remaining budget pauses
// every event on that Luma key. It never touches holds, so it does not wait for reconciliation.
import type { Ctx } from "../context";
import { dueLumaLinks, syncLumaLink, type LumaOpts } from "../services/luma-sync";
import { newReport, type JobReport } from "./util";

/** How often the job looks for due links; each link itself syncs every 5 minutes at most. */
export const LUMA_SYNC_TICK_MS = 15_000;
/** Links synced per pass; the rest wait for the next pass. */
export const LUMA_SYNC_BATCH = 10;

export async function runLumaSync(ctx: Pick<Ctx, "db" | "clock" | "box" | "config">, opts: LumaOpts = {}): Promise<JobReport> {
  const report = newReport("luma_sync");
  const links = dueLumaLinks(ctx, LUMA_SYNC_BATCH);
  report.examined = links.length;
  for (const link of links) {
    // Re-checked per link: an earlier link in this pass may have paused or refused the key.
    const outcome = await syncLumaLink(ctx, link.event_id, opts);
    if (outcome.result === "synced") report.changed++;
    else if (outcome.result === "failed" || outcome.result === "rate_limited") {
      report.errors++;
      report.notes.push(`event ${link.event_id}: ${outcome.result === "failed" ? outcome.error : "rate limited by Luma"}`);
    }
  }
  return report;
}
