// One-command local run, no Docker: `npm run local` (simulated Fiber, zero setup, labelled
// SIMULATED in the UI) or `npm run local -- --testnet` (our own fnn nodes; run nodes:setup,
// nodes:start and fund them first). Starts the simulator (sim only), seeds the demo host and
// the judge event, then the worker and the web app on http://localhost:41000. Ctrl-C stops all.
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { ENV_PATH, ensureEnvSecrets } from "./nodes/lib";

const testnet = process.argv.includes("--testnet");
const prod = process.argv.includes("--prod");
const children: ChildProcess[] = [];

ensureEnvSecrets({
  VOWD_SECRET_KEY: () => randomBytes(32).toString("hex"),
  VOWD_SESSION_SECRET: () => randomBytes(32).toString("hex"),
  VOWD_ADMIN_SECRET: () => randomBytes(18).toString("base64url"),
  VOWD_LOG_KEY: () => generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
});
process.loadEnvFile(ENV_PATH);

const env: NodeJS.ProcessEnv = {
  ...process.env,
  FIBER_MODE: testnet ? "testnet" : "sim",
  VOWD_DB_PATH: process.env.VOWD_DB_PATH_LOCAL ?? (testnet ? "./data/vowd.db" : "./data/local-sim.db"),
  SIM_FIBER_URL: "http://127.0.0.1:41002",
  VOWD_PUBLIC_URL: process.env.VOWD_PUBLIC_URL ?? "http://localhost:41000",
};

function run(name: string, cmd: string, args: string[]): ChildProcess {
  const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  const tag = `[${name}]`.padEnd(9);
  child.stdout?.on("data", (d: Buffer) => process.stdout.write(d.toString().replace(/^(?=.)/gm, `${tag} `)));
  child.stderr?.on("data", (d: Buffer) => process.stderr.write(d.toString().replace(/^(?=.)/gm, `${tag} `)));
  children.push(child);
  return child;
}

function once(name: string, cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const c = run(name, cmd, args);
    c.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${name} exited with ${code}`))));
  });
}

async function waitFor(url: string, ms = 30_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      await fetch(url);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error(`${url} did not come up`);
}

function shutdown(code = 0): void {
  for (const c of children) if (c.exitCode === null) c.kill("SIGTERM");
  setTimeout(() => process.exit(code), 1500).unref();
}
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

async function main(): Promise<void> {
  console.log(testnet ? "Vowd local run on Fiber testnet (your own nodes)" : "Vowd local run with SIMULATED Fiber (no testnet funds needed)");
  if (!testnet) {
    run("sim", "npx", ["tsx", "scripts/sim-fiber.ts"]);
    await waitFor("http://127.0.0.1:41002/control/health");
  }
  await once("seed", "npx", ["tsx", "scripts/seed.ts"]);
  run("worker", "npx", ["tsx", "src/worker/main.ts"]);
  if (prod) {
    await once("build", "npx", ["next", "build"]);
    run("web", "npx", ["next", "start", "--port", "41000"]);
  } else {
    run("web", "npx", ["next", "dev", "--port", "41000"]);
  }
  await waitFor("http://localhost:41000/api/health", 120_000);
  console.log("\nVowd is up: http://localhost:41000  (judge event: http://localhost:41000/e/judge-demo)\n");
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  shutdown(1);
});
