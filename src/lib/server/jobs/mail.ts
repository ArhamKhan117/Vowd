// Mail delivery: drains the `emails` outbox (services/mail.ts owns providers, claims and retries).
import type { Ctx } from "../context";
import { deliverPendingEmails } from "../services/mail";
import { newReport, type JobReport } from "./util";

export const MAIL_INTERVAL_MS = 5_000;

export async function runMail(ctx: Ctx): Promise<JobReport> {
  const report = newReport("mail");
  const sent = await deliverPendingEmails(ctx);
  report.changed = sent;
  return report;
}
