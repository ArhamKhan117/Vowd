// Drives every guest screen in real headless Chrome against a sim-mode dev server and saves a
// screenshot of each into test-results/guest-ui/. Not a vitest file: run it with tsx.
//   npx tsx tests/client/guest-ui.browser.ts <fixtures.json> [baseUrl]
// fixtures.json comes from `tests/client/guest-ui-fixtures.ts seed`.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import type { TicketDto } from "@/lib/shared/api";

interface Fx {
  meetup: { id: string; slug: string; doorToken: string };
  second: { id: string; slug: string; doorToken: string };
  full: { id: string; slug: string };
  online: { id: string; slug: string };
}

const fx = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")) as Fx;
const BASE = process.argv[3] ?? "http://localhost:41045";
const OUT = "test-results/guest-ui";
mkdirSync(OUT, { recursive: true });

const RUN = Date.now().toString(36);
const GRACE = `grace-${RUN}@example.test`;
const problems: string[] = [];
const results: Record<string, string> = {};

function watch(page: Page, tag: string): void {
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") problems.push(`[${tag}] console.${m.type()}: ${m.text().slice(0, 300)}`);
  });
  page.on("pageerror", (e) => problems.push(`[${tag}] pageerror: ${e.message.slice(0, 300)}`));
}

async function shot(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });
}

async function secretFor(page: Page, rsvpId: string): Promise<string> {
  return page.evaluate(
    (id) =>
      new Promise<string>((resolve, reject) => {
        const req = indexedDB.open("vowd");
        req.onsuccess = () => {
          const get = req.result.transaction("tickets").objectStore("tickets").get(id);
          get.onsuccess = () => resolve((get.result as { rsvpSecret: string }).rsvpSecret);
          get.onerror = () => reject(get.error);
        };
        req.onerror = () => reject(req.error);
      }),
    rsvpId,
  );
}

async function ticket(page: Page, rsvpId: string): Promise<TicketDto> {
  const secret = await secretFor(page, rsvpId);
  const res = await fetch(`${BASE}/api/rsvps/${rsvpId}`, { headers: { "x-vowd-rsvp-secret": secret } });
  return (await res.json()) as TicketDto;
}

async function scan(doorToken: string, qr: string): Promise<unknown> {
  const res = await fetch(`${BASE}/api/door/${doorToken}/scan`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ qr }) });
  return res.json();
}

function fixture(cmd: string, arg: string): string {
  return execFileSync("npx", ["tsx", "tests/client/guest-ui-fixtures.ts", cmd, arg], { encoding: "utf8" }).trim();
}

async function reserve(page: Page, slug: string, name: string, email: string): Promise<string> {
  await page.goto(`${BASE}/e/${slug}`);
  await page.getByRole("heading", { level: 1 }).waitFor();
  await page
    .getByRole("button", { name: "Yes, I will" })
    .click({ timeout: 15_000 })
    .catch(async (err: unknown) => {
      await page.screenshot({ path: `${OUT}/failure-${slug}.png`, fullPage: true });
      throw err;
    });
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("Email").fill(email);
  await page.locator("form button[type=submit]").click();
  await page.waitForURL(/\/(hold|t)\//);
  return /\/(?:hold|t)\/([^/?#]+)/.exec(page.url())![1]!;
}

async function waitText(page: Page, text: string | RegExp, timeout = 20_000): Promise<void> {
  await page
    .getByText(text)
    .first()
    .waitFor({ timeout })
    .catch(async (err: unknown) => {
      await page.screenshot({ path: `${OUT}/failure-wait-${Date.now()}.png`, fullPage: true });
      throw err;
    });
}

async function main(): Promise<void> {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const context: BrowserContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  watch(page, "main");

  // ---- G1 event page
  await page.goto(`${BASE}/e/${fx.meetup.slug}`);
  await page.getByRole("heading", { level: 1 }).waitFor();
  results.crossOriginIsolated = String(await page.evaluate(() => window.crossOriginIsolated));
  await shot(page, "01-event-desktop");
  // Validation state
  await page.locator("form button[type=submit]").click();
  await shot(page, "01b-event-validation");

  // ---- G2/G3 first RSVP, then G4
  const t0 = Date.now();
  const r1 = await reserve(page, fx.meetup.slug, "Grace Hopper", GRACE);
  await waitText(page, /Holding 100 CKB for your seat|Your seat is held/);
  await shot(page, "02-setup-and-lock");
  await page.waitForURL(/\/t\//, { timeout: 30_000 });
  results.firstHoldMs = String(Date.now() - t0);
  await waitText(page, "Your seat is held");
  await shot(page, "03-ticket-held");
  await page.getByRole("button", { name: /Your wallet/ }).click();
  await waitText(page, /more 100 CKB holds? fits?/);
  await shot(page, "04-wallet-panel");

  // ---- G5 released live (door scan while the ticket is open)
  const tk1 = await ticket(page, r1);
  results.scan1 = JSON.stringify(await scan(fx.meetup.doorToken, tk1.ticketQr ?? ""));
  await waitText(page, /Released in [\d,]+ ms/, 30_000);
  await page.waitForTimeout(800);
  await shot(page, "05-released-live");
  results.released1 = (await page.getByText(/Released in [\d,]+ ms/).first().textContent()) ?? "";

  // ---- second RSVP in the same browser: one tap, same wallet
  const r2 = await reserve(page, fx.second.slug, "Grace Hopper", GRACE);
  await waitText(page, /Your wallet in this browser|Your seat is held/);
  await shot(page, "06-second-rsvp-hold");
  await page.waitForURL(/\/t\//, { timeout: 30_000 });
  await waitText(page, "Your seat is held");
  await shot(page, "07-second-ticket");

  // ---- M12a: offline at the door, then reopen
  const tk2 = await ticket(page, r2);
  await page.goto("about:blank"); // pagehide: the simulated node goes offline
  await new Promise((r) => setTimeout(r, 500));
  results.scan2 = JSON.stringify(await scan(fx.second.doorToken, tk2.ticketQr ?? ""));
  await page.goto(`${BASE}/t/${r2}`);
  await waitText(page, /never moved in between/, 30_000);
  await page.waitForTimeout(1500);
  await shot(page, "08-released-after-offline");

  // ---- G6 waitlist and offer
  await page.goto(`${BASE}/e/${fx.full.slug}`);
  await page.getByRole("heading", { level: 1 }).waitFor();
  await shot(page, "09-event-full");
  const r3 = await reserve(page, fx.full.slug, "Grace Hopper", GRACE);
  await waitText(page, /number 1 on the waitlist/);
  await shot(page, "10-waitlisted");
  results.freeSeat = fixture("free-seat", fx.full.id);
  await page.goto(`${BASE}/offers/${r3}`);
  await waitText(page, "Claim my seat");
  await shot(page, "11-offer");
  await page.getByRole("button", { name: "Claim my seat" }).click();
  await page.waitForURL(/\/t\//, { timeout: 30_000 });
  await waitText(page, "Your seat is held");

  // ---- release before the cutoff
  await page.getByRole("button", { name: "Release my seat" }).click();
  await shot(page, "12-release-confirm");
  await page.getByRole("button", { name: "Yes, release my seat" }).click();
  await waitText(page, "You released your seat");
  await shot(page, "13-released-free");

  // ---- online event: check in with the on-screen code
  const r4 = await reserve(page, fx.online.slug, "Grace Hopper", GRACE);
  await page.waitForURL(/\/t\//, { timeout: 30_000 });
  await waitText(page, "Your seat is held");
  await shot(page, "14-online-held");
  const { code } = JSON.parse(fixture("code", fx.online.id)) as { code: string };
  await page.getByLabel(/Check in with the code/).fill(code);
  await page.getByRole("button", { name: "Check in" }).click();
  await waitText(page, /Released in [\d,]+ ms/, 30_000);
  await page.waitForTimeout(800);
  await shot(page, "15-online-released");
  results.r4 = r4;

  // ---- fixture-driven statuses (states the simulator cannot reach quickly)
  const base = await ticket(page, r1);
  // Each variant waits for its own headline: every ticket panel title is an h2, so a bare heading
  // wait would pass on any ticket page.
  const variants: [string, Partial<TicketDto>, string][] = [
    ["16-kept", { status: "kept", state: "kept", checkin: null, hold: { ...base.hold!, state: "settled", invoiceStatus: "Paid" } }, "Kept by host: no check-in"],
    ["17-returned", { status: "returned", state: "returned", checkin: null, hold: { ...base.hold!, state: "cancelled", invoiceStatus: "Cancelled", cancelReason: "guard" } }, "Returned automatically"],
    ["18-event-cancelled", { status: "event_cancelled", state: "cancelled", checkin: null, hold: { ...base.hold!, state: "cancelled", invoiceStatus: "Cancelled", cancelReason: "event_cancelled" } }, "Event cancelled"],
    ["19-released-late", { status: "released_late", state: "released", lateRelease: true, checkin: null, hold: { ...base.hold!, state: "held", invoiceStatus: "Received" } }, "Released late: your hold will be kept unless the host waives it"],
    ["19b-notice", { status: "held", state: "held", checkin: null, notices: ["Payments paused, your hold is safe"], hold: { ...base.hold!, state: "held", invoiceStatus: "Received" } }, "Payments paused, your hold is safe"],
  ];
  for (const [name, patch, expect] of variants) {
    const body = JSON.stringify({ ...base, ...patch, version: base.version + 1000 });
    await page.route(`**/api/rsvps/${r1}`, (route) => route.fulfill({ status: 200, contentType: "application/json", body }));
    await page.route(`**/api/rsvps/${r1}/stream**`, (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: `event: ticket\ndata: ${body}\n\n` }));
    await page.goto(`${BASE}/t/${r1}`);
    await waitText(page, expect);
    await page.waitForTimeout(600);
    await shot(page, name);
    await page.unrouteAll({ behavior: "ignoreErrors" });
  }

  // ---- G8 error states
  await page.goto(`${BASE}/t/does-not-exist-123`);
  await waitText(page, "This browser has no ticket for this link");
  await shot(page, "20-no-ticket-here");

  // Setup busy (503 from the wallet registration), in a fresh profile with no ticket yet.
  const busyContext = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const fresh = await busyContext.newPage();
  watch(fresh, "busy");
  await page.close();
  await fresh.route("**/api/guest-nodes", (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "setup_busy", message: "Setup is busy, try again in a few minutes." } }) }),
  );
  await reserve(fresh, fx.meetup.slug, "Alan Turing", `alan-${RUN}@example.test`);
  await waitText(fresh, "Setup is busy, try again in a few minutes");
  await shot(fresh, "21-setup-busy");
  await busyContext.close();

  // Another tab holds the wallet: a second tab cannot start it.
  const tabA = await context.newPage();
  watch(tabA, "tabA");
  await tabA.goto(`${BASE}/t/${r4}`);
  await waitText(tabA, /Released/);
  const tabB = await context.newPage();
  watch(tabB, "tabB");
  await tabB.goto(`${BASE}/t/${r2}`);
  await tabB.getByRole("button", { name: /Your wallet/ }).click();
  await waitText(tabB, "Vowd is open in another tab");
  await shot(tabB, "22-other-tab");
  await tabA.close();
  await tabB.close();

  // ---- mobile 375 px
  const m = await context.newPage();
  watch(m, "mobile");
  await m.setViewportSize({ width: 375, height: 812 });
  await m.goto(`${BASE}/e/${fx.meetup.slug}`);
  await m.getByRole("heading", { level: 1 }).waitFor();
  await shot(m, "30-mobile-event");
  await m.goto(`${BASE}/t/${r1}`);
  await waitText(m, /Released/);
  await shot(m, "31-mobile-released");
  await m.goto(`${BASE}/t/${r3}`);
  await waitText(m, "You released your seat");
  await shot(m, "32-mobile-released-free");
  await m.goto(`${BASE}/t/${r4}`);
  await waitText(m, /Released/);
  await shot(m, "33-mobile-online");
  const base4 = await ticket(m, r1);
  const heldBody = JSON.stringify({ ...base4, status: "held", state: "held", checkin: null, version: base4.version + 2000, hold: { ...base4.hold!, state: "held", invoiceStatus: "Received" } });
  await m.route(`**/api/rsvps/${r1}`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: heldBody }));
  await m.route(`**/api/rsvps/${r1}/stream**`, (route) => route.fulfill({ status: 200, contentType: "text/event-stream", body: `event: ticket\ndata: ${heldBody}\n\n` }));
  await m.goto(`${BASE}/t/${r1}`);
  await waitText(m, "Your seat is held");
  await shot(m, "34-mobile-held");
  await m.unrouteAll({ behavior: "ignoreErrors" });
  // A fresh phone-sized profile: reserve, hold and see the ticket at 375 px.
  const mctx = await browser.newContext({ viewport: { width: 375, height: 812 } });
  const m2 = await mctx.newPage();
  watch(m2, "mobile2");
  const mr = await reserve(m2, fx.second.slug, "Ada Lovelace", `ada-${RUN}@example.test`);
  await waitText(m2, /Holding 100 CKB for your seat|Your seat is held/);
  await shot(m2, "35-mobile-hold");
  await m2.waitForURL(/\/t\//, { timeout: 30_000 });
  await waitText(m2, "Your seat is held");
  await shot(m2, "36-mobile-ticket-held");
  await m2.getByRole("button", { name: /Your wallet/ }).click();
  await waitText(m2, /more 100 CKB holds? fits?/);
  await shot(m2, "37-mobile-wallet");
  results.mobileReserve = mr;
  // The "release your seat" email link opens the confirmation straight away.
  await m2.goto(`${BASE}/t/${mr}?release=1`);
  await waitText(m2, "Yes, release my seat");
  results.releaseLinkUrlAfter = m2.url();
  await shot(m2, "38-mobile-release-link");
  await mctx.close();

  await browser.close();
  console.log(JSON.stringify({ results, problems }, null, 2));
}

main().catch((err: unknown) => {
  console.error(err);
  console.log(JSON.stringify({ results, problems }, null, 2));
  process.exit(1);
});
