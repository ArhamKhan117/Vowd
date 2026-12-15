// A real mainnet run through the public site: the team host creates an invite-only event, two
// fresh guests (Chrome profiles with a virtual passkey and a real fiber-js node on mainnet) get a
// treasury gift, open a channel and lock a real CKB bond. Guest A is checked in at the door (hold
// released, then an attendance badge minted on mainnet); guest B never shows (hold settled to the
// host's node after the end). Profiles are kept under data/profiles so the wallets can be reused.
//   npx tsx scripts/e2e/mainnet-journey.ts signin '<one-time link from npm run host-link>'
//   npx tsx scripts/e2e/mainnet-journey.ts run [bond CKB, default 10]
// MAINNET_GUESTS=1 runs guest A only (no no-show); MAINNET_BADGE=0 skips the badge (each costs CKB).
// When the site runs a watchtower, the run checks the guest's channel is registered with it.
// Base URL: E2E_BASE (default https://vowd-mainnet.vercel.app). Output: test-results/mainnet-journey/.
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const BASE = (process.env.E2E_BASE ?? "https://vowd-mainnet.vercel.app").replace(/\/$/, "");
const OUT = "test-results/mainnet-journey";
const PROFILES = path.resolve("data/profiles");
const HOST_PROFILE = path.join(PROFILES, "mainnet-host");
const MIN = 60_000;
const run = Date.now().toString(36);
const summary: Record<string, unknown> = { base: BASE, run };
const problems: string[] = [];

function log(...a: unknown[]): void {
  console.log(new Date().toISOString().slice(11, 19), ...a);
}

function watch(page: Page, who: string): void {
  page.on("console", (m) => {
    // fiber-js logs a released hold as a failed payment inside its own worker; that line is expected.
    if (m.type() === "error" && !m.text().startsWith("Failed to load resource") && !/InvoiceCancelled/.test(m.text())) problems.push(`${who} console: ${m.text().slice(0, 200)}`);
  });
  page.on("pageerror", (e) => problems.push(`${who} pageerror: ${e.message.slice(0, 200)}`));
  page.on("response", (r) => {
    if (r.status() >= 500) problems.push(`${who} ${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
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

async function guestContext(name: string): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await chromium.launchPersistentContext(path.join(PROFILES, name), { channel: "chrome", headless: true, viewport: { width: 390, height: 844 } });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  watch(page, name);
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });
  return { ctx, page };
}

async function ticket(page: Page): Promise<{ id: string; status?: string; ticketQr?: string; hold?: { state?: string } }> {
  return page.evaluate(async () => {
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
    const t = (await (await fetch(`/api/rsvps/${id}`, { headers: { "x-vowd-rsvp-secret": secret } })).json()) as Record<string, unknown>;
    return { id, ...t } as { id: string; status?: string; ticketQr?: string; hold?: { state?: string } };
  });
}

async function reserve(page: Page, shareUrl: string, who: string): Promise<number> {
  const t0 = Date.now();
  await page.goto(shareUrl);
  await page.getByRole("heading", { level: 1 }).waitFor();
  await page.getByRole("button", { name: "Yes, I will" }).click({ timeout: 30_000 });
  await page.getByLabel("Name", { exact: true }).fill(`Mainnet test guest ${who}`);
  await page.getByLabel("Email").fill(`mainnet-${who.toLowerCase()}-${run}@example.org`);
  await page.locator("form button[type=submit]").click();
  await page.waitForURL(/\/t\//, { timeout: 600_000 });
  await page.getByText("Your seat is held").first().waitFor({ timeout: 120_000 });
  const ms = Date.now() - t0;
  log(`guest ${who} held after ${Math.round(ms / 1000)} s`);
  return ms;
}

async function collectBadge(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Collect badge" }).click({ timeout: 60_000 });
  const badgeAt = Date.now();
  await page.getByText("In your wallet").first().waitFor({ timeout: 15 * MIN });
  summary.badgeMintedAfterMs = Date.now() - badgeAt;
  summary.badgeExplorer = await page.getByRole("link", { name: "View on the CKB explorer" }).first().getAttribute("href");
  log(`badge minted after ${Math.round((Date.now() - badgeAt) / 1000)} s: ${summary.badgeExplorer}`);
  await shot(page, "03-guest-a-badge");
}

async function signin(link: string): Promise<void> {
  const ctx = await chromium.launchPersistentContext(HOST_PROFILE, { channel: "chrome", headless: true, viewport: { width: 1280, height: 900 } });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(link);
  await page.waitForURL((u) => u.pathname.startsWith("/host") && !u.pathname.startsWith("/host/login"), { timeout: 60_000 });
  let me = await hostApi<{ id: string; name: string; mode: string | null; hubChannelReady: boolean }>(page, "/api/host/me", "GET");
  // The name guests see on event pages, as on the testnet site.
  if (!me.name) me = await hostApi(page, "/api/host/me", "PATCH", { name: "Vowd team" });
  log("host signed in", JSON.stringify({ id: me.id, name: me.name, mode: me.mode, hubChannelReady: me.hubChannelReady }));
  await shot(page, "00-host-signed-in");
  await ctx.close();
}

async function journey(bondCkb: number): Promise<void> {
  const hostCtx = await chromium.launchPersistentContext(HOST_PROFILE, { channel: "chrome", headless: true, viewport: { width: 1280, height: 900 } });
  const hostPage = hostCtx.pages()[0] ?? (await hostCtx.newPage());
  watch(hostPage, "host");
  await hostPage.goto(`${BASE}/host`);
  let me = await hostApi<{ name: string; mode: string | null; nodePubkey: string | null; hubChannelReady: boolean }>(hostPage, "/api/host/me", "GET");
  if (!me.name) me = await hostApi(hostPage, "/api/host/me", "PATCH", { name: "Vowd team" });
  if (me.mode !== "host_node" || !me.hubChannelReady) throw new Error(`host node not ready: ${JSON.stringify(me)}`);
  summary.hostNode = me.nodePubkey;

  // Starts after the guests' first-time setup; ends two minutes later with no grace, so the
  // no-show's hold is settled within minutes of the end.
  const now = Date.now();
  const startsAt = now + 14 * MIN;
  const created = await hostApi<{ id: string; slug: string; shareUrl: string } | { event: { id: string; slug: string; shareUrl: string } }>(hostPage, "/api/host/events", "POST", {
    title: `Vowd mainnet check ${run}`,
    startsAt,
    endsAt: startsAt + 2 * MIN,
    timezone: "UTC",
    kind: "in_person",
    place: "Vowd team test",
    capacity: 4,
    bondCkb,
    costBasis: "Seats are limited",
    releaseCutoffAt: startsAt,
    graceMinutes: 0,
    offerBadges: true,
  });
  const ev = "event" in created ? created.event : created;
  await hostApi(hostPage, `/api/host/events/${ev.id}/publish`, "POST", {});
  const full = await hostApi<{ shareUrl?: string; event?: { shareUrl: string } }>(hostPage, `/api/host/events/${ev.id}`, "GET");
  const shareUrl = full.shareUrl ?? full.event?.shareUrl ?? ev.shareUrl;
  if (!shareUrl?.includes("invite=")) throw new Error(`expected an invite link, got ${shareUrl}`);
  const door = await hostApi<{ url: string }>(hostPage, `/api/host/events/${ev.id}/door-links`, "POST", { label: "Door 1" });
  const doorToken = door.url.split("/door/")[1]!;
  summary.event = { id: ev.id, slug: ev.slug, startsAt: new Date(startsAt).toISOString() };
  log(`event ${ev.slug} published (invite-only), bond ${bondCkb} CKB`);

  const two = process.env.MAINNET_GUESTS !== "1";
  const pub = (await (await fetch(`${BASE}/api/events/${ev.slug}`)).json()) as { watchtowerUrl?: string | null };
  const towerHealth = pub.watchtowerUrl ? `${pub.watchtowerUrl.replace(/^ws/, "http")}/health` : null;
  const towerBefore = towerHealth ? ((await (await fetch(towerHealth)).json()) as { channels: number }).channels : null;

  const a = await guestContext(`mainnet-guest-a-${run}`);
  const b = two ? await guestContext(`mainnet-guest-b-${run}`) : null;
  const [msA, msB] = await Promise.all([reserve(a.page, shareUrl, "A"), b ? reserve(b.page, shareUrl, "B") : Promise.resolve(null)]);
  summary.firstRsvpToHeldMs = { A: msA, B: msB };
  await shot(a.page, "01-guest-a-held");
  if (towerHealth) {
    const after = ((await (await fetch(towerHealth)).json()) as { channels: number }).channels;
    summary.watchtowerChannels = { before: towerBefore, after };
    if (after < (towerBefore ?? 0) + (b ? 2 : 1)) problems.push(`watchtower channels ${towerBefore} -> ${after}`);
    log(`watchtower watches ${after} channel(s), was ${towerBefore}`);
  }

  // B leaves: a no-show whose page (and so its browser node) is gone. The same context is kept,
  // because the virtual passkey that unlocks the wallet lives only as long as it does.
  const tb = b ? await ticket(b.page) : null;
  if (b && tb) {
    await b.page.goto("about:blank");
    log(`guest B left the ticket page (rsvp ${tb.id})`);
  }

  // A at the door.
  const ta = await ticket(a.page);
  if (!ta.ticketQr?.startsWith("VOWD1.")) throw new Error("no guest-signed QR on the ticket");
  const scanAt = Date.now();
  const scan = (await (await fetch(`${BASE}/api/door/${doorToken}/scan`, { method: "POST", headers: { "content-type": "application/json", origin: BASE }, body: JSON.stringify({ qr: ta.ticketQr }) })).json()) as { result: string };
  if (scan.result !== "checked_in") throw new Error(`door scan: ${JSON.stringify(scan)}`);
  await a.page.getByText(/Released in [\d,]+ ms/).first().waitFor({ timeout: 60_000 });
  summary.scanToReleasedOnScreenMs = Date.now() - scanAt;
  summary.releasedText = await a.page.getByText(/Released in [\d,]+ ms/).first().textContent();
  log(`guest A: "${summary.releasedText}" on screen ${summary.scanToReleasedOnScreenMs} ms after the scan`);
  await shot(a.page, "02-guest-a-released");

  // A collects the attendance badge (minted on mainnet by the worker).
  if (process.env.MAINNET_BADGE !== "0") await collectBadge(a.page);

  if (!b || !tb) {
    await a.ctx.close();
    await hostCtx.close();
    return;
  }
  // After the end, the worker settles B's hold to the host's node; B returns to finish the payment.
  const endsAt = startsAt + 2 * MIN;
  while (Date.now() < endsAt + 30_000) await b.page.waitForTimeout(15_000);
  await a.ctx.close();
  const bp = b.page;
  await bp.goto(`${BASE}/t/${tb.id}`);
  let tb2 = await ticket(bp);
  for (let i = 0; i < 60 && tb2.status !== "kept"; i++) {
    await bp.waitForTimeout(10_000);
    tb2 = await ticket(bp);
  }
  if (tb2.status !== "kept") throw new Error(`guest B not kept: ${JSON.stringify({ status: tb2.status, hold: tb2.hold })}`);
  summary.noShowKeptAfterEndMs = Date.now() - endsAt;
  log(`guest B kept by the host ${Math.round((Date.now() - endsAt) / 1000)} s after the end`);
  await bp.waitForTimeout(20_000);
  await shot(bp, "04-guest-b-kept");
  await b.ctx.close();

  await hostPage.goto(`${BASE}/host/events/${ev.id}`);
  await hostPage.waitForLoadState("networkidle").catch(() => undefined);
  await shot(hostPage, "05-host-after");
  await hostCtx.close();
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  mkdirSync(PROFILES, { recursive: true });
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "signin" && arg) return signin(arg);
  if (cmd !== "run") throw new Error("usage: mainnet-journey.ts signin '<link>' | run [bond CKB]");
  try {
    await journey(Number(arg ?? 10));
  } finally {
    summary.problems = problems;
    writeFileSync(`${OUT}/summary-${run}.json`, JSON.stringify(summary, null, 2));
  }
  if (problems.length) {
    console.log("problems:", problems);
    throw new Error("console or server errors during the run");
  }
  log("MAINNET JOURNEY PASS", JSON.stringify(summary));
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
