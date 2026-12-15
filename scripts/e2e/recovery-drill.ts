// Wallet recovery drill on TESTNET, through the real guest UI: a fresh guest (Chrome profile with a
// virtual passkey, real fiber-js node) holds a seat and is released at the door; the browser's site
// data is then cleared (the passkey stays, as it would in a password manager). Booking again with
// the same email offers "Restore my wallet": the same wallet comes back from the passkey, Vowd's hub
// closes the old channel on chain, Vowd's watchtower settles the guest's share after Fiber's delay
// (one epoch, about four hours), the worker forwards it to the guest's address, and the guest holds
// a new seat with that money (a new channel, no new gift).
//
// Needs a testnet stack whose worker has WATCHTOWER_KEY_FILE and whose pages have
// VOWD_WATCHTOWER_URL, the watchtower gateway and node, and VOWD_DB_PATH of that stack (read-only,
// for checks). Runs for five hours or more.
//   E2E_BASE_URL=http://localhost:41086 DRILL_DB=data/e2e-wt-testnet.db npx tsx scripts/e2e/recovery-drill.ts
// Against a hosted deployment (for example mainnet, with real CKB): the host is the one signed in
// in DRILL_HOST_PROFILE (see mainnet-journey.ts signin), events are invite-only links, and the
// checks read the server's database read-only over SSH (DRILL_REMOTE="<vm> <zone> <project> <app dir>").
//   E2E_BASE_URL=https://vowd-mainnet.vercel.app DRILL_HOST_PROFILE=data/profiles/mainnet-host DRILL_BOND=10 \
//     DRILL_REMOTE="vowd europe-west1-b <project> /opt/vowd-mainnet" npx tsx scripts/e2e/recovery-drill.ts
import Database from "better-sqlite3";
import { chromium, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { ROOT, loadEnv } from "../nodes/lib";
import { Host, check, createEvent, log } from "./testnet-journey";

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:41086";
const DB = process.env.DRILL_DB ?? "data/e2e-wt-testnet.db";
const REMOTE = process.env.DRILL_REMOTE?.trim().split(/\s+/);
const HOST_PROFILE = process.env.DRILL_HOST_PROFILE;
const BOND = Number(process.env.DRILL_BOND ?? 100);
const OUT = REMOTE ? "test-results/recovery-drill-remote" : "test-results/recovery-drill";
const MIN = 60_000;
const run = Date.now().toString(36);
const summary: Record<string, unknown> = { base: BASE, run };

/** One read-only query against the stack's database: the local file, or the server's over SSH. */
async function q<T>(sql: string, ...params: unknown[]): Promise<T | undefined> {
  if (!REMOTE) {
    const d = new Database(DB, { readonly: true, fileMustExist: true });
    try {
      return d.prepare(sql).get(...params) as T | undefined;
    } finally {
      d.close();
    }
  }
  const [vm, zone, project, app] = REMOTE as [string, string, string, string];
  const script = `const D=require(${JSON.stringify(`${app}/node_modules/better-sqlite3`)});const d=new D(${JSON.stringify(`${app}/data/vowd.db`)},{readonly:true});process.stdout.write(JSON.stringify(d.prepare(${JSON.stringify(sql)}).get(...${JSON.stringify(params)})??null))`;
  const b64 = Buffer.from(script).toString("base64");
  for (let attempt = 1; ; attempt++) {
    try {
      const out = execFileSync("gcloud", ["compute", "ssh", vm, "--zone", zone, "--project", project, "--quiet", "--command", `echo ${b64} | base64 -d > /tmp/vowd-drill-q.js && sudo -u vowd node /tmp/vowd-drill-q.js; rm -f /tmp/vowd-drill-q.js`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 120_000 });
      return (JSON.parse(out.trim().split("\n").pop()!) ?? undefined) as T | undefined;
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }
}

/** The host: the one signed in in a saved profile (hosted sites), or a demo host (local stack). */
async function hostSession(): Promise<Host> {
  const host = new Host();
  if (!HOST_PROFILE) {
    await host.login(`recovery-host-${run}@example.org`);
    await host.req("POST", "/api/host/demo-node", {});
    return host;
  }
  const ctx = await chromium.launchPersistentContext(path.resolve(HOST_PROFILE), { channel: "chrome", headless: true });
  try {
    const cookie = (await ctx.cookies(BASE)).find((c) => c.name === "vowd_session");
    if (!cookie) throw new Error(`no host session in ${HOST_PROFILE}; sign in again`);
    host.cookie = `vowd_session=${cookie.value}`;
  } finally {
    await ctx.close();
  }
  const me = await host.req<{ csrfToken: string; mode: string | null; hubChannelReady: boolean }>("GET", "/api/host/me");
  host.csrf = me.csrfToken;
  check(me.mode === "host_node" && me.hubChannelReady, "the host's receiving node has a ready hub channel");
  return host;
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true }).catch(() => undefined);
}

async function reserve(page: Page, url: string, email: string): Promise<string> {
  await page.goto(url);
  await page.getByRole("heading", { level: 1 }).waitFor();
  await page.getByRole("button", { name: "Yes, I will" }).click({ timeout: 30_000 });
  await page.getByLabel("Name", { exact: true }).fill("Recovery Drill Guest");
  await page.getByLabel("Email").fill(email);
  await page.locator("form button[type=submit]").click();
  await page.waitForURL(/\/(hold|t)\//);
  return /\/(?:hold|t)\/([^/?#]+)/.exec(page.url())![1]!;
}

async function walletOf(email: string): Promise<{ id: string; node_pubkey: string; state: string; channel_id: string | null; ckb_address: string }> {
  return (await q<{ id: string; node_pubkey: string; state: string; channel_id: string | null; ckb_address: string }>(
    "SELECT n.id, n.node_pubkey, n.state, n.channel_id, n.ckb_address FROM guest_nodes n JOIN guests g ON g.id = n.guest_id WHERE g.email = ? ORDER BY n.created_at",
    email,
  ))!;
}

async function main(): Promise<void> {
  loadEnv();
  mkdirSync(OUT, { recursive: true });
  const host = await hostSession();
  const now = Date.now();
  const mk = async (title: string, startIn: number) => {
    const e = await createEvent(host, {
      title,
      startsAt: now + startIn,
      endsAt: now + startIn + 60 * MIN,
      timezone: "UTC",
      kind: "in_person",
      place: "Recovery drill",
      capacity: 10,
      bondCkb: BOND,
      costBasis: "Seats are limited",
      releaseCutoffAt: now + startIn - 10 * MIN,
      graceMinutes: 60,
    });
    // The guest's link: invite-only events (mainnet) carry their invite code in it.
    const full = await host.req<{ shareUrl?: string; event?: { shareUrl?: string } }>("GET", `/api/host/events/${e.id}`);
    return { ...e, url: full.shareUrl ?? full.event?.shareUrl ?? `${BASE}/e/${e.slug}` };
  };
  const ev1 = await mk(`Recovery drill A ${run}`, 30 * MIN);
  const ev2 = await mk(`Recovery drill B ${run}`, 60 * MIN);
  const ev3 = await mk(`Recovery drill C ${run}`, 10 * 60 * MIN);
  const door = await host.req<{ url: string }>("POST", `/api/host/events/${ev1.id}/door-links`, { label: "Door 1" });
  const doorToken = door.url.split("/door/")[1]!;
  const email = `recovery-${run}@example.org`;

  const profile = path.join(ROOT, ".fiber", "ui-profiles", `recovery-${run}`);
  rmSync(profile, { recursive: true, force: true });
  const context = await chromium.launchPersistentContext(profile, { channel: "chrome", headless: true, viewport: { width: 1280, height: 900 } });
  const page = context.pages()[0] ?? (await context.newPage());
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });

  try {
    // 1. A first-time guest holds a seat and is released at the door.
    const r1 = await reserve(page, ev1.url, email);
    await page.waitForURL(/\/t\//, { timeout: 480_000 });
    await page.getByText("Your seat is held").first().waitFor({ timeout: 60_000 });
    const before = await walletOf(email);
    summary.wallet = { nodePubkey: before.node_pubkey, address: before.ckb_address, channel: before.channel_id };
    log(`held; wallet ${before.node_pubkey.slice(0, 16)}... channel ${before.channel_id}`);
    const secret = await page.evaluate(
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
      r1,
    );
    const tk = (await (await fetch(`${BASE}/api/rsvps/${r1}`, { headers: { "x-vowd-rsvp-secret": secret } })).json()) as { ticketQr: string };
    const scan = (await (await fetch(`${BASE}/api/door/${doorToken}/scan`, { method: "POST", headers: { "content-type": "application/json", origin: new URL(BASE).origin }, body: JSON.stringify({ qr: tk.ticketQr }) })).json()) as { result: string };
    check(scan.result === "checked_in", "door scan checks the guest in");
    await page.getByText(/Released in [\d,]+ ms/).first().waitFor({ timeout: 60_000 });
    await shot(page, "01-released");

    // 2. The browser's site data is cleared; the passkey stays.
    await page.goto("about:blank");
    await cdp.send("Storage.clearDataForOrigin", { origin: new URL(BASE).origin, storageTypes: "all" });
    summary.clearedAt = new Date().toISOString();
    log("site data cleared");

    // 3. Booking again with the same email offers a restore; the same wallet comes back.
    await reserve(page, ev2.url, email);
    await page.getByRole("button", { name: "Restore my wallet" }).click({ timeout: 60_000 });
    await page.getByText("Your wallet is back").first().waitFor({ timeout: 300_000 });
    await shot(page, "02-wallet-back");
    const restored = await walletOf(email);
    check(restored.node_pubkey === before.node_pubkey, "the passkey rebuilt the same wallet (same node key)");
    check(restored.state === "closed", "the old channel was closed for recovery");
    const rec = await q<{ channel_id: string; close_requested_at: number }>("SELECT channel_id, close_requested_at FROM channel_recoveries WHERE guest_node_id = ?", restored.id);
    check(rec?.channel_id === before.channel_id, "Vowd's hub closed the guest's old channel");
    summary.closeRequestedAt = new Date(rec!.close_requested_at).toISOString();
    log(`same wallet back; old channel ${rec!.channel_id} closing on chain`);

    // 4. After Fiber's delay the watchtower settles the guest's share; the worker forwards it.
    const t0 = Date.now();
    let payout: { settle_tx_hash: string; payout_tx_hash: string; amount_shannons: string; state: string } | undefined;
    while (Date.now() - t0 < 9 * 60 * MIN) {
      payout = await q<NonNullable<typeof payout>>("SELECT settle_tx_hash, payout_tx_hash, amount_shannons, state FROM watchtower_payouts WHERE guest_node_id = ? AND state = 'confirmed'", restored.id);
      if (payout) break;
      if ((Date.now() - t0) % (30 * MIN) < 5 * MIN) log(`waiting for the watchtower settlement and payout (${Math.round((Date.now() - t0) / MIN)} min)`);
      await page.waitForTimeout(5 * MIN);
    }
    check(!!payout, "the watchtower settled the share and the worker forwarded it to the guest");
    summary.payout = { ...payout, afterCloseMin: Math.round((Date.now() - t0) / MIN) };
    log(`payout ${payout!.amount_shannons} shannons in ${payout!.payout_tx_hash}`);

    // 5. The guest holds a new seat with that money: a new channel, no new gift.
    const gifts = async () => (await q<{ n: number }>("SELECT COUNT(*) AS n FROM treasury_transfers WHERE guest_node_id = ?", restored.id))!.n;
    const giftsBefore = await gifts();
    await reserve(page, ev3.url, email);
    await page.waitForURL(/\/t\//, { timeout: 600_000 });
    await page.getByText("Your seat is held").first().waitFor({ timeout: 120_000 });
    await shot(page, "03-held-again");
    const after = await walletOf(email);
    const giftsAfter = await gifts();
    check(after.state === "ready" && after.channel_id !== null && after.channel_id !== before.channel_id, "a new channel opened with the returned money");
    check(giftsAfter === giftsBefore, "no second gift was needed");
    summary.newChannel = after.channel_id;
    log("RECOVERY DRILL PASS");
    summary.pass = true;
  } finally {
    if (!summary.pass) await shot(page, "99-failure");
    summary.finishedAt = new Date().toISOString();
    writeFileSync(`${OUT}/summary-${run}.json`, JSON.stringify(summary, null, 2));
    await context.close();
  }
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
