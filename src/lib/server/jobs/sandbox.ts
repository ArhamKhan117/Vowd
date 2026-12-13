// Judge sandbox: anyone may try the full guest flow on a standing event, so its holds are
// released automatically two hours after they lock and are never settled (the settlement job
// skips the profile entirely).
import type { Ctx } from "../context";
import { requestCancel } from "../services/holds";
import { errMsg, newReport, withHold, type JobReport } from "./util";

export const SANDBOX_INTERVAL_MS = 60_000;
export const SANDBOX_HOLD_MS = 2 * 60 * 60_000;

export async function runSandbox(ctx: Ctx): Promise<JobReport> {
  const report = newReport("sandbox");
  const due = ctx.db
    .prepare(
      `SELECT h.id FROM holds h JOIN rsvps r ON r.id = h.rsvp_id JOIN events e ON e.id = r.event_id
       WHERE e.hold_profile = 'judge_sandbox' AND h.state = 'held' AND h.received_at IS NOT NULL AND h.received_at + ? <= ?
       ORDER BY h.received_at`,
    )
    .all(SANDBOX_HOLD_MS, ctx.clock.now()) as { id: string }[];
  for (const { id } of due) {
    report.examined++;
    try {
      await withHold(id, async () => {
        const after = await requestCancel(ctx, id, "judge_sandbox", "worker");
        if (after.state === "cancelled") report.changed++;
        else {
          report.errors++;
          report.notes.push(`sandbox cancel for ${id} not confirmed: ${after.last_error ?? "pending"}`);
        }
      });
    } catch (err) {
      report.errors++;
      report.notes.push(`sandbox cancel for ${id} failed: ${errMsg(err)}`);
    }
  }
  return report;
}
