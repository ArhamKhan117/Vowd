import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JobSpec } from "@/lib/server/jobs";
import { newReport } from "@/lib/server/jobs/util";
import { acquireWorkerLock, pidAlive, WorkerLockError } from "@/worker/lockfile";
import { Scheduler } from "@/worker/scheduler";
import { makeTestEnv } from "../helpers/ctx";

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), "vowd-worker-test-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A PID that certainly does not exist: a child that has already exited. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((r) => child.on("exit", r));
  return child.pid!;
}

describe("worker lockfile", () => {
  it("takes the lock, refuses a second worker while the owner lives, and releases", () => {
    const file = path.join(tempDir(), "data", "worker.lock");
    const lock = acquireWorkerLock(file);
    expect(readFileSync(file, "utf8").trim()).toBe(String(process.pid));
    // Another live process (our parent) holds it: refused.
    writeFileSync(file, `${process.ppid}\n`);
    expect(() => acquireWorkerLock(file)).toThrow(WorkerLockError);
    // release() never removes someone else's lock.
    lock.release();
    expect(existsSync(file)).toBe(true);
    writeFileSync(file, `${process.pid}\n`);
    lock.release();
    expect(existsSync(file)).toBe(false);
  });

  it("takes over a stale lock left by a dead process", async () => {
    const file = path.join(tempDir(), "worker.lock");
    const pid = await deadPid();
    expect(pidAlive(pid)).toBe(false);
    writeFileSync(file, `${pid}\n`);
    const lock = acquireWorkerLock(file);
    expect(readFileSync(file, "utf8").trim()).toBe(String(process.pid));
    lock.release();
  });

  it("takes over an unreadable lock", () => {
    const file = path.join(tempDir(), "worker.lock");
    writeFileSync(file, "garbage");
    acquireWorkerLock(file).release();
    expect(existsSync(file)).toBe(false);
  });
});

function job(name: string, gated: boolean, run: () => Promise<void>, intervalMs = 10): JobSpec {
  return {
    name,
    gated,
    intervalMs,
    run: async () => {
      await run();
      return newReport(name);
    },
  };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("scheduler", () => {
  it("holds gated jobs until the gate opens, never overlaps a job with itself, and stop waits for runs in flight", async () => {
    const env = makeTestEnv();
    let free = 0;
    let gated = 0;
    let active = 0;
    let maxActive = 0;
    let slowDone = 0;
    const sched = new Scheduler(
      env.ctx,
      [
        job("free", false, async () => {
          free++;
        }),
        job("gated", true, async () => {
          gated++;
        }),
        job("slow", false, async () => {
          active++;
          maxActive = Math.max(maxActive, active);
          await wait(40);
          active--;
          slowDone++;
        }, 1),
      ],
      { staggerMs: 0 },
    );
    sched.start();
    await wait(60);
    expect(free).toBeGreaterThan(0);
    expect(gated).toBe(0);
    sched.openGate();
    await wait(60);
    expect(gated).toBeGreaterThan(0);
    expect(maxActive).toBe(1);

    const clean = await sched.stop(1_000);
    expect(clean).toBe(true);
    expect(active).toBe(0);
    const after = { free, gated, slowDone };
    await wait(50);
    expect({ free, gated, slowDone }).toEqual(after);
    const status = sched.status();
    expect(status.free!.runs).toBe(free);
    expect(status.slow!.lastOk).toBe(true);
  });

  it("records a job that throws and keeps scheduling it", async () => {
    const env = makeTestEnv();
    let calls = 0;
    const lines: string[] = [];
    const sched = new Scheduler(
      env.ctx,
      [
        job("boom", false, async () => {
          calls++;
          throw new Error("node exploded");
        }),
      ],
      { staggerMs: 0, log: (l) => lines.push(l) },
    );
    sched.start();
    await wait(80);
    await sched.stop(1_000);
    expect(calls).toBeGreaterThan(1);
    const s = sched.status().boom!;
    expect(s.failures).toBe(calls);
    expect(s.lastError).toBe("node exploded");
    // The same failure is logged once, not on every run (the fake clock does not move).
    expect(lines).toEqual(["[boom] failed: node exploded"]);
  });
});
