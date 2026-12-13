// One worker per database: two would race each other's cancels and settles and double every
// email and keysend attempt. The lock is a file holding the owner's PID, created atomically; a
// lock left by a process that no longer exists is taken over.
import { mkdirSync, openSync, readFileSync, unlinkSync, writeSync, closeSync } from "node:fs";
import path from "node:path";

export class WorkerLockError extends Error {
  constructor(
    message: string,
    readonly ownerPid: number | null,
  ) {
    super(message);
    this.name = "WorkerLockError";
  }
}

export interface WorkerLock {
  readonly file: string;
  release(): void;
}

/** True when a process with this PID exists (even if owned by another user). */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readOwner(file: string): number | null {
  try {
    const pid = Number.parseInt(readFileSync(file, "utf8").trim(), 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

export function acquireWorkerLock(file: string, pid: number = process.pid): WorkerLock {
  const abs = path.resolve(file);
  mkdirSync(path.dirname(abs), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(abs, "wx", 0o644);
      try {
        writeSync(fd, `${pid}\n`);
      } finally {
        closeSync(fd);
      }
      return {
        file: abs,
        release() {
          // Only remove the lock if it is still ours.
          if (readOwner(abs) === pid) {
            try {
              unlinkSync(abs);
            } catch {
              // Already gone.
            }
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const owner = readOwner(abs);
      if (owner !== null && owner !== pid && pidAlive(owner)) {
        throw new WorkerLockError(`Another Vowd worker is running (pid ${owner}, lock ${abs})`, owner);
      }
      // Stale (dead owner, unreadable, or our own PID from a previous life): take it over.
      try {
        unlinkSync(abs);
      } catch {
        // Someone else removed it first; the next openSync decides.
      }
    }
  }
  throw new WorkerLockError(`Could not take the worker lock at ${abs}`, readOwner(abs));
}
