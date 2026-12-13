// The judge path in the browser: open the standing judge event, reserve, wait for Held, read the
// venue code from the self check-in page, enter it on the ticket, see the release.
// Works in sim (npm run local) and on testnet. Usage: npx tsx scripts/e2e/judge-path.ts [baseUrl]
import { chromium } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";

const BASE = process.argv[2] ?? "http://localhost:41000";
const OUT = "test-results/judge-path";

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text().slice(0, 200)));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });
  const t0 = Date.now();
  await page.goto(`${BASE}/`);
  await page.getByRole("link", { name: /Open the judge event/ }).click();
  await page.getByRole("heading", { level: 1 }).waitFor();
  await page.screenshot({ path: `${OUT}/01-judge-event.png`, fullPage: true });
  await page.getByRole("button", { name: "Yes, I will" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Judge One");
  await page.getByLabel("Email").fill(`judge-${Date.now()}@example.org`);
  await page.locator("form button[type=submit]").click();
  await page.waitForURL(/\/t\//, { timeout: 420_000 });
  await page.getByText("Your seat is held").first().waitFor({ timeout: 60_000 });
  const heldMs = Date.now() - t0;
  await page.screenshot({ path: `${OUT}/02-held.png`, fullPage: true });

  const self = await context.newPage();
  await self.goto(`${BASE}/door/self/judge-demo`);
  await self.getByText("Enter this code on your ticket page").waitFor({ timeout: 30_000 });
  const body = await self.locator("main").innerText();
  const code = /(\d{3})\s?(\d{3})/.exec(body)?.slice(1).join("") ?? "";
  await self.screenshot({ path: `${OUT}/03-self-checkin-page.png`, fullPage: true });
  await self.close();

  await page.getByLabel("Check yourself in with the venue code").fill(code);
  await page.getByRole("button", { name: "Check in" }).click();
  await page.getByText(/Released in [\d,]+ ms/).first().waitFor({ timeout: 30_000 });
  const released = (await page.getByText(/Released in [\d,]+ ms/).first().textContent()) ?? "";
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/04-released.png`, fullPage: true });
  const summary = { base: BASE, heldMs, venueCode: code.length === 6, released, consoleErrors: errors };
  writeFileSync(`${OUT}/summary.json`, JSON.stringify(summary, null, 2));
  console.log("JUDGE PATH PASS", JSON.stringify(summary));
  await browser.close();
}

main().catch((e: unknown) => {
  console.error("JUDGE PATH FAIL", e instanceof Error ? e.message : e);
  process.exit(1);
});
