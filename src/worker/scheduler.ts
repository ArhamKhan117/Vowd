// Runs each job on its own timer. A job's next run is scheduled only after the current one
// finishes, so a slow run (a node timing out) never overlaps itself; gated jobs wait until
// startup reconciliation opens the gate; stop() waits for runs in flight.
import type { Ctx } from "@/lib/server/context";
import type { JobReport, JobSpec } from "@/lib/server/jobs";

export interface JobStatus {
  name: string;
  intervalMs: number;
  gated: boolean;
  runs: number;
  failures: number;
  running: boolean;
  lastStartedAt: number | null;
  lastFinishedAt: number | null;
  lastDurationMs: number | null;
  lastOk: boolean | null;
  lastError: string | null;
  lastReport: JobReport | null;
}

export interface SchedulerOptions {
  log?: (line: string) => void;
  /** Called every `tickMs` while running (the worker writes its heartbeat here). */
  onTick?: () => void;
  tickMs?: number;
  /** Delay between first runs of consecutive jobs, so they do not all fire at once. */
  staggerMs?: number;
  /** Minimum gap between two identical log lines from one job. */
  logRepeatMs?: number;
}

export class Scheduler {
  private readonly statuses = new Map<string, JobStatus>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inflight = new Set<Promise<void>>();
  private readonly lastLog = new Map<string, { line: string; at: number }>();
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private gateOpen = false;
  private started = false;
  private stopped = false;

  constructor(
    private readonly ctx: Ctx,
    private readonly jobs: JobSpec[],
    private readonly opts: SchedulerOptions = {},
  ) {
    for (const j of jobs) {
      this.statuses.set(j.name, {
        name: j.name,
        intervalMs: j.intervalMs,
        gated: j.gated,
        runs: 0,
        failures: 0,
        running: false,
        lastStartedAt: null,
        lastFinishedAt: null,
        lastDurationMs: null,
        lastOk: null,
        lastError: null,
        lastReport: null,
      });
    }
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.jobs.filter((j) => !j.gated).forEach((j, i) => this.schedule(j, i * (this.opts.staggerMs ?? 200)));
    if (this.gateOpen) this.startGated();
    if (this.opts.onTick) {
      const tick = this.opts.onTick;
      this.tickTimer = setInterval(() => {
        try {
          tick();
        } catch (err) {
          this.log("scheduler", `tick failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }, this.opts.tickMs ?? 5_000);
    }
  }

  /** Lets gated jobs (everything touching holds) start; called once reconciliation is done. */
  openGate(): void {
    if (this.gateOpen) return;
    this.gateOpen = true;
    if (this.started) this.startGated();
  }

  get isGateOpen(): boolean {
    return this.gateOpen;
  }

  private startGated(): void {
    this.jobs.filter((j) => j.gated).forEach((j, i) => this.schedule(j, i * (this.opts.staggerMs ?? 200)));
  }

  private schedule(job: JobSpec, delayMs: number): void {
    if (this.stopped || this.timers.has(job.name)) return;
    this.timers.set(
      job.name,
      setTimeout(() => {
        this.timers.delete(job.name);
        if (this.stopped) return;
        const run = this.runOnce(job);
        this.inflight.add(run);
        void run.finally(() => {
          this.inflight.delete(run);
          const s = this.statuses.get(job.name);
          const spent = s?.lastDurationMs ?? 0;
          this.schedule(job, Math.max(0, job.intervalMs - spent));
        });
      }, delayMs),
    );
  }

  /** Runs one job now and records its status. Never throws. */
  async runOnce(job: JobSpec): Promise<void> {
    const s = this.statuses.get(job.name);
    if (!s || s.running) return;
    s.running = true;
    const started = this.ctx.clock.now();
    s.lastStartedAt = started;
    try {
      const report = await job.run(this.ctx);
      s.lastOk = true;
      s.lastError = null;
      s.lastReport = report;
      if (report.changed > 0 || report.errors > 0) {
        const notes = report.notes.length > 0 ? `: ${report.notes.slice(0, 5).join("; ")}` : "";
        this.log(job.name, `examined ${report.examined}, changed ${report.changed}, errors ${report.errors}${notes}`);
      }
    } catch (err) {
      s.failures++;
      s.lastOk = false;
      s.lastError = err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300);
      this.log(job.name, `failed: ${s.lastError}`);
    } finally {
      s.runs++;
      s.running = false;
      s.lastFinishedAt = this.ctx.clock.now();
      s.lastDurationMs = s.lastFinishedAt - started;
    }
  }

  /** Stops scheduling and waits up to `timeoutMs` for runs in flight. Returns true if all finished. */
  async stop(timeoutMs: number): Promise<boolean> {
    this.stopped = true;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    if (this.inflight.size === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    });
    await Promise.race([Promise.allSettled([...this.inflight]).then(() => undefined), timeout]);
    clearTimeout(timer);
    return this.inflight.size === 0;
  }

  status(): Record<string, JobStatus> {
    return Object.fromEntries([...this.statuses.entries()].map(([k, v]) => [k, { ...v }]));
  }

  private log(job: string, line: string): void {
    const log = this.opts.log;
    if (!log) return;
    // A node outage makes the poller fail every 2 s with the same message; say it once a minute.
    const now = this.ctx.clock.now();
    const prev = this.lastLog.get(job);
    if (prev && prev.line === line && now - prev.at < (this.opts.logRepeatMs ?? 60_000)) return;
    this.lastLog.set(job, { line, at: now });
    log(`[${job}] ${line}`);
  }
}
