// Visual check of the Luma CSV fallback on the host dashboard (live stack on 41050). The live
// Luma sync has its own UI pass: scripts/e2e/luma-live-ui.ts.
import { chromium } from "@playwright/test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BASE, Guest, Host, createEvent, log } from "./testnet-journey";
import { loadEnv } from "../nodes/lib";

async function main(): Promise<void> {
  loadEnv();
  const run = Date.now().toString(36);
  const email = `luma-host-${run}@example.org`;
  const host = new Host();
  await host.login(email);
  await host.req("POST", "/api/host/demo-node", {});
  const now = Date.now();
  const ev = await createEvent(host, { title: `Luma lane ${run}`, startsAt: now + 3 * 3600_000, endsAt: now + 4 * 3600_000, timezone: "UTC", kind: "in_person", place: "Room 1", capacity: 10, bondCkb: 100, releaseCutoffAt: now + 2 * 3600_000, graceMinutes: 60 });
  const a = new Guest("Amina Njeri", "luma-a");
  await a.rsvp(ev.slug);
  const csvPath = join(mkdtempSync(join(tmpdir(), "vowd-luma-")), "guests.csv");
  writeFileSync(csvPath, `api_id,name,first_name,last_name,email,approval_status\nx1,Amina Njeri,Amina,Njeri,luma-a-${run}@example.org,approved\nx2,Kofi Mensah,Kofi,Mensah,kofi@example.org,approved\nx3,"Okafor, Ada",Ada,Okafor,ada@example.org,approved\n`);
  // Sign the browser in with a fresh magic link.
  await host.req("POST", "/api/host/login", { email });
  const mails = (await host.req<{ to: string; text: string }[] | { emails: { to: string; text: string }[] }>("GET", "/api/dev/mailbox"));
  const list = Array.isArray(mails) ? mails : mails.emails;
  const url = /(https?:\/\/[^\s]+\/auth\/callback\?token=[A-Za-z0-9_\-.%]+)/.exec(list.find((m) => m.to === email)!.text)![1]!;
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors: string[] = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.goto(BASE + new URL(url).pathname + new URL(url).search);
  await page.goto(`${BASE}/host/events/${ev.id}`);
  await page.getByRole("heading", { name: "Luma guests", exact: true }).waitFor({ timeout: 60_000 });
  await page.getByText("No Luma Plus? Match a guest CSV instead").click();
  await page.getByLabel("Luma guest CSV").setInputFiles(csvPath);
  await page.getByText("Registered on Luma without a hold").waitFor();
  mkdirSync("test-results/host-ui", { recursive: true });
  const card = page.locator("section", { has: page.getByRole("heading", { name: "Luma guests", exact: true }) });
  await card.screenshot({ path: "test-results/host-ui/luma-match-1280.png" });
  await page.setViewportSize({ width: 375, height: 812 });
  await card.screenshot({ path: "test-results/host-ui/luma-match-375.png" });
  log("console errors:", errors.length ? errors : "none");
  await browser.close();
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
