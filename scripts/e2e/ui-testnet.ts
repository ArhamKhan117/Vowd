// The real guest UI on Fiber TESTNET, in headless Chrome: passkey (CDP virtual authenticator with
// PRF), browser Fiber node, treasury gift, private channel to the hub, hold locked through the hub
// to the host node, door scan of the guest-signed QR, and the live "Released in N ms" screen.
// Then a second RSVP in the same browser (one tap). Screenshots: test-results/ui-testnet/.
//
// Needs the e2e stack on 41050 in testnet mode (scripts/e2e/stack.ts) and funded nodes.
//   npx tsx scripts/e2e/ui-testnet.ts
// UI_BOND_ASSET=vusd: the first event's bond is in the stack's stablecoin (5 tokens) and the second
// stays CKB, so one wallet gets both gifts and opens a channel per asset. UI_OUT moves screenshots.
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TicketDto } from "../../src/lib/shared/api";
import { loadEnv, ROOT } from "../nodes/lib";
import { BASE, Host, check, createEvent, log } from "./testnet-journey";

const OUT = process.env.UI_OUT ?? "test-results/ui-testnet";
const STABLE = process.env.UI_BOND_ASSET && process.env.UI_BOND_ASSET !== "ckb" ? process.env.UI_BOND_ASSET : null;
const MIN = 60_000;
const run = Date.now().toString(36);
const results: Record<string, unknown> = { run };
const problems: string[] = [];

async function shot(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(300);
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
  const res = await fetch(`${BASE}/api/rsvps/${rsvpId}`, { headers: { "x-vowd-rsvp-secret": await secretFor(page, rsvpId) } });
  return (await res.json()) as TicketDto;
}

async function reserve(page: Page, slug: string, name: string, email: string): Promise<string> {
  await page.goto(`${BASE}/e/${slug}`);
  await page.getByRole("heading", { level: 1 }).waitFor();
  await page.getByRole("button", { name: "Yes, I will" }).click({ timeout: 30_000 });
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("Email").fill(email);
  await page.locator("form button[type=submit]").click();
  await page.waitForURL(/\/(hold|t)\//);
  return /\/(?:hold|t)\/([^/?#]+)/.exec(page.url())![1]!;
}

async function main(): Promise<void> {
  loadEnv();
  mkdirSync(OUT, { recursive: true });
  const host = new Host();
  await host.login(`ui-host-${run}@example.org`);
  await host.req("POST", "/api/host/demo-node", {});
  const now = Date.now();
  const mk = (title: string, stable = false) =>
    createEvent(host, {
      title,
      startsAt: now + 20 * MIN,
      endsAt: now + 80 * MIN,
      timezone: "Africa/Nairobi",
      kind: "in_person",
      place: "Kisumu Innovation Hub, Room 2",
      capacity: 12,
      bondCkb: 100,
      costBasis: "Lunch is ordered per head the day before",
      ...(stable ? { bondAsset: STABLE, bondCkb: 5, costBasis: "Lunch is ordered per head the day before, about 5 USD" } : {}),
      releaseCutoffAt: now + 10 * MIN,
      graceMinutes: 60,
    });
  const ev1 = await mk(`Fiber builders meetup ${run}`, !!STABLE);
  const ev2 = await mk(`Fiber builders follow-up ${run}`);
  const door = await host.req<{ url: string }>("POST", `/api/host/events/${ev1.id}/door-links`, { label: "Door 1" });
  const doorToken = door.url.split("/door/")[1]!;

  const profile = path.join(ROOT, ".fiber", "ui-profiles", `guest-${run}`);
  rmSync(profile, { recursive: true, force: true });
  const context: BrowserContext = await chromium.launchPersistentContext(profile, { channel: "chrome", headless: true, viewport: { width: 1280, height: 900 } });
  const page = context.pages()[0] ?? (await context.newPage());
  page.on("console", (m) => m.type() === "error" && problems.push(`console: ${m.text().slice(0, 240)}`));
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message.slice(0, 240)}`));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });

  try {
    // G1
    await page.goto(`${BASE}/e/${ev1.slug}`);
    await page.getByRole("heading", { level: 1 }).waitFor();
    check(await page.evaluate(() => window.crossOriginIsolated), "event page is cross-origin isolated");
    await shot(page, "01-event");

    // G2/G3: first RSVP on a fresh browser profile (passkey, node, gift, channel, lock)
    const t0 = Date.now();
    const r1 = await reserve(page, ev1.slug, "Wanjiru Otieno", `wanjiru-${run}@example.org`);
    log(`reserved ${r1}; setup running`);
    await page.getByText(/Creating your wallet|Adding test CKB|Opening your channel/).first().waitFor({ timeout: 60_000 });
    await shot(page, "02-setup");
    await page.getByText(/Opening your channel/).first().waitFor({ timeout: 240_000 });
    await shot(page, "03-channel-opening");
    await page.waitForURL(/\/t\//, { timeout: 420_000 });
    await page.getByText("Your seat is held").first().waitFor({ timeout: 60_000 });
    results.firstRsvpToHeldMs = Date.now() - t0;
    log(`held after ${Math.round((Date.now() - t0) / 1000)} s`);
    await shot(page, "04-ticket-held");
    await page.getByRole("button", { name: /Your wallet/ }).click();
    await page.waitForTimeout(1500);
    await shot(page, "05-wallet-panel");

    // Door scan of the guest-signed QR while the ticket is open: G5 released live.
    const tk = await ticket(page, r1);
    check(tk.ticketQr?.startsWith("VOWD1."), "ticket carries a guest-signed QR");
    check(tk.hold?.receiver === "host" && tk.hold.state === "held", "hold is held on the host node");
    results.paymentHash = tk.hold?.paymentHash;
    const scanAt = Date.now();
    const scan = (await (await fetch(`${BASE}/api/door/${doorToken}/scan`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ qr: tk.ticketQr }) })).json()) as { result: string };
    check(scan.result === "checked_in", "door scan checks the guest in");
    await page.getByText(/Released in [\d,]+ ms/).first().waitFor({ timeout: 30_000 });
    results.scanToReleasedOnScreenMs = Date.now() - scanAt;
    results.releasedText = (await page.getByText(/Released in [\d,]+ ms/).first().textContent()) ?? "";
    log(`guest screen: "${results.releasedText}" (${results.scanToReleasedOnScreenMs} ms after the scan request)`);
    await page.waitForTimeout(1000);
    await shot(page, "06-released");

    // Second RSVP in the same browser: one tap, same wallet and channel.
    const t1 = Date.now();
    await reserve(page, ev2.slug, "Wanjiru Otieno", `wanjiru-${run}@example.org`);
    // With a stablecoin first event, this CKB bond needs the wallet's CKB gift and a CKB channel.
    if (STABLE) {
      await page.getByText(/Opening your channel/).first().waitFor({ timeout: 240_000 });
      await shot(page, "07a-second-channel-opening");
    }
    await page.waitForURL(/\/t\//, { timeout: STABLE ? 480_000 : 120_000 });
    await page.getByText("Your seat is held").first().waitFor({ timeout: 60_000 });
    results.secondRsvpToHeldMs = Date.now() - t1;
    log(`second RSVP held after ${Math.round((Date.now() - t1) / 1000)} s`);
    await shot(page, "07-second-ticket-held");

    // Phone width pass over the same live pages.
    await page.setViewportSize({ width: 375, height: 812 });
    await page.reload();
    await page.getByText("Your seat is held").first().waitFor({ timeout: 60_000 });
    await shot(page, "08-ticket-held-375");
    await page.goto(`${BASE}/e/${ev1.slug}`);
    await page.getByRole("heading", { level: 1 }).waitFor();
    await shot(page, "09-event-375");
    await page.goto(`${BASE}/t/${r1}`);
    await page.getByText(/Your hold is released/).first().waitFor({ timeout: 60_000 });
    await shot(page, "10-first-ticket-375");
  } finally {
    results.consoleProblems = problems;
    writeFileSync(`${OUT}/summary.json`, JSON.stringify(results, null, 2));
    await context.close();
  }
  log("UI TESTNET PASS", JSON.stringify(results));
}

main().catch((err: unknown) => {
  console.error("UI TESTNET FAIL", err instanceof Error ? err.message : err, problems.slice(0, 10));
  process.exit(1);
});
