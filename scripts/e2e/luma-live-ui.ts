// UI pass for the live Luma panel on the host dashboard, against a SIMULATED stack and the fake
// Luma server (tests/helpers/luma-fake.ts) on loopback. Nothing here talks to the real Luma.
//   npx tsx scripts/e2e/luma-live-ui.ts
// Ports 41070 (web, next dev with NEXT_DIST_DIR=.next-luma), 41071 (Fiber simulator), 41072 (fake
// Luma), 41073 (worker health). Database data/luma.db. Screenshots in test-results/luma/.
// To run beside other stacks: LUMA_UI_PORT moves the four ports (web is LUMA_UI_PORT, then +1..+3),
// LUMA_UI_DB names the database and LUMA_UI_DIST the build folder.
// next dev rewrites tsconfig.json and next-env.d.ts; both are restored on exit.
import { chromium, type Page } from "@playwright/test";
import Database from "better-sqlite3";
import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes, webcrypto } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ticketTokenMessage } from "../../src/lib/shared/signing";
import { FakeLuma } from "../../tests/helpers/luma-fake";

const PORT = Number(process.env.LUMA_UI_PORT ?? 41070);
if (!Number.isInteger(PORT) || PORT < 41000 || PORT + 3 > 41099) throw new Error(`LUMA_UI_PORT ${PORT} must leave four ports inside 41000-41099`);
const WEB = PORT;
const SIM = PORT + 1;
const LUMA = PORT + 2;
const HEALTH = PORT + 3;
const BASE = `http://localhost:${WEB}`;
const DB = process.env.LUMA_UI_DB ?? "data/luma.db";
const LOCK = DB.replace(/\.db$/, "") + "-worker.lock";
const OUT = "test-results/luma";
const SCRATCH = process.env.LUMA_UI_SCRATCH ?? path.resolve("data/luma-ui-backup");
const children: ChildProcess[] = [];
// Binaries directly (not npx), so stopping a child stops the process we started.
const TSX = path.resolve("node_modules/.bin/tsx");
const NEXT = path.resolve("node_modules/.bin/next");
const errors: string[] = [];

function log(...a: unknown[]): void {
  console.log(`[luma-ui ${new Date().toISOString().slice(11, 19)}]`, ...a);
}

function check(ok: unknown, what: string): void {
  if (!ok) throw new Error(`FAILED: ${what}`);
  log("ok:", what);
}

const env: NodeJS.ProcessEnv = {
  ...process.env,
  NODE_ENV: "development",
  FIBER_MODE: "sim",
  VOWD_DB_PATH: DB,
  SIM_FIBER_URL: `http://127.0.0.1:${SIM}`,
  SIM_FIBER_PORT: String(SIM),
  VOWD_PUBLIC_URL: BASE,
  LUMA_API_URL: `http://127.0.0.1:${LUMA}`,
  NEXT_DIST_DIR: process.env.LUMA_UI_DIST ?? ".next-luma",
  VOWD_WORKER_HEALTH_PORT: String(HEALTH),
  VOWD_WORKER_LOCK: LOCK,
  VOWD_SECRET_KEY: randomBytes(32).toString("hex"),
  VOWD_SESSION_SECRET: randomBytes(32).toString("hex"),
  VOWD_ADMIN_SECRET: randomBytes(18).toString("base64url"),
  VOWD_LOG_KEY: generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url"),
  MAIL_PROVIDER: "dev",
};

function run(name: string, cmd: string, args: string[]): ChildProcess {
  const child = spawn(cmd, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  const tag = `[${name}] `;
  const quiet = (s: string) => /GET \/api\/host\/events\/[^ ]+\/luma 200|compiled|Compiling/.test(s);
  child.stdout?.on("data", (d: Buffer) => d.toString().split("\n").filter((l) => l && !quiet(l)).forEach((l) => process.stdout.write(tag + l + "\n")));
  child.stderr?.on("data", (d: Buffer) => process.stderr.write(tag + d.toString()));
  children.push(child);
  return child;
}

function once(name: string, cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    run(name, cmd, args).on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${name} exited with ${code}`))));
  });
}

async function waitFor(url: string, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if ((await fetch(url)).status < 500) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${url} did not come up`);
}

// ---------- host and guests over HTTP ----------

class Host {
  cookie = "";
  csrf = "";
  async req<T>(method: string, p: string, body?: unknown): Promise<T> {
    const res = await fetch(BASE + p, {
      method,
      headers: { "content-type": "application/json", origin: BASE, cookie: this.cookie, "x-csrf-token": this.csrf },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "manual",
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${p} -> ${res.status} ${text.slice(0, 300)}`);
    return (text ? JSON.parse(text) : null) as T;
  }
  async login(email: string): Promise<void> {
    await this.req("POST", "/api/host/login", { email });
    const mails = await this.req<{ emails?: { to: string; text: string }[] } | { to: string; text: string }[]>("GET", "/api/dev/mailbox");
    const list = Array.isArray(mails) ? mails : (mails.emails ?? []);
    const text = list.find((m) => m.to === email && /auth\/callback\?token=/.test(m.text))?.text ?? "";
    const url = /(https?:\/\/[^\s]+\/auth\/callback\?token=[A-Za-z0-9_\-.%]+)/.exec(text)?.[1];
    if (!url) throw new Error("magic link not found");
    const res = await fetch(BASE + new URL(url).pathname + new URL(url).search, { redirect: "manual" });
    const set = res.headers.getSetCookie().find((c) => c.startsWith("vowd_session="));
    if (!set) throw new Error("no session cookie");
    this.cookie = set.split(";")[0]!;
    this.csrf = (await this.req<{ csrfToken: string }>("GET", "/api/host/me")).csrfToken;
  }
}

const subtle = webcrypto.subtle;
const b64u = (b: ArrayBuffer) => Buffer.from(b).toString("base64url");

async function call<T>(p: string, init: { body?: unknown; secret?: string } = {}): Promise<T> {
  const res = await fetch(BASE + p, {
    method: init.body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", origin: BASE, ...(init.secret ? { "x-vowd-rsvp-secret": init.secret } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${p} -> ${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text) as T;
}

/** A guest RSVPs (and, unless `lock` is false, locks a bond through the simulator's wallet). */
async function guest(slug: string, name: string, email: string, o: { lock?: boolean; release?: boolean } = {}): Promise<void> {
  const keys = (await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as webcrypto.CryptoKeyPair;
  const spki = b64u(await subtle.exportKey("spki", keys.publicKey));
  const r = await call<{ rsvpId: string; ticketId: string; rsvpSecret: string; state: string }>(`/api/events/${slug}/rsvps`, {
    body: { name, email, commitment: true, ticketPubkey: spki, deviceId: `luma-ui-${randomBytes(4).toString("hex")}` },
  });
  if (o.lock === false) return;
  const lock = await call<{ status: string; plan?: { invoice: string; tlcExpiryLimitMs: number; paymentHash: string } }>(`/api/rsvps/${r.rsvpId}/lock`, { body: {}, secret: r.rsvpSecret });
  if (!lock.plan) throw new Error(`lock not ready for ${name}: ${lock.status}`);
  const payer = await call<{ pubkey: string }>("/api/dev/sim/payer", { body: {} });
  const paid = await call<{ paymentHash?: string }>("/api/dev/sim/pay", { body: { payer: payer.pubkey, invoice: lock.plan.invoice, tlcExpiryLimitMs: lock.plan.tlcExpiryLimitMs } });
  const paymentHash = paid.paymentHash ?? lock.plan.paymentHash;
  const t = await call<{ eventId: string }>(`/api/rsvps/${r.rsvpId}`, { secret: r.rsvpSecret });
  const sig = b64u(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, new TextEncoder().encode(ticketTokenMessage({ eventId: t.eventId, ticketId: r.ticketId, paymentHash }))));
  await call(`/api/rsvps/${r.rsvpId}/lock-sent`, { body: { paymentHash, ticketSignature: sig }, secret: r.rsvpSecret });
  if (o.release) await call(`/api/rsvps/${r.rsvpId}/release`, { body: {}, secret: r.rsvpSecret });
}

// ---------- screenshots ----------

const card = (page: Page) => page.locator("section", { has: page.getByRole("heading", { name: "Luma guests", exact: true }) });

async function shoot(page: Page, name: string): Promise<void> {
  for (const width of [1280, 375]) {
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
    await page.waitForTimeout(250);
    await card(page).scrollIntoViewIfNeeded();
    await card(page).screenshot({ path: `${OUT}/${name}-${width}.png` });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(overflow <= 0, `${name} at ${width}px has no horizontal overflow (${overflow}px)`);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}

// ---------- main ----------

async function main(): Promise<void> {
  mkdirSync(SCRATCH, { recursive: true });
  mkdirSync(OUT, { recursive: true });
  for (const f of ["tsconfig.json", "next-env.d.ts"]) if (existsSync(f)) copyFileSync(f, path.join(SCRATCH, f));
  for (const f of [DB, `${DB}-wal`, `${DB}-shm`, LOCK]) rmSync(f, { force: true });

  const now = Date.now();
  const fake = new FakeLuma();
  const cal = fake.addCalendar("Nairobi Builders");
  const key = fake.addKey(cal.id);
  const startsAt = now + 3 * 3600_000;
  const endsAt = startsAt + 2 * 3600_000;
  const night = fake.addEvent(cal.id, "CKB Builders Night", startsAt, endsAt, "Africa/Nairobi");
  fake.addEvent(cal.id, "Fiber Workshop", now + 7 * 86_400_000, now + 7 * 86_400_000 + 3 * 3600_000, "Africa/Nairobi");
  fake.addEvent(cal.id, "Year-end Demo Day", now + 14 * 86_400_000, now + 14 * 86_400_000 + 4 * 3600_000, "Africa/Nairobi");
  const lumaGuests: [string, string, "approved" | "pending_approval" | "waitlist", boolean?][] = [
    ["Amina Njeri", "amina@example.org", "approved"],
    ["Kofi Mensah", "kofi@example.org", "approved"],
    ["Wanjiru Kamau", "wanjiru@example.org", "approved", true],
    ["Tomas Silva", "tomas@example.org", "approved"],
    ["Ada Okafor", "ada@example.org", "waitlist"],
    ["Lina Haddad", "lina@example.org", "pending_approval"],
    ["Rahul Mehta", "rahul@example.org", "approved"],
    ["Grace Achieng", "grace@example.org", "approved"],
  ];
  for (const [name, email, status, checkedIn] of lumaGuests) fake.addGuest(night.id, { name, email, status, checkedInAt: checkedIn ? now - 60_000 : null });
  const lumaServer = await fake.listen(LUMA);
  log(`fake Luma on ${LUMA}`);

  run("sim", TSX, ["scripts/sim-fiber.ts"]);
  await waitFor(`http://127.0.0.1:${SIM}/control/health`, 30_000);
  await once("seed", TSX, ["scripts/seed.ts"]);
  run("worker", TSX, ["src/worker/main.ts"]);
  run("web", NEXT, ["dev", "--port", String(WEB)]);
  await waitFor(`${BASE}/api/health`, 180_000);
  log("stack up");

  const host = new Host();
  await host.login(`luma-host-${Date.now().toString(36)}@example.org`);
  await host.req("POST", "/api/host/demo-node", {});
  const created = await host.req<{ id: string; slug: string } | { event: { id: string; slug: string } }>("POST", "/api/host/events", {
    title: "CKB Builders Night",
    startsAt,
    endsAt,
    timezone: "Africa/Nairobi",
    kind: "in_person",
    place: "iHub, Senteu Plaza, Nairobi",
    capacity: 20,
    bondCkb: 100,
    releaseCutoffAt: startsAt - 3600_000,
    graceMinutes: 30,
    lumaUrl: `https://lu.ma/${night.slug}`,
  });
  const ev = "event" in created ? created.event : created;
  await host.req("POST", `/api/host/events/${ev.id}/publish`, {});
  await guest(ev.slug, "Amina Njeri", "amina@example.org");
  await guest(ev.slug, "Kofi Mensah", "Kofi@Example.org");
  await guest(ev.slug, "Wanjiru Kamau", "wanjiru@example.org");
  await guest(ev.slug, "Tomas Silva", "tomas@example.org", { release: true });
  await guest(ev.slug, "Zawadi Otieno", "zawadi@example.org");
  await guest(ev.slug, "Musa Kariuki", "musa@example.org", { lock: false });
  log("event and Vowd guests ready");

  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addCookies([{ name: "vowd_session", value: host.cookie.split("=").slice(1).join("="), url: BASE }]);
  const page = await context.newPage();
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(e.message));

  try {
    await page.goto(`${BASE}/host/events/${ev.id}`);
    // The Next.js dev indicator floats over the page in dev mode only; keep it out of screenshots.
    await page.addStyleTag({ content: "nextjs-portal { display: none !important; }" });
    await card(page).waitFor({ timeout: 120_000 });
    await page.getByLabel("Luma API key").waitFor();
    await shoot(page, "1-connect");

    await page.getByText("No Luma Plus? Match a guest CSV instead").click();
    await page.getByRole("button", { name: "Upload Luma CSV" }).waitFor();
    const csv = path.join(SCRATCH, "guests.csv");
    writeFileSync(csv, "api_id,name,email,approval_status\nx1,Amina Njeri,amina@example.org,approved\nx2,Rahul Mehta,rahul@example.org,approved\n");
    await page.getByLabel("Luma guest CSV").setInputFiles(csv);
    await page.getByText("Registered on Luma without a hold").waitFor();
    await shoot(page, "2-csv-fallback");
    await page.getByText("No Luma Plus? Match a guest CSV instead").click();

    await page.getByLabel("Luma API key").fill(key);
    await page.getByRole("button", { name: "Connect Luma", exact: true }).click();
    await page.getByLabel("Luma event").waitFor({ timeout: 30_000 });
    check((await page.getByLabel("Luma event").inputValue()) === night.id, "the picker suggests the Luma event from the saved link");
    check(await page.getByText("Picked from the Luma link saved on this event.").isVisible(), "the suggestion is explained");
    check(!(await page.content()).includes(key), "the key is not in the page after connecting");
    await shoot(page, "3-pick-event");

    await page.getByRole("button", { name: "Link event" }).click();
    await card(page).getByText("Bonded on Vowd and on Luma").waitFor({ timeout: 30_000 });
    const stat = async (label: string) => (await card(page).locator("div.stat", { has: page.getByText(label, { exact: true }) }).first().locator(".value").textContent())?.trim();
    check((await stat("On Luma")) === "8", "8 Luma registrants");
    check((await stat("Bonded")) === "3", "3 on both with a bond (Amina, Kofi with a differently cased email, Wanjiru)");
    check((await stat("Luma only")) === "5", "5 Luma only (Tomas released his seat)");
    check((await stat("Vowd only")) === "2", "2 Vowd only (Zawadi held, Musa setting up)");
    await shoot(page, "4-linked");

    fake.addGuest(night.id, { name: "Nia Wambui", email: "nia@example.org" });
    await page.getByRole("button", { name: "Sync now" }).click();
    await card(page).getByText("nia@example.org").waitFor({ timeout: 15_000 });
    check((await stat("On Luma")) === "9", "Sync now picks up a new Luma registration");

    // The worker keeps it fresh by itself: make the link due, then wait for the job and the panel.
    fake.addGuest(night.id, { name: "Baraka Odhiambo", email: "baraka@example.org" });
    const db = new Database(DB);
    db.prepare("UPDATE luma_event_links SET next_sync_at = 0").run();
    db.close();
    await card(page).getByText("baraka@example.org").waitFor({ timeout: 60_000 });
    check(true, "the worker synced and the panel updated without a click");

    fake.revokeKey(key);
    await page.getByRole("button", { name: "Sync now" }).click();
    await card(page).getByText(/Luma refused the key for Nairobi Builders/).waitFor({ timeout: 15_000 });
    await shoot(page, "5-key-refused");

    await page.getByRole("button", { name: "Disconnect Luma" }).click();
    await page.getByRole("button", { name: "Disconnect", exact: true }).click();
    await page.getByRole("button", { name: "Connect Luma", exact: true }).waitFor({ timeout: 15_000 });
    const left = new Database(DB, { readonly: true });
    const counts = ["luma_connections", "luma_event_links", "luma_guests"].map((t) => (left.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
    left.close();
    check(counts.every((n) => n === 0), "disconnect deleted the key, links and Luma guest data");

    await page.setViewportSize({ width: 1280, height: 900 });
    await page.screenshot({ path: `${OUT}/6-dashboard-full-1280.png`, fullPage: true });
    check(errors.length === 0, `no console errors (${errors.join(" | ") || "none"})`);
    log("PASS");
  } finally {
    await browser.close();
    lumaServer.close();
  }
}

function cleanup(code: number): void {
  for (const c of children) if (c.exitCode === null) c.kill("SIGTERM");
  for (const f of ["tsconfig.json", "next-env.d.ts"]) {
    const saved = path.join(SCRATCH, f);
    if (existsSync(saved)) copyFileSync(saved, f);
  }
  setTimeout(() => process.exit(code), 1500).unref();
}

main().then(
  () => cleanup(0),
  (err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    cleanup(1);
  },
);
