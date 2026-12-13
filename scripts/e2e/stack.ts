// Starts an isolated Vowd stack for end-to-end runs: web (next dev) on 41050 and the worker,
// with its own database, worker lock and health port. Testnet by default (our own nodes);
// `--sim` adds the simulator on 41052. Ctrl-C stops everything this script started.
// Several stacks can run side by side: E2E_STACK names one (its database, lock and build
// directory) and E2E_WEB_PORT / E2E_HEALTH_PORT / E2E_SIM_PORT move its ports (41000-41099).
import { spawn, type ChildProcess } from "node:child_process";
import { ENV_PATH } from "../nodes/lib";

const sim = process.argv.includes("--sim");
process.loadEnvFile(ENV_PATH);
const name = process.env.E2E_STACK ? `e2e-${process.env.E2E_STACK}` : "e2e";
const webPort = process.env.E2E_WEB_PORT ?? "41050";
const healthPort = process.env.E2E_HEALTH_PORT ?? "41051";
const simPort = process.env.E2E_SIM_PORT ?? "41052";
for (const p of [webPort, healthPort, simPort]) {
  if (!/^410\d\d$/.test(p)) throw new Error(`port ${p} is outside 41000-41099`);
}
const env: NodeJS.ProcessEnv = {
  ...process.env,
  FIBER_MODE: sim ? "sim" : (process.env.FIBER_MODE ?? "testnet"),
  VOWD_DB_PATH: process.env.VOWD_DB_PATH ?? `./data/${name}-${sim ? "sim" : (process.env.FIBER_MODE ?? "testnet")}.db`,
  VOWD_PUBLIC_URL: `http://localhost:${webPort}`,
  SIM_FIBER_URL: `http://127.0.0.1:${simPort}`,
  SIM_FIBER_PORT: simPort,
  MAIL_PROVIDER: "dev",
  NEXT_DIST_DIR: `.next-${name}`,
  VOWD_WORKER_LOCK: sim ? `./data/${name}-sim-worker.lock` : `./data/${name}-worker.lock`,
  VOWD_WORKER_HEALTH_PORT: healthPort,
};
const children: ChildProcess[] = [];

function run(name: string, args: string[]): ChildProcess {
  const c = spawn("npx", args, { env, stdio: ["ignore", "pipe", "pipe"] });
  const tag = `[${name}]`.padEnd(9);
  c.stdout?.on("data", (d: Buffer) => process.stdout.write(d.toString().replace(/^(?=.)/gm, `${tag} `)));
  c.stderr?.on("data", (d: Buffer) => process.stderr.write(d.toString().replace(/^(?=.)/gm, `${tag} `)));
  children.push(c);
  return c;
}

async function waitFor(url: string, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if ((await fetch(url)).status < 500) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${url} did not come up`);
}

function stop(code = 0): void {
  for (const c of children) if (c.exitCode === null) c.kill("SIGTERM");
  setTimeout(() => process.exit(code), 2000).unref();
}
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());

async function main(): Promise<void> {
  if (sim) {
    run("sim", ["tsx", "scripts/sim-fiber.ts"]);
    await waitFor(`http://127.0.0.1:${simPort}/control/health`, 30_000);
  }
  await new Promise<void>((resolve, reject) => {
    const s = run("seed", ["tsx", "scripts/seed.ts"]);
    s.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`seed exited ${code}`))));
  });
  run("worker", ["tsx", "src/worker/main.ts"]);
  run("web", ["next", "dev", "--port", webPort]);
  await waitFor(`http://localhost:${webPort}/api/health`, 180_000);
  console.log(`\nE2E stack ${name} up (${env.FIBER_MODE}): http://localhost:${webPort}\n`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  stop(1);
});
