// End-to-end drive of the host screens in real Chrome against a FIBER_MODE=sim server.
// Screenshots go to test-results/host-ui/<name>-<width>.png. Console errors fail the run.
//   VOWD_BASE=http://localhost:41047 VOWD_ADMIN_SECRET_FILE=... npx tsx tests/ui-host/e2e-host.ts
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { writeQrY4m } from "./qr-matrix";
import { releaseGuest, seedGuest, type SeededGuest } from "./seed-guests";

const BASE = process.env.VOWD_BASE ?? "http://localhost:41047";
const OUT = path.resolve("test-results/host-ui");
const WORK = process.env.VOWD_WORK_DIR ?? OUT;
const consoleErrors: string[] = [];
const results: string[] = [];

function step(msg: string): void {
  results.push(msg);
  console.log(`- ${msg}`);
}

const httpErrors: string[] = [];

function watch(page: Page, label: string): void {
  page.on("console", (m) => {
    // Chrome logs every non-2xx fetch as "Failed to load resource"; those are tracked per URL below.
    if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) consoleErrors.push(`[${label}] ${m.text()}`);
  });
  page.on("response", (r) => {
    if (r.status() >= 400) httpErrors.push(`[${label}] ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname.replace(/\/door\/[^/]+/, "/door/<link>")}`);
  });
  page.on("pageerror", (e) => consoleErrors.push(`[${label}] pageerror ${e.message}`));
}

/** Full-page screenshots at 1280 and 375 px. */
async function shoot(page: Page, name: string, widths: number[] = [1280, 375]): Promise<void> {
  const original = page.viewportSize();
  for (const w of widths) {
    await page.setViewportSize({ width: w, height: w < 640 ? 812 : 900 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(OUT, `${name}-${w}.png`), fullPage: true });
  }
  if (original) await page.setViewportSize(original);
}

async function newPage(ctx: BrowserContext, label: string): Promise<Page> {
  const p = await ctx.newPage();
  watch(p, label);
  return p;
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

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const browser: Browser = await chromium.launch({
    channel: "chrome",
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"],
  });
  const host = await browser.newContext({ viewport: { width: 1280, height: 900 }, baseURL: BASE });
  const page = await newPage(host, "host");

  // P2 landing and P3 mocked
  await page.goto(`${BASE}/`);
  await page.getByRole("heading", { name: "Held, not charged." }).waitFor();
  await page.getByText(/Vowd judge session|Judge event not set up yet/).first().waitFor();
  await shoot(page, "p2-landing");
  const judgeReady = await page.getByRole("link", { name: "Open the judge event" }).isVisible();
  step(`landing renders (judge event ${judgeReady ? "linked" : "not set up"})`);
  if (judgeReady) {
    await page.getByRole("link", { name: "Self check-in page" }).click();
    await page.waitForURL(/\/door\/self\/judge-demo/);
    await page.getByText(/Enter this code on your ticket page|Self check-in is not open/).first().waitFor();
    await shoot(page, "p2-self-checkin");
    await page.getByText("Enter this code on your ticket page").waitFor();
    step("self check-in page shows the judge event's venue code");
  }
  await page.goto(`${BASE}/how-it-runs`);
  await shoot(page, "p3-mocked");

  // H1 sign in through the dev mailbox
  await page.goto(`${BASE}/host/login?error=expired`);
  await page.getByText("That sign-in link has expired").waitFor();
  await shoot(page, "h1-login-expired");
  await page.goto(`${BASE}/host/login`);
  await page.getByRole("button", { name: "Email me a sign-in link" }).click();
  await page.getByText("Enter a valid email address.").waitFor();
  await shoot(page, "h1-login-invalid", [375]);
  const email = `host.${Date.now().toString(36)}@example.org`;
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Email me a sign-in link" }).click();
  await page.getByRole("heading", { name: "Check your email" }).waitFor();
  await shoot(page, "h1-login-sent");
  await page.getByRole("link", { name: "Open the dev mailbox (email is not sent on this server)" }).click();
  await page.waitForURL(/\/dev\/mailbox/);
  await page.getByText("Your Vowd sign-in link").first().waitFor();
  await shoot(page, "dev-mailbox");
  await page.locator("a[href*='/auth/callback']").first().click();
  await page.waitForURL(`${BASE}/host`);
  await page.getByRole("heading", { name: "Overview" }).waitFor();
  await page.getByText("No events yet").waitFor();
  await shoot(page, "host-overview-empty");
  step("signed in by email link via the dev mailbox");

  // H2 node
  await page.getByRole("link", { name: "Set up receiving" }).click();
  await page.waitForURL(/\/host\/settings/);
  await page.getByRole("button", { name: "Test connection" }).click();
  await page.getByText("Enter your node's RPC address").waitFor();
  await shoot(page, "h2-node-empty");
  await page.getByRole("button", { name: "Use the demo host node" }).click();
  await page.getByRole("button", { name: "In use" }).waitFor({ timeout: 20_000 });
  await shoot(page, "h2-node-demo");
  step("demo host node connected");

  // H3 create: validation, bond suggestion, publish
  await page.goto(`${BASE}/host/events/new`);
  await page.getByRole("heading", { name: "Create an event" }).waitFor();
  await shoot(page, "h3-new-empty");
  await page.getByRole("button", { name: "Publish" }).click();
  await page.getByText("Give the event a title.").waitFor();
  await shoot(page, "h3-new-errors");
  await page.getByLabel("Title").fill("Fiber builders meetup");
  await page.getByLabel("Description (optional)").fill("Two short talks and an hour of building together. Pizza from 18:30.");
  await page.getByLabel("Place").fill("Factory Berlin, Rheinsberger Str. 76/77");
  await page.getByLabel("Your cost per guest (CKB, optional)").fill("80");
  await page.getByRole("button", { name: "Use 80 CKB" }).click();
  await page.getByLabel("Cost basis shown to guests").fill("Pizza, drinks and room hire, about 80 CKB a head");
  await page.getByLabel("Seats", { exact: true }).fill("12");
  // Holds open 72 hours before the start, so the test event starts tomorrow evening.
  const tomorrow = new Date(Date.now() + 86_400_000);
  const day = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`;
  await page.getByLabel("Starts").fill(`${day}T18:00`);
  await page.getByLabel("Ends").fill(`${day}T20:00`);
  await page.getByLabel("Free release until").fill(`${day}T12:00`);
  await shoot(page, "h3-new-filled");
  await page.getByRole("button", { name: "Publish" }).click();
  await page.waitForURL(/\/host\/events\/[^/]+\?published=1/);
  await page.getByText("Guests can hold seats now").waitFor();
  const eventId = new URL(page.url()).pathname.split("/").pop() ?? "";
  step(`published event ${eventId}`);
  await shoot(page, "h5-dashboard-empty");

  // H4 door link
  await page.getByRole("button", { name: "Create door link" }).click();
  const doorInput = page.locator("input[readonly][id^='door-']").first();
  await doorInput.waitFor();
  const doorUrl = await doorInput.inputValue();
  step(`door link created (${doorUrl.replace(/\/door\/.+/, "/door/...")})`);

  // Guests through the real HTTP flow (sim wallet)
  const ev = await hostFetch<{ slug: string }>(page, `/api/host/events/${eventId}`, "GET");
  const guests: SeededGuest[] = [];
  for (const n of ["Ada Lovelace", "Grace Hopper", "Katherine Johnson", "Alan Turing"]) guests.push(await seedGuest(BASE, ev.slug, n));
  await releaseGuest(BASE, guests[3]!);
  step(`seeded ${guests.length} guests: ${guests.map((g) => g.state).join(", ")}`);
  await page.getByText("Katherine Johnson").first().waitFor({ timeout: 15_000 });
  await page.waitForTimeout(1500);
  await shoot(page, "h5-dashboard-live");
  step("dashboard updated live with seeded holds");

  // Cancel dialog (opened, then dismissed)
  await page.getByRole("button", { name: "Cancel event" }).click();
  await page.getByRole("dialog").waitFor();
  await shoot(page, "h5-cancel-dialog", [1280]);
  await page.getByRole("button", { name: "Keep as is" }).click();

  // Edit page of a published event
  await page.goto(`${BASE}/host/events/${eventId}/edit`);
  await page.getByText("This event is live.").waitFor();
  await shoot(page, "h3-edit-published");

  // H6 door: phone, name search check-in, then a camera scan of a real ticket QR
  const phone = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
  const door = await newPage(phone, "door");
  await door.goto(doorUrl);
  await door.getByText("door scanner").waitFor();
  await door.waitForTimeout(1500);
  await door.screenshot({ path: path.join(OUT, "h6-door-fake-camera-375.png"), fullPage: true });
  await door.getByLabel("Guest name or ticket").fill("Ada");
  await door.getByRole("button", { name: "Check in", exact: true }).first().click();
  await door.getByText(/Checked in, release/).waitFor();
  await door.screenshot({ path: path.join(OUT, "h6-door-name-checkin-375.png"), fullPage: true });
  await door.getByLabel("Guest name or ticket").fill("Ada");
  await door.waitForTimeout(800);
  step("door check-in by name");
  await phone.close();

  const y4m = path.join(WORK, "ticket-qr.y4m");
  const grace = guests[1]!;
  if (!grace.ticketQr) throw new Error("Grace has no ticket QR");
  writeQrY4m(y4m, grace.ticketQr);
  const camBrowser = await chromium.launch({
    channel: "chrome",
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-video-capture=${y4m}`],
  });
  const camCtx = await camBrowser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true });
  const cam = await newPage(camCtx, "door-camera");
  await cam.goto(doorUrl);
  await cam.getByText("Checked in, release").first().waitFor({ timeout: 20_000 });
  await cam.getByText("Grace Hopper").first().waitFor();
  await cam.screenshot({ path: path.join(OUT, "h6-door-camera-scan-375.png"), fullPage: true });
  step("door camera decoded a real ticket QR and checked the guest in");
  // The same ticket stays in front of the camera: after the pause it must read as a duplicate.
  await cam.getByText(/Already checked in at/).waitFor({ timeout: 15_000 });
  await cam.screenshot({ path: path.join(OUT, "h6-door-duplicate-375.png"), fullPage: true });
  step("duplicate scan shows the warning card");
  await camBrowser.close();

  // Offline queue: block the scan endpoint, scan, then restore
  const offBrowser = await chromium.launch({
    channel: "chrome",
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-video-capture=${writeY4mFor(guests[2]!, WORK)}`],
  });
  const offCtx = await offBrowser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true });
  const off = await newPage(offCtx, "door-offline");
  await off.route("**/scan", (r) => r.abort("internetdisconnected"));
  await off.goto(doorUrl);
  await off.getByText("1 scan waiting for connection").waitFor({ timeout: 20_000 });
  await off.screenshot({ path: path.join(OUT, "h6-door-offline-queue-375.png"), fullPage: true });
  await off.unroute("**/scan");
  await off.getByRole("button", { name: "Retry now" }).click();
  await off.getByText("Katherine Johnson").first().waitFor({ timeout: 15_000 });
  await off.getByText("1 scan waiting for connection").waitFor({ state: "detached" });
  step("offline scan queued, then sent on retry");
  await offBrowser.close();

  // Denied camera
  const denyBrowser = await chromium.launch({ channel: "chrome", args: ["--use-fake-device-for-media-stream", "--deny-permission-prompts"] });
  const denyCtx = await denyBrowser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true });
  await denyCtx.clearPermissions();
  const deny = await newPage(denyCtx, "door-denied");
  await deny.goto(doorUrl);
  await deny.getByText("Camera access is blocked").waitFor({ timeout: 15_000 });
  await deny.screenshot({ path: path.join(OUT, "h6-door-denied-375.png"), fullPage: true });
  step("camera denied state shows instructions");
  await denyBrowser.close();

  // Dashboard after check-ins
  await page.goto(`${BASE}/host/events/${eventId}`);
  await page.getByText("Door scan").first().waitFor({ timeout: 15_000 });
  await shoot(page, "h5-dashboard-checked-in");

  // Online event and H7 code
  const now = Date.now();
  const online = await hostFetch<{ id: string; slug: string }>(page, "/api/host/events", "POST", {
    title: "Fiber office hours (online)",
    startsAt: now - 12 * 60_000,
    endsAt: now + 48 * 60_000,
    timezone: "Europe/Berlin",
    kind: "online",
    callLink: "https://meet.jit.si/vowd-office-hours",
    capacity: 20,
    bondCkb: 100,
    releaseCutoffAt: now - 30 * 60_000,
    graceMinutes: 60,
  });
  await hostFetch(page, `/api/host/events/${online.id}/publish`, "POST", {});
  await page.goto(`${BASE}/host/events/${online.id}/code`);
  await page.getByText("Enter this code on your ticket page").waitFor();
  await shoot(page, "h7-online-code");
  step("online code page shows a rotating code");

  // Overview with events
  await page.goto(`${BASE}/host`);
  await page.getByText("Fiber builders meetup").first().waitFor();
  await shoot(page, "host-overview-events");

  // P1 attendance log
  await page.goto(`${BASE}/log/${ev.slug}`);
  await page.getByText("Signed attendance log").waitFor();
  await page.getByRole("button", { name: "Verify in this browser" }).click();
  await page.getByText(/every signature is valid and the chain is intact/).waitFor();
  await shoot(page, "p1-log");
  step("attendance log verified in the browser");
  await page.goto(`${BASE}/log/no-such-event`);
  await page.getByText("No attendance log for this event").waitFor();
  await shoot(page, "p1-log-404", [375]);

  // A1 admin
  const adminSecretFile = process.env.VOWD_ADMIN_SECRET_FILE;
  await page.goto(`${BASE}/admin`);
  await page.getByLabel("Admin secret").waitFor();
  await shoot(page, "a1-admin-login", [375]);
  if (adminSecretFile) {
    await page.getByLabel("Admin secret").fill(readFileSync(adminSecretFile, "utf8").trim());
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("heading", { name: "Operations" }).waitFor();
    await page.getByText("Holds by state").waitFor({ timeout: 15_000 });
    await shoot(page, "a1-admin");
    step("admin overview loaded");
  }

  await browser.close();
  console.log(`\n${results.length} steps passed`);
  console.log("Non-2xx responses seen:\n" + [...new Set(httpErrors)].join("\n"));
  if (consoleErrors.length) {
    console.log("Console errors:\n" + consoleErrors.join("\n"));
    process.exitCode = 1;
  }
}

function writeY4mFor(g: SeededGuest, dir: string): string {
  if (!g.ticketQr) throw new Error(`${g.name} has no ticket QR`);
  const file = path.join(dir, `ticket-${g.ticketId}.y4m`);
  writeQrY4m(file, g.ticketQr);
  return file;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack : err);
  if (consoleErrors.length) console.log("Console errors:\n" + consoleErrors.join("\n"));
  process.exit(1);
});
