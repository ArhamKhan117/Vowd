// The worker's job table: what runs, how often, and whether it must wait for startup
// reconciliation. Hold jobs are gated so none of them acts on a hold before its state has been
// rebuilt from the nodes; mail and treasury work never touches holds and starts at once.
import type { Ctx } from "../context";
import type { Treasury } from "../ckb/treasury";
import { BADGES_INTERVAL_MS, runBadges, type BadgeChain } from "./badges";
import { runForwarder, FORWARDER_INTERVAL_MS } from "./forwarder";
import { GUARD_INTERVAL_MS, runGuard } from "./guard";
import { HEALTH_INTERVAL_MS, runHealth } from "./health";
import { JUDGE_INTERVAL_MS, runJudgeEvent } from "./judge";
import { LUMA_SYNC_TICK_MS, runLumaSync } from "./luma-sync";
import { MAIL_INTERVAL_MS, runMail } from "./mail";
import { POLL_INTERVAL_MS, runPoller } from "./poller";
import { PURGE_INTERVAL_MS, runPurge } from "./purge";
import { QUORUM_INTERVAL_MS, runQuorum } from "./quorum";
import { REMINDERS_INTERVAL_MS, runReminders } from "./reminders";
import { runSandbox, SANDBOX_INTERVAL_MS } from "./sandbox";
import { runSeats, SEATS_INTERVAL_MS } from "./seats";
import { runSettlement, SETTLE_INTERVAL_MS } from "./settle";
import { runTreasuryBalance, runTreasuryFunder, TREASURY_BALANCE_INTERVAL_MS, TREASURY_FUNDER_INTERVAL_MS } from "./treasury";
import type { JobReport } from "./util";
import { runWatchtowerPayouts, WATCHTOWER_PAYOUTS_INTERVAL_MS, type TowerChain } from "./watchtower-payouts";

export interface JobSpec {
  name: string;
  intervalMs: number;
  /** Waits until startup reconciliation has completed. */
  gated: boolean;
  run: (ctx: Ctx) => Promise<JobReport>;
}

export interface JobDeps {
  treasury: Treasury | null;
  /** Mints attendance badges from the treasury; null in the simulator or without a treasury. */
  badgeChain?: BadgeChain | null;
  /** Vowd's watchtower wallet; null where its key is not configured. */
  towerChain?: TowerChain | null;
}

export function workerJobs(deps: JobDeps): JobSpec[] {
  return [
    { name: "poller", intervalMs: POLL_INTERVAL_MS, gated: true, run: (ctx) => runPoller(ctx, { cadenceMs: POLL_INTERVAL_MS }) },
    { name: "guard", intervalMs: GUARD_INTERVAL_MS, gated: true, run: runGuard },
    { name: "settle", intervalMs: SETTLE_INTERVAL_MS, gated: true, run: runSettlement },
    { name: "quorum", intervalMs: QUORUM_INTERVAL_MS, gated: true, run: runQuorum },
    { name: "sandbox", intervalMs: SANDBOX_INTERVAL_MS, gated: true, run: runSandbox },
    { name: "seats", intervalMs: SEATS_INTERVAL_MS, gated: true, run: runSeats },
    { name: "reminders", intervalMs: REMINDERS_INTERVAL_MS, gated: true, run: runReminders },
    { name: "forwarder", intervalMs: FORWARDER_INTERVAL_MS, gated: true, run: runForwarder },
    { name: "health", intervalMs: HEALTH_INTERVAL_MS, gated: true, run: (ctx) => runHealth(ctx) },
    { name: "judge", intervalMs: JUDGE_INTERVAL_MS, gated: true, run: runJudgeEvent },
    { name: "mail", intervalMs: MAIL_INTERVAL_MS, gated: false, run: runMail },
    { name: "treasury", intervalMs: TREASURY_FUNDER_INTERVAL_MS, gated: false, run: (ctx) => runTreasuryFunder(ctx, deps) },
    { name: "treasury_balance", intervalMs: TREASURY_BALANCE_INTERVAL_MS, gated: false, run: (ctx) => runTreasuryBalance(ctx, deps) },
    { name: "badges", intervalMs: BADGES_INTERVAL_MS, gated: false, run: (ctx) => runBadges(ctx, { chain: deps.badgeChain ?? null }) },
    { name: "purge", intervalMs: PURGE_INTERVAL_MS, gated: false, run: runPurge },
    { name: "luma_sync", intervalMs: LUMA_SYNC_TICK_MS, gated: false, run: (ctx) => runLumaSync(ctx) },
    { name: "watchtower_payouts", intervalMs: WATCHTOWER_PAYOUTS_INTERVAL_MS, gated: false, run: (ctx) => runWatchtowerPayouts(ctx, deps.towerChain ?? null) },
  ];
}

export type { JobReport } from "./util";
