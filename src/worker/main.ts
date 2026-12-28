// The Vowd worker: the second Node process, next to the web app, that drives every hold from
// SQLite and node polling. Start order matters: take the single-instance lock, reconcile every
// live hold against node state (M12b: a crash must never leave a hold the nodes disagree with),
// and only then start the hold jobs. Mail and treasury work does not touch holds and starts at
// once. Run with `npm run worker`.
import path from "node:path";
import type { Server } from "node:http";
import type { Treasury, TreasuryChainAccess } from "@/lib/server/ckb/treasury";
import type { BadgeChain } from "@/lib/server/jobs/badges";
import { getContext, type Ctx } from "@/lib/server/context";
import { closeAll } from "@/lib/server/db";
import { workerJobs } from "@/lib/server/jobs";
import { writeHeartbeat } from "@/lib/server/jobs/health";
import { reconcileUntilReachable, type ReconcileSummary } from "@/lib/server/jobs/reconcile";
import { getSystemState } from "@/lib/server/jobs/util";
import { closeServer, startHealthServer } from "./health-server";
import { acquireWorkerLock, WorkerLockError, type WorkerLock } from "./lockfile";
import { Scheduler } from "./scheduler";

const SHUTDOWN_GRACE_MS = 10_000;
const DEFAULT_HEALTH_PORT = 41001;

type Phase = "starting" | "reconciling" | "running" | "stopping";

function log(line: string): void {
  console.log(`${new Date().toISOString()} [worker] ${line}`);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

async function makeTreasury(ctx: Ctx): Promise<(Treasury & TreasuryChainAccess) | null> {
  if (ctx.fiber.mode === "sim") return null;
  try {
    // Loaded only on a real network: the CKB SDK is heavy and the simulator never needs it.
    const { createTreasury } = await import("@/lib/server/ckb/treasury");
    return createTreasury({ keyFile: ctx.config.TREASURY_KEY_FILE, ckbRpcUrl: ctx.config.CKB_RPC_URL, network: ctx.fiber.mode === "mainnet" ? "mainnet" : "testnet" });
  } catch (err) {
    log(`treasury unavailable, guest gifts paused: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** Attendance badges are minted through the treasury's own queue (never in the simulator). */
async function makeBadgeChain(ctx: Ctx, treasury: TreasuryChainAccess | null): Promise<BadgeChain | null> {
  if (!treasury || ctx.fiber.mode === "sim") return null;
  const { createBadgeChain } = await import("@/lib/server/ckb/badge-chain");
  const spore = createBadgeChain({ treasury, network: ctx.fiber.mode });
  if (ctx.fiber.mode !== "testnet") return spore;
  // Sorus is loaded when it is chosen, or while an event already has its badges there.
  const createWith = ctx.config.VOWD_BADGE_KIND;
  const used = ctx.db.prepare("SELECT 1 FROM badge_clusters WHERE cluster_id LIKE 'sorus:%' LIMIT 1").get() !== undefined;
  if (createWith === "spore" && !used) return spore;
  const { createSorusBadgeChain } = await import("@/lib/server/ckb/sorus-badge-chain");
  return createSorusBadgeChain({ treasury, network: ctx.fiber.mode, spore, createWith });
}

function readReconciliation(ctx: Ctx): ReconcileSummary | null {
  const raw = getSystemState(ctx, "last_reconciliation");
  if (!raw) return null;
  try {
    return JSON.parse(raw) as ReconcileSummary;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  const lockFile = path.resolve(process.env.VOWD_WORKER_LOCK ?? "data/worker.lock");
  let lock: WorkerLock;
  try {
    lock = acquireWorkerLock(lockFile);
  } catch (err) {
    log(err instanceof WorkerLockError ? err.message : `cannot take the worker lock: ${String(err)}`);
    process.exitCode = 1;
    return;
  }

  let ctx: Ctx;
  try {
    ctx = getContext("worker");
  } catch (err) {
    lock.release();
    log(`cannot start: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  const startedAt = Date.now();
  let phase: Phase = "starting";
  const abort = new AbortController();
  const treasury = await makeTreasury(ctx);
  const badgeChain = await makeBadgeChain(ctx, treasury);
  // Vowd's watchtower wallet, where fnn's watchtower pays guest shares it settles: forwarded on.
  const towerChain =
    ctx.config.WATCHTOWER_KEY_FILE && ctx.fiber.mode !== "sim"
      ? await (await import("@/lib/server/jobs/watchtower-payouts")).createTowerChain({
          keyFile: ctx.config.WATCHTOWER_KEY_FILE,
          ckbRpcUrl: ctx.config.CKB_RPC_URL,
          network: ctx.fiber.mode === "mainnet" ? "mainnet" : "testnet",
        })
      : null;
  const scheduler = new Scheduler(ctx, workerJobs({ treasury, badgeChain, towerChain }), {
    log,
    onTick: () => writeHeartbeat(ctx),
    tickMs: 5_000,
  });

  const port = Number(process.env.VOWD_WORKER_HEALTH_PORT ?? DEFAULT_HEALTH_PORT);
  const server: Server | null = await startHealthServer({
    port,
    log,
    snapshot: () => ({
      ok: phase === "running",
      phase,
      pid: process.pid,
      startedAt,
      now: Date.now(),
      fiberMode: ctx.fiber.mode,
      paymentsPaused: getSystemState(ctx, "payments_paused") === "1",
      hubOk: getSystemState(ctx, "hub_ok") === "1",
      reconciliation: readReconciliation(ctx),
      jobs: scheduler.status(),
    }),
  });
  if (server) log(`health on http://127.0.0.1:${port}/health`);

  let stopping: Promise<void> | null = null;
  const shutdown = (signal: string): Promise<void> => {
    stopping ??= (async () => {
      phase = "stopping";
      log(`${signal}: stopping (waiting up to ${SHUTDOWN_GRACE_MS / 1000} s for running jobs)`);
      abort.abort();
      const clean = await scheduler.stop(SHUTDOWN_GRACE_MS);
      if (!clean) log("some jobs were still running at the deadline; their next run will pick up where they stopped");
      await closeServer(server);
      closeAll();
      lock.release();
      log("stopped");
    })();
    return stopping;
  };
  process.once("SIGINT", () => void shutdown("SIGINT").then(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown("SIGTERM").then(() => process.exit(0)));

  log(`starting (pid ${process.pid}, fiber ${ctx.fiber.mode}, db ${path.resolve(ctx.config.VOWD_DB_PATH)})`);
  writeHeartbeat(ctx);
  scheduler.start();

  phase = "reconciling";
  const rec = await reconcileUntilReachable(ctx, {
    sleep,
    signal: abort.signal,
    onRetry: (attempt, delay, report) =>
      log(`reconciliation waiting for the hub (attempt ${attempt}, retry in ${Math.round(delay / 1000)} s): ${report.notes.join("; ")}; payments paused`),
  });
  if (abort.signal.aborted) return;
  if (rec.summary) {
    const s = rec.summary;
    log(`${s.message} (changed ${s.changed}, unreadable ${s.unreadable}, check-in cancels resent ${s.checkinCancels})`);
  }
  scheduler.openGate();
  phase = "running";
  log("running");
}

main().catch((err: unknown) => {
  log(`fatal: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});
