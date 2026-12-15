// Drives the four features end to end in real Chrome against a FIBER_MODE=sim stack and saves
// full-page screenshots at 1280 and 375 px into test-results/features/. Console errors and page
// errors fail the run. Not a vitest file: run it with tsx.
//   VOWD_BASE=http://localhost:41061 VOWD_DB_PATH=./data/feat.db npx tsx tests/features/e2e-features.ts
// The stack's worker must be running (the quorum and settle jobs act during the run, ~6 minutes).
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import type { DashboardDto, HostEventDto } from "@/lib/shared/api";
import { seedGuest } from "../ui-host/seed-guests";

const BASE = process.env.VOWD_BASE ?? "http://localhost:41061";
const OUT = path.resolve("test-results/features");
const RUN = Date.now().toString(36);
const MIN = 60_000;
const HOUR = 60 * MIN;
const problems: string[] = [];
const httpErrors: string[] = [];
const steps: string[] = [];

function step(msg: string): void {
  steps.push(msg);
  console.log(`- ${msg}`);
}

function check(ok: boolean, msg: string): void {
  if (!ok) throw new Error(`check failed: ${msg}`);
  step(msg);
}

function watch(page: Page, label: string): void {
  page.on("console", (m) => {
    // Chrome logs every non-2xx fetch as "Failed to load resource"; those are tracked per URL below.
    if ((m.type() === "error" || m.type() === "warning") && !m.text().startsWith("Failed to load resource")) problems.push(`[${label}] console.${m.type()}: ${m.text().slice(0, 300)}`);
  });
  page.on("pageerror", (e) => problems.push(`[${label}] pageerror: ${e.message.slice(0, 300)}`));
  page.on("response", (r) => {
    if (r.status() >= 400) httpErrors.push(`[${label}] ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname.replace(/\/door\/[^/]+/, "/door/<link>")}`);
  });
}

async function shoot(page: Page, name: string, widths: number[] = [1280, 375]): Promise<void> {
  const original = page.viewportSize();
  for (const w of widths) {
    await page.setViewportSize({ width: w, height: w < 640 ? 812 : 900 });
    await page.waitForTimeout(400);
    // Nothing may be wider than the viewport.
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    if (overflow > 0) problems.push(`[${name}-${w}] page is ${overflow}px wider than the viewport`);
    await page.screenshot({ path: path.join(OUT, `${name}-${w}.png`), fullPage: true });
  }
  if (original) await page.setViewportSize(original);
}

async function waitText(page: Page, text: string | RegExp, timeout = 30_000): Promise<void> {
  await page
    .getByText(text)
    .first()
    .waitFor({ timeout })
    .catch(async (err: unknown) => {
      await page.screenshot({ path: path.join(OUT, `failure-${Date.now()}.png`), fullPage: true });
      throw err;
    });
}

async function hostFetch<T>(page: Page, url: string, method: string, body?: unknown): Promise<T> {
  return page.evaluate(
    async ({ url, method, body }) => {
      const me = (await (await fetch("/api/host/me")).json()) as { csrfToken: string };
      const res = await fetch(url, {
        method,
        headers: { "content-type": "application/json", "x-csrf-token": me.csrfToken },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`${method} ${url} ${res.status} ${text}`);
      return JSON.parse(text) as unknown;
    },
    { url, method, body },
  ) as Promise<T>;
}

async function getJson<T>(p: string): Promise<T> {
  const res = await fetch(`${BASE}${p}`);
  if (!res.ok) throw new Error(`GET ${p} ${res.status}`);
  return (await res.json()) as T;
}

/** Waits until the server clock passes `at`. */
async function until(at: number, label: string): Promise<void> {
  const wait = at - Date.now();
  if (wait > 0) {
    step(`waiting ${Math.ceil(wait / 1000)} s for ${label}`);
    await new Promise((r) => setTimeout(r, wait));
  }
}

function base(over: Record<string, unknown>): Record<string, unknown> {
  return {
    description: "A short evening for people building on Fiber.",
    timezone: "Europe/Berlin",
    kind: "in_person",
    place: "iHub, Hauptstrasse 5",
    capacity: 10,
    bondCkb: 50,
    costBasis: "Pizza and drinks per head",
    graceMinutes: 0,
    ...over,
  };
}

async function createEvent(page: Page, input: Record<string, unknown>, publish = true): Promise<HostEventDto> {
  const ev = await hostFetch<HostEventDto>(page, "/api/host/events", "POST", input);
  if (publish) await hostFetch(page, `/api/host/events/${ev.id}/publish`, "POST", {});
  return ev;
}

async function reserve(page: Page, slug: string, name: string, opts: { showName?: boolean; shotFirst?: string } = {}): Promise<string> {
  await page.goto(`${BASE}/e/${slug}`);
  await page.getByRole("heading", { level: 1 }).waitFor();
  await page.getByRole("button", { name: "Yes, I will" }).click();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("Email").fill(`${name.toLowerCase().replace(/[^a-z]+/g, ".")}.${RUN}@example.org`);
  if (opts.showName) await page.getByLabel("Show my first name to other guests").check();
  if (opts.shotFirst) await shoot(page, opts.shotFirst);
  await page.locator("form button[type=submit]").click();
  await page.waitForURL(/\/(hold|t)\//);
  const id = /\/(?:hold|t)\/([^/?#]+)/.exec(page.url())![1]!;
  await page.waitForURL(/\/t\//, { timeout: 45_000 });
  await waitText(page, "Your seat is held", 45_000);
  return id;
}

/** Doors, quorum and first names: these wait for real time to pass (about 8 minutes). */
async function timedScenarios(host: Page, guest: Page, hostCtx: BrowserContext, now: number): Promise<void> {
  const minute = (t: number) => Math.ceil(t / MIN) * MIN;

  // Doors: starts in 4 minutes, doors close a minute later, ends 2 minutes after that, no grace.
  const dStart = minute(now + 4 * MIN);
  const doorsEv = await createEvent(host, base({ title: "Late doors demo", startsAt: dStart, endsAt: dStart + 3 * MIN, releaseCutoffAt: dStart, doorsCloseAt: dStart + MIN }));
  // Quorum that fails: decided in 6 minutes.
  const qfStart = minute(now + 2 * HOUR);
  const qFail = await createEvent(host, base({ title: "Rooftop session", capacity: 6, startsAt: qfStart, endsAt: qfStart + HOUR, releaseCutoffAt: qfStart - HOUR, quorumMin: 3, quorumDecideAt: minute(now + 6 * MIN) }));
  // Quorum pending, with doors and first names.
  const qpStart = minute(now + 30 * HOUR);
  const qPending = await createEvent(
    host,
    base({ title: "Fiber builders night", startsAt: qpStart, endsAt: qpStart + 2 * HOUR, releaseCutoffAt: qpStart - 24 * HOUR, quorumMin: 6, quorumDecideAt: qpStart - 6 * HOUR, doorsCloseAt: qpStart + 30 * MIN }),
  );
  // Quorum met.
  const qMet = await createEvent(host, base({ title: "Channel funding workshop", capacity: 8, startsAt: qpStart + HOUR, endsAt: qpStart + 3 * HOUR, releaseCutoffAt: qpStart - 24 * HOUR, quorumMin: 2 }));
  step("events created over the host API");

  // ---------- doors: two guests hold, one in this browser; Katherine checks in on time ----------
  const doorLink = await hostFetch<{ url: string }>(host, `/api/host/events/${doorsEv.id}/door-links`, "POST", { label: "Front door" });
  await seedGuest(BASE, doorsEv.slug, "Katherine Johnson");
  const alanId = await reserve(guest, doorsEv.slug, "Alan Turing");
  await waitText(guest, "Late arrivals:");
  await shoot(guest, "doors-1-ticket-before");
  step("doors event: Katherine held over the API, Alan held through the guest UI");
  const door = await hostCtx.newPage();
  watch(door, "door");
  await door.goto(doorLink.url.replace(/^https?:\/\/[^/]+/, BASE));
  await waitText(door, /Doors close at/);
  await door.getByLabel("Guest name or ticket").fill("Katherine");
  await door.getByRole("button", { name: "Check in", exact: true }).click();
  await waitText(door, /Checked in, released|Checked in, release sent/);
  await shoot(door, "doors-2-door-on-time");

  // ---------- quorum that fails: Marie holds in the browser, one more over the API ----------
  const marieId = await reserve(guest, qFail.slug, "Marie Curie");
  await seedGuest(BASE, qFail.slug, "Rosalind Franklin");
  await seedGuest(BASE, qFail.slug, "Lise Meitner", { lock: false });
  const qfDash = await hostFetch<DashboardDto>(host, `/api/host/events/${qFail.id}/dashboard`, "GET");
  check(qfDash.event.quorum?.held === 2 && qfDash.event.quorum.metAt === null, "rooftop session: 2 of 3 held before the decision");
  await host.goto(`${BASE}/host/events/${qFail.id}`);
  await waitText(host, "Minimum seats: 2 of 3 seats held");
  await shoot(host, "quorum-1-dashboard-pending");

  // ---------- quorum pending with first names ----------
  for (const [name, show] of [
    ["Ada Lovelace", true],
    ["Grace Hopper", true],
    ["Linus Pauling", false],
  ] as const) {
    await seedGuest(BASE, qPending.slug, name, { showFirstName: show });
  }
  const timId = await reserve(guest, qPending.slug, "Tim Berners-Lee", { showName: true, shotFirst: "names-1-rsvp-form-opt-in" });
  await guest.goto(`${BASE}/e/${qPending.slug}`);
  await waitText(guest, "Ada, Grace, Tim and 1 other hold a seat");
  await waitText(guest, /4 of 6 seats needed by/);
  await waitText(guest, /Doors close at/);
  await shoot(guest, "quorum-2-event-pending-with-names");
  const logJson = JSON.stringify(await getJson(`/api/log/${qPending.slug}`));
  check(!/Ada|Grace|Tim|Lovelace/.test(logJson), "public attendance log carries no names");
  await guest.goto(`${BASE}/t/${timId}`);
  await waitText(guest, /4 of 6 seats needed by/);
  await waitText(guest, "Late arrivals:");
  await shoot(guest, "quorum-3-ticket-pending");

  // ---------- quorum met ----------
  await seedGuest(BASE, qMet.slug, "Hedy Lamarr", { showFirstName: true });
  await seedGuest(BASE, qMet.slug, "Barbara Liskov");
  await guest.goto(`${BASE}/e/${qMet.slug}`);
  await waitText(guest, "Minimum of 2 seats reached");
  await shoot(guest, "quorum-4-event-confirmed");
  await host.goto(`${BASE}/host/events/${qMet.id}`);
  await waitText(host, "Confirmed: 2 seats reached");
  await shoot(host, "quorum-5-dashboard-confirmed");

  // ---------- doors close: a late arrival ----------
  await until(dStart + MIN + 2_000, "the doors to close");
  await door.reload();
  await door.getByLabel("Guest name or ticket").fill("Alan");
  await door.getByRole("button", { name: "Check in", exact: true }).click();
  await waitText(door, "Admitted late: hold kept");
  // The door's counters: the "Late" cell reads 1.
  await door
    .locator("dl > div")
    .filter({ has: door.locator("dt", { hasText: /^Late$/ }) })
    .locator("dd", { hasText: /^1$/ })
    .waitFor({ timeout: 30_000 });
  await shoot(door, "doors-3-door-admitted-late");
  await guest.goto(`${BASE}/t/${alanId}`);
  await waitText(guest, "Admitted late. Your hold is kept");
  await shoot(guest, "doors-4-ticket-admitted-late");
  await host.goto(`${BASE}/host/events/${doorsEv.id}`);
  await waitText(host, "+ 1 admitted late");
  await shoot(host, "doors-5-dashboard-late");

  // ---------- quorum decision: fails, every hold released ----------
  await until(qFail.quorum!.decideAt + 20_000, "the quorum decision");
  const failed = await getJson<{ status: string; quorum: { failedAt: number | null } }>(`/api/events/${qFail.slug}`);
  check(failed.status === "cancelled" && failed.quorum.failedAt !== null, "rooftop session cancelled by the worker for too few seats");
  await guest.goto(`${BASE}/t/${marieId}`);
  await waitText(guest, "This event did not reach 3 seats");
  await waitText(guest, "Your hold was released. Nothing moved.");
  await shoot(guest, "quorum-6-ticket-failed");
  await guest.goto(`${BASE}/e/${qFail.slug}`);
  await waitText(guest, "This event did not reach 3 seats");
  await shoot(guest, "quorum-7-event-failed");
  await host.goto(`${BASE}/host/events/${qFail.id}`);
  await waitText(host, /Cancelled: fewer than 3 seats were held in time/);
  await shoot(host, "quorum-8-dashboard-failed");
  await guest.goto(`${BASE}/log/${qFail.slug}`);
  await waitText(guest, "Minimum seats not reached");
  await shoot(guest, "quorum-9-log");

  // ---------- doors: the late hold is kept after the end ----------
  await until(dStart + 3 * MIN + 40_000, "the end of the doors event and the settle job");
  await guest.goto(`${BASE}/t/${alanId}`);
  await waitText(guest, "Admitted late. Your hold was kept", 60_000);
  await shoot(guest, "doors-6-ticket-kept");
  await guest.goto(`${BASE}/log/${doorsEv.slug}`);
  await waitText(guest, "Arrived after doors closed");
  await shoot(guest, "doors-7-log");
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ channel: "chrome", args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] });
  const hostCtx: BrowserContext = await browser.newContext({ viewport: { width: 1280, height: 900 }, baseURL: BASE });
  const guestCtx: BrowserContext = await browser.newContext({ viewport: { width: 1280, height: 900 }, baseURL: BASE });
  const host = await hostCtx.newPage();
  watch(host, "host");
  const guest = await guestCtx.newPage();
  watch(guest, "guest");

  // ---------- host sign-in (operator link) and the demo receiving node ----------
  const email = `feat-host-${RUN}@example.org`;
  const link = execFileSync("npx", ["tsx", "scripts/host-login-link.ts", email], { encoding: "utf8", env: process.env }).split("\n")[0]!.trim();
  await host.goto(link);
  await host.waitForURL(/\/host/);
  await hostFetch(host, "/api/host/demo-node", "POST", {});
  step("host signed in with the demo receiving node");

  // Warm up the dev server's page compiles so the timed parts below are not eaten by them.
  for (const p of ["/e/warm-up", "/t/warm-up", "/door/warm-up", "/log/warm-up", "/host/events/new"]) await host.goto(`${BASE}${p}`).catch(() => undefined);

  const now = Date.now();
  const minute = (t: number) => Math.ceil(t / MIN) * MIN;
  // E2E_PART=series runs only the untimed part (series and the host form).
  if (process.env.E2E_PART !== "series") await timedScenarios(host, guest, hostCtx, now);

  // ---------- series: repeat from the dashboard ----------
  const sStart = minute(now + 26 * HOUR);
  const src = await createEvent(host, base({ title: "Weekly Fiber office hours", startsAt: sStart, endsAt: sStart + HOUR, releaseCutoffAt: sStart - 2 * HOUR, quorumMin: 3 }));
  await host.goto(`${BASE}/host/events/${src.id}`);
  await host.getByRole("button", { name: "Repeat", exact: true }).click();
  await host.getByLabel("Copies", { exact: true }).fill("3");
  await waitText(host, "Create 3 copies");
  await shoot(host, "series-1-repeat-dialog");
  await host.getByRole("button", { name: "Create 3 copies" }).click();
  await waitText(host, "Created 3 copies as drafts.");
  await waitText(host, "4 events in this series.");
  await shoot(host, "series-2-dashboard-series");
  await host.goto(`${BASE}/host/events`);
  await waitText(host, "4 events, next on");
  await shoot(host, "series-3-events-grouped");
  await host.goto(`${BASE}/host/events/${src.id}`);
  await host.getByRole("button", { name: "Publish 3 drafts" }).click();
  await waitText(host, "Published 3 events.");
  const dash = await hostFetch<DashboardDto>(host, `/api/host/events/${src.id}/dashboard`, "GET");
  check(dash.series?.length === 4 && dash.series.every((s) => s.status === "published"), "series: 4 events, all published");

  // ---------- host form: the optional rules ----------
  await host.goto(`${BASE}/host/events/new`);
  await host.getByLabel("Title", { exact: true }).fill("Form check");
  await host.getByLabel("Place", { exact: true }).fill("iHub");
  await host.getByLabel("Require a minimum number of seats").check();
  await host.getByLabel("Minimum seats", { exact: true }).fill("40");
  await host.getByLabel("Close the doors at a set time").check();
  await host.getByRole("button", { name: "Save as draft" }).click();
  await waitText(host, "The minimum cannot be more than the seats.");
  await shoot(host, "form-1-optional-rules-error");
  await host.getByLabel("Minimum seats", { exact: true }).fill("12");
  await host.getByRole("button", { name: "Save as draft" }).click();
  await host.waitForURL(/\/host\/events\/[^/]+$/);
  await waitText(host, "Minimum seats: 0 of 12 seats held");
  await waitText(host, /doors close/);
  await shoot(host, "form-2-draft-dashboard");

  await browser.close();
  console.log(`\n${steps.length} steps passed. Screenshots in ${OUT}`);
  if (httpErrors.length) console.log(`HTTP errors seen (expected ones are fine):\n${httpErrors.join("\n")}`);
  if (problems.length) {
    console.error(`\nProblems:\n${problems.join("\n")}`);
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack : err);
  if (problems.length) console.error(`\nProblems:\n${problems.join("\n")}`);
  process.exit(1);
});
