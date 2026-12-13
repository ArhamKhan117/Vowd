// Second end-to-end pass: the demo host account and every host action that changes state.
// Needs a FIBER_MODE=sim server started with VOWD_DEMO_HOSTS=1.
//   VOWD_BASE=http://localhost:41047 npx tsx tests/ui-host/e2e-host-actions.ts
import { mkdirSync } from "node:fs";
import path from "node:path";
import { chromium, type Page } from "@playwright/test";
import { releaseGuest, seedGuest } from "./seed-guests";

const BASE = process.env.VOWD_BASE ?? "http://localhost:41047";
const OUT = path.resolve("test-results/host-ui");
const problems: string[] = [];
const httpErrors: string[] = [];

function step(msg: string): void {
  console.log(`- ${msg}`);
}

async function shoot(page: Page, name: string, widths: number[] = [1280, 375]): Promise<void> {
  for (const w of widths) {
    await page.setViewportSize({ width: w, height: w < 640 ? 812 : 900 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(OUT, `${name}-${w}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}

function dayAfter(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

async function hostFetch<T>(page: Page, url: string, method: string, body?: unknown): Promise<T> {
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

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const browser = await chromium.launch({ channel: "chrome" });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  page.on("console", (m) => {
    if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) problems.push(m.text());
  });
  page.on("pageerror", (e) => problems.push(`pageerror ${e.message}`));
  page.on("response", (r) => {
    if (r.status() >= 400) httpErrors.push(`${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
  });

  // Demo host account from the sign-in page
  await page.goto(`${BASE}/host/login`);
  await page.getByRole("button", { name: "Try as a demo host (no email)" }).waitFor();
  await shoot(page, "h1-login-demo");
  await page.getByRole("button", { name: "Try as a demo host (no email)" }).click();
  await page.waitForURL(`${BASE}/host`);
  await page.locator(".account-chip").getByText("Demo", { exact: true }).waitFor();
  step("demo host account opened from the sign-in page and labelled in the console");

  // H2: connect "your own" node (the simulator's host node) with an access token
  await page.goto(`${BASE}/host/settings`);
  await page.getByLabel("RPC address").fill(`${process.env.VOWD_SIM_URL ?? "http://127.0.0.1:41048"}/host`);
  await page.getByLabel("Access token (invoices and node info only)").fill("local-test-access");
  await page.getByRole("button", { name: "Test connection" }).click();
  await page.getByText("Probe invoice created and cancelled").waitFor({ timeout: 20_000 });
  await shoot(page, "h2-node-connected");
  step("own node connected: node_info pubkey and probe invoice shown");

  // H3: save as draft, then publish from the draft panel
  await page.goto(`${BASE}/host/events/new`);
  await page.getByLabel("Title").fill("Draft then publish");
  await page.getByLabel("Place").fill("Community hall, room 2");
  await page.getByLabel("Starts").fill(`${dayAfter(1)}T18:00`);
  await page.getByLabel("Ends").fill(`${dayAfter(1)}T20:00`);
  await page.getByLabel("Free release until").fill(`${dayAfter(1)}T12:00`);
  await page.getByRole("button", { name: "Save as draft" }).click();
  await page.getByText("This event is a draft").waitFor();
  await shoot(page, "h5-dashboard-draft");
  const eventId = new URL(page.url()).pathname.split("/").pop() ?? "";
  await page.getByRole("button", { name: "Publish" }).click();
  await page.getByText("Published", { exact: true }).first().waitFor();
  await page.getByText("This event is a draft").waitFor({ state: "detached" });
  step("saved as draft, then published from the dashboard");

  // Edit a published event (hold-neutral fields only)
  await page.getByRole("link", { name: "Edit" }).click();
  await page.getByText("This event is live.").waitFor();
  if (!(await page.getByLabel("Grace after the end (minutes)").isDisabled())) problems.push("grace field should be locked on a published event");
  await page.getByLabel("Title").fill("Draft then publish (renamed)");
  await page.getByRole("button", { name: "Save changes" }).click();
  await page.getByRole("heading", { name: "Draft then publish (renamed)" }).waitFor();
  step("edited a published event");

  // Door link: create and revoke
  await page.getByRole("button", { name: "Create door link" }).click();
  await page.locator("input[readonly][id^='door-']").first().waitFor();
  await page.getByRole("button", { name: "Revoke" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Revoke link" }).click();
  await page.getByText("Revoked", { exact: true }).waitFor();
  step("door link created and revoked");

  // Move event by one hour
  await page.getByRole("button", { name: "Move event" }).click();
  await page.getByLabel("New start").fill(`${dayAfter(1)}T19:00`);
  await page.getByLabel("New end").fill(`${dayAfter(1)}T21:00`);
  await shoot(page, "h5-move-dialog", [1280]);
  await page.getByRole("dialog").getByRole("button", { name: "Move event" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await page.getByText(/19:00 - 21:00/).first().waitFor();
  step("moved the event by an hour");

  // CSV export
  const csv = await page.evaluate(async (url) => {
    const r = await fetch(url);
    return { status: r.status, type: r.headers.get("content-type") ?? "", head: (await r.text()).split("\n")[0] ?? "" };
  }, `/api/host/events/${eventId}/export.csv`);
  if (csv.status !== 200 || !csv.type.includes("csv")) problems.push(`CSV export: ${csv.status} ${csv.type}`);
  step(`CSV export ${csv.status} ${csv.type.split(";")[0]} (header: ${csv.head.slice(0, 60)}...)`);

  // Cancel the event for real
  await page.getByRole("button", { name: "Cancel event" }).click();
  await page.getByRole("button", { name: "Cancel event and release every hold" }).click();
  await page.getByText("Every hold was released. Nothing moved").waitFor();
  await shoot(page, "h5-dashboard-cancelled", [1280]);
  step("cancelled the event");

  // An online event already under way: late release, waive, confirm it took place
  const now = Date.now();
  const online = await hostFetch<{ id: string; slug: string }>(page, "/api/host/events", "POST", {
    title: "Online session under way",
    startsAt: now - 15 * 60_000,
    endsAt: now + 45 * 60_000,
    timezone: "UTC",
    kind: "online",
    callLink: "https://meet.jit.si/vowd-under-way",
    capacity: 10,
    bondCkb: 100,
    releaseCutoffAt: now - 60 * 60_000,
    graceMinutes: 60,
  });
  await hostFetch(page, `/api/host/events/${online.id}/publish`, "POST", {});
  const late = await seedGuest(BASE, online.slug, "Late Leaver");
  await releaseGuest(BASE, late);
  await page.goto(`${BASE}/host/events/${online.id}`);
  await page.getByText("Released late").first().waitFor({ timeout: 15_000 });
  await shoot(page, "h5-dashboard-late-release");
  await page.getByRole("button", { name: "Waive" }).first().click();
  await page.getByRole("button", { name: "Waive and release the hold" }).click();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Waive" }).waitFor({ state: "detached", timeout: 15_000 });
  step("waived a late-released hold");
  await page.getByRole("button", { name: "Confirm the event took place" }).click();
  await page.getByRole("button", { name: "Yes, it took place" }).click();
  await page.getByText(/You confirmed the event took place/).waitFor();
  await shoot(page, "h5-dashboard-confirmed", [1280]);
  step("confirmed the event took place");

  await browser.close();
  console.log("Non-2xx responses seen:\n" + [...new Set(httpErrors)].join("\n"));
  if (problems.length) {
    console.log("Problems:\n" + problems.join("\n"));
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack : err);
  if (problems.length) console.log("Problems:\n" + problems.join("\n"));
  process.exit(1);
});
