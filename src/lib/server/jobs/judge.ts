// Keeps the standing judge event open (rolls its 24-hour window forward before it ends), keeps the
// showcase events one to three days ahead, and keeps the demo host's hub channel details current.
// Never touches holds.
import type { Ctx } from "../context";
import { ensureDemoHost, ensureJudgeEvent, ensureShowcaseEvents } from "../services/judge";
import { errMsg, newReport, type JobReport } from "./util";

export const JUDGE_INTERVAL_MS = 10 * 60_000;

export async function runJudgeEvent(ctx: Ctx): Promise<JobReport> {
  const report = newReport("judge");
  // The standing judge event gifts to anyone who opens it: testnet only. Mainnet demos are
  // invite-only events a listed host creates.
  if (ctx.fiber.mode === "mainnet") return report;
  report.examined = 1;
  try {
    const before = ctx.db.prepare("SELECT ends_at FROM events WHERE slug = 'judge-demo'").get() as { ends_at: number } | undefined;
    const host = await ensureDemoHost(ctx);
    const ev = ensureJudgeEvent(ctx, host);
    const showcase = ensureShowcaseEvents(ctx, host);
    if (showcase) {
      report.changed += showcase;
      report.notes.push(`${showcase} showcase event(s) created or moved forward`);
    }
    if (!before || before.ends_at !== ev.ends_at) {
      report.changed += 1;
      report.notes.push(`judge event open until ${new Date(ev.ends_at).toISOString()}`);
    }
  } catch (err) {
    report.errors = 1;
    report.notes.push(`judge event refresh failed: ${errMsg(err)}`);
  }
  return report;
}
