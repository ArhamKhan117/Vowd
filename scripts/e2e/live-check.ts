// Checks a hosted deployment the way a host and a guest use it, through the public origin only:
// demo host sign-in, demo host node, create and publish an event, a door link; then a guest in a
// fresh Chrome profile (virtual passkey with PRF, real browser Fiber node on testnet) reserves and
// locks, leaves the ticket open and idle for a while (a real guest waits for the door), and the
// door scan must still flip the ticket screen to "Released".
//   npx tsx scripts/e2e/live-check.ts https://vowd-rsvp.vercel.app [idle minutes, default 8]
// Screenshots and summary: test-results/live-check/.
import { chromium, type Page } from "@playwright/test";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const BASE = (process.argv[2] ?? "https://vowd-rsvp.vercel.app").replace(/\/$/, "");
const IDLE_MIN = Number(process.argv[3] ?? 8);
const OUT = "test-results/live-check";
const MIN = 60_000;
const run = Date.now().toString(36);
const summary: Record<string, unknown> = { base: BASE, run, idleMinutes: IDLE_MIN };
const problems: string[] = [];
const httpErrors: string[] = [];

function log(...a: unknown[]): void {
  console.log(new Date().toISOString().slice(11, 19), ...a);
}

function watch(page: Page, who: string): void {
  // LIVE_CHECK_CONSOLE=<file> keeps every console line (the browser node logs there), for diagnosis.
  const keep = process.env.LIVE_CHECK_CONSOLE;
  if (keep) page.on("console", (m) => appendFileSync(keep, `${new Date().toISOString()} ${who} ${m.type()} ${m.text().slice(0, 600)}\n`));
  page.on("console", (m) => {
    // fiber-js logs a released hold as a failed payment inside its own worker; that line is expected.
    if (m.type() === "error" && !m.text().startsWith("Failed to load resource") && !/InvoiceCancelled/.test(m.text())) problems.push(`${who} console: ${m.text().slice(0, 200)}`);
  });
  page.on("pageerror", (e) => problems.push(`${who} pageerror: ${e.message.slice(0, 200)}`));
  page.on("response", (r) => {
    if (r.status() >= 500) httpErrors.push(`${who} ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
  });
}

async function hostApi<T>(page: Page, url: string, method: string, body?: unknown): Promise<T> {
  return page.evaluate(
    async ({ url, method, body }) => {
      const me = (await (await fetch("/api/host/me")).json()) as { csrfToken: string };
      const res = await fetch(url, { method, headers: { "content-type": "application/json", "x-csrf-token": me.csrfToken }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      if (!res.ok) throw new Error(`${method} ${url} ${res.status} ${text}`);
      return JSON.parse(text) as unknown;
    },
    { url, method, body },
  ) as Promise<T>;
}

async function shot(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ channel: "chrome" });

  // Host: demo account through the proxied /api and /auth routes.
  const hostCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const hostPage = await hostCtx.newPage();
  watch(hostPage, "host");
  await hostPage.goto(`${BASE}/host/login`);
  await hostPage.getByRole("button", { name: "Try as a demo host (no email)" }).click();
  await hostPage.waitForURL((u) => u.pathname.startsWith("/host") && !u.pathname.startsWith("/host/login"), { timeout: 30_000 });
  const me = await hostApi<{ demo?: boolean; email?: string }>(hostPage, "/api/host/me", "GET");
  log("host signed in", JSON.stringify(me).slice(0, 120));
  await hostApi(hostPage, "/api/host/demo-node", "POST", {});
  const now = Date.now();
  const created = await hostApi<{ id: string; slug: string } | { event: { id: string; slug: string } }>(hostPage, "/api/host/events", "POST", {
    title: `Live check ${run}`,
    startsAt: now + 30 * MIN,
    endsAt: now + 90 * MIN,
    timezone: "UTC",
    kind: "in_person",
    place: "Test room",
    capacity: 10,
    bondCkb: 100,
    costBasis: "Seats are limited",
    releaseCutoffAt: now + 20 * MIN,
    graceMinutes: 60,
  });
  const ev = "event" in created ? created.event : created;
  await hostApi(hostPage, `/api/host/events/${ev.id}/publish`, "POST", {});
  const door = await hostApi<{ url: string }>(hostPage, `/api/host/events/${ev.id}/door-links`, "POST", { label: "Door 1" });
  const doorToken = door.url.split("/door/")[1]!;
  summary.event = ev.slug;
  log(`event ${ev.slug} published; door link created`);
  await hostPage.goto(`${BASE}/host/events/${ev.id}`);
  await hostPage.getByRole("heading", { name: `Live check ${run}` }).first().waitFor({ timeout: 30_000 });
  await hostPage.waitForLoadState("networkidle").catch(() => undefined);
  await shot(hostPage, "01-host-event");

  // Guest: a fresh profile, as a first-time guest.
  const profile = path.join(os.tmpdir(), `vowd-live-${run}`);
  rmSync(profile, { recursive: true, force: true });
  const guestCtx = await chromium.launchPersistentContext(profile, { channel: "chrome", headless: true, viewport: { width: 390, height: 844 } });
  const page = guestCtx.pages()[0] ?? (await guestCtx.newPage());
  watch(page, "guest");
  let streamOpens = 0;
  page.on("request", (r) => {
    if (/\/api\/rsvps\/[^/]+\/stream/.test(r.url())) streamOpens++;
  });
  const cdp = await guestCtx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });

  try {
    const t0 = Date.now();
    await page.goto(`${BASE}/e/${ev.slug}`);
    await page.getByRole("heading", { level: 1 }).waitFor();
    await page.getByRole("button", { name: "Yes, I will" }).click({ timeout: 30_000 });
    await page.getByLabel("Name", { exact: true }).fill("Live Check Guest");
    await page.getByLabel("Email").fill(`live-${run}@example.org`);
    await page.locator("form button[type=submit]").click();
    await page.waitForURL(/\/t\//, { timeout: 480_000 });
    await page.getByText("Your seat is held").first().waitFor({ timeout: 60_000 });
    summary.firstRsvpToHeldMs = Date.now() - t0;
    log(`held after ${Math.round((Date.now() - t0) / 1000)} s`);
    await shot(page, "02-ticket-held");

    // The wallet panel says whether Vowd's watchtower holds this channel (when the site runs one).
    const towerUrl = ((await (await fetch(`${BASE}/api/events/${ev.slug}`)).json()) as { watchtowerUrl?: string | null }).watchtowerUrl;
    if (towerUrl) {
      await page.locator('[aria-controls="wallet-panel-body"]').click();
      const row = page.getByText(/Vowd's watchtower guards this channel/).first();
      await row.waitFor({ timeout: 45_000 }).catch(() => problems.push("wallet panel does not show the channel as watched"));
      summary.walletPanelWatchtower = await page.locator("#wallet-panel-body").getByText(/watchtower|watched/i).first().textContent().catch(() => null);
      log(`wallet panel: ${summary.walletPanelWatchtower}`);
      await shot(page, "02b-wallet-panel");
      await page.locator('[aria-controls="wallet-panel-body"]').click();
    }

    // Idle with the ticket open, as a guest waiting for the door.
    const opensBefore = streamOpens;
    for (let m = 1; m <= IDLE_MIN; m++) {
      await page.waitForTimeout(MIN);
      const held = await page.getByText("Your seat is held").first().isVisible();
      log(`idle ${m} min: ticket ${held ? "still held" : "CHANGED"}; stream opens so far ${streamOpens - opensBefore}`);
      if (!held) throw new Error("ticket screen changed while idle");
    }
    summary.streamReopensWhileIdle = streamOpens - opensBefore;

    // Door: the scanner page renders, then the guest-signed QR is scanned.
    const doorPage = await hostCtx.newPage();
    watch(doorPage, "door");
    await doorPage.goto(`${BASE}/door/${doorToken}`);
    await doorPage.getByText("Check in by name").waitFor({ timeout: 30_000 });
    await shot(doorPage, "03-door");
    const qr = await page.evaluate(async () => {
      const id = /\/t\/([^/?#]+)/.exec(location.pathname)![1]!;
      const secret = await new Promise<string>((resolve, reject) => {
        const req = indexedDB.open("vowd");
        req.onsuccess = () => {
          const get = req.result.transaction("tickets").objectStore("tickets").get(id);
          get.onsuccess = () => resolve((get.result as { rsvpSecret: string }).rsvpSecret);
          get.onerror = () => reject(get.error);
        };
        req.onerror = () => reject(req.error);
      });
      const t = (await (await fetch(`/api/rsvps/${id}`, { headers: { "x-vowd-rsvp-secret": secret } })).json()) as { ticketQr?: string };
      return t.ticketQr;
    });
    if (!qr?.startsWith("VOWD1.")) throw new Error("no guest-signed QR on the ticket");
    const scanAt = Date.now();
    const scan = (await (await fetch(`${BASE}/api/door/${doorToken}/scan`, { method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify({ qr }) })).json()) as { result: string };
    if (scan.result !== "checked_in") throw new Error(`door scan: ${JSON.stringify(scan)}`);
    await page.getByText(/Released in [\d,]+ ms/).first().waitFor({ timeout: 60_000 });
    summary.scanToReleasedOnScreenMs = Date.now() - scanAt;
    summary.releasedText = await page.getByText(/Released in [\d,]+ ms/).first().textContent();
    log(`after ${IDLE_MIN} min idle: "${summary.releasedText}" on the guest screen ${summary.scanToReleasedOnScreenMs} ms after the scan`);
    await shot(page, "04-released");
    await hostPage.reload();
    await hostPage.getByRole("heading", { name: `Live check ${run}` }).first().waitFor({ timeout: 30_000 });
    await hostPage.waitForLoadState("networkidle").catch(() => undefined);
    await shot(hostPage, "05-host-after-scan");
  } finally {
    summary.problems = problems;
    summary.httpErrors = httpErrors;
    writeFileSync(`${OUT}/summary.json`, JSON.stringify(summary, null, 2));
    await guestCtx.close();
    await browser.close();
    rmSync(profile, { recursive: true, force: true });
  }
  if (problems.length || httpErrors.length) {
    console.log("problems:", problems, httpErrors);
    throw new Error("console or server errors during the run");
  }
  log("LIVE CHECK PASS", JSON.stringify(summary));
}

main().catch((err: unknown) => {
  console.error("LIVE CHECK FAIL", err instanceof Error ? err.message : err);
  process.exit(1);
});
