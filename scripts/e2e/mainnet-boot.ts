// Checks a mainnet Vowd site end to end up to the point real CKB is needed: the header switch, the
// mainnet banner and pages, invite-only reservations, and a real fiber-js browser node starting on
// CKB mainnet, unlocked by a passkey, connected to the mainnet hub and registered with Vowd.
// Needs no funds. With an unfunded treasury the flow stops at "Adding CKB from Vowd".
// On mainnet Vowd never holds a host's CKB: the demo node and fallback mode must be refused, and
// the host publishes only with its own receiving node. A host that has none yet gets one from
// E2E_NODE_RPC_URL and E2E_NODE_TOKEN (an invoice-only token), connected like any host's node;
// without one the script checks everything up to the draft event and says what it skipped.
//   E2E_BASE_URL=http://localhost:41097 npx tsx scripts/e2e/mainnet-boot.ts <listed host email>
import { chromium } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { BASE, Host, check, log } from "./testnet-journey";

const ok = (cond: unknown, what: string, detail = ""): void => check(cond, detail ? `${what} (${detail})` : what);

const OUT = "test-results/mainnet";
const MIN = 60_000;

async function main(): Promise<void> {
  const email = process.argv[2];
  if (!email) throw new Error("usage: mainnet-boot.ts <listed host email>");
  mkdirSync(OUT, { recursive: true });
  const cfg = (await (await fetch(`${BASE}/api/public-config`)).json()) as { fiberMode: string; inviteOnly: boolean; networks: { network: string; current: boolean }[] };
  ok(cfg.fiberMode === "mainnet" && cfg.inviteOnly, "the site runs on mainnet and is invite only");

  const outsider = new Host();
  await outsider.req("POST", "/api/host/login", { email: "not-listed@example.org" });
  const host = new Host();
  await host.login(email);
  log("listed host signed in");
  for (const path of ["/api/host/fallback", "/api/host/demo-node"]) {
    const refused = await host.req("POST", path, {}).then(
      () => "accepted",
      (err: unknown) => String(err instanceof Error ? err.message : err),
    );
    ok(/-> 409 .*connect_node_required/.test(refused), `${path} is refused on mainnet (Vowd never holds a host's CKB)`, refused.slice(0, 160));
  }
  const nodeReady = await receivingNode(host);
  const now = Date.now();
  const ev = await host.req<{ id: string; slug: string } | { event: { id: string; slug: string } }>("POST", "/api/host/events", {
    title: "Mainnet boot check",
    startsAt: now + 90 * MIN,
    endsAt: now + 120 * MIN,
    timezone: "UTC",
    kind: "in_person",
    place: "Boot check room",
    capacity: 5,
    bondCkb: 10,
    releaseCutoffAt: now + 60 * MIN,
    graceMinutes: 30,
  }).then((r) => ("event" in r ? r.event : r));
  const detail = await host.req<{ shareUrl: string }>("GET", `/api/host/events/${ev.id}`).catch(() => null);
  const share = detail && "shareUrl" in detail ? detail.shareUrl : (await host.req<{ shareUrl: string }[]>("GET", "/api/host/events")).find((e) => e.shareUrl.includes(ev.slug))!.shareUrl;
  ok(/\?invite=[A-Za-z0-9_-]{16}$/.test(share), "the host's share link carries the invite code", share.replace(/invite=.*/, "invite=..."));
  const invite = new URL(share).searchParams.get("invite")!;
  const tooBig = await fetch(`${BASE}/api/host/events`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: host.cookie, "x-csrf-token": host.csrf, origin: new URL(BASE).origin },
    body: JSON.stringify({ title: "Too big", startsAt: now + 90 * MIN, endsAt: now + 120 * MIN, timezone: "UTC", kind: "in_person", place: "Room", capacity: 5, bondCkb: 500, releaseCutoffAt: now + 60 * MIN, graceMinutes: 30 }),
  });
  ok(tooBig.status === 400, "a bond above the mainnet cap is refused", String(tooBig.status));
  if (nodeReady) {
    await host.req("POST", `/api/host/events/${ev.id}/publish`, {});
    log("event published on the host's own receiving node");
  } else {
    const refused = await host.req("POST", `/api/host/events/${ev.id}/publish`, {}).then(
      () => "accepted",
      (err: unknown) => String(err instanceof Error ? err.message : err),
    );
    ok(/-> 409 /.test(refused), "publishing without a receiving node is refused", refused.slice(0, 160));
  }

  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });

  await page.goto(`${BASE}/`);
  await page.getByText("MAINNET DEMO.").waitFor();
  ok(await page.getByRole("group", { name: "Network" }).isVisible(), "header shows the network switch");
  await page.screenshot({ path: `${OUT}/home-1280.png`, fullPage: true });
  await page.goto(`${BASE}/how-it-runs`);
  await page.getByRole("heading", { name: "How Vowd runs on mainnet" }).waitFor();
  await page.screenshot({ path: `${OUT}/how-it-runs-1280.png`, fullPage: true });

  if (!nodeReady) {
    log("SKIPPED: the invite page, reservation and wallet checks need a published event, which needs a receiving node.");
    log("Connect one in the host console, or set E2E_NODE_RPC_URL and E2E_NODE_TOKEN, and run again.");
    writeFileSync(`${OUT}/boot-summary.json`, JSON.stringify({ at: new Date().toISOString(), errors, skipped: "no receiving node" }, null, 2));
    ok(errors.filter((e) => !/Failed to load resource/.test(e)).length === 0, "no console errors", errors.join(" | ").slice(0, 300));
    await browser.close();
    return;
  }

  await page.goto(`${BASE}/e/${ev.slug}`);
  await page.getByText("This event is invite only").waitFor();
  await page.screenshot({ path: `${OUT}/event-no-invite-1280.png`, fullPage: true });
  ok(true, "without the invite link the page explains it is invite only");

  await page.goto(`${BASE}/e/${ev.slug}?invite=${invite}`);
  await page.getByLabel(/name/i).first().fill("Boot Check");
  await page.getByLabel(/email/i).first().fill(`mainnet-boot-${Date.now()}@example.org`);
  await page.getByRole("button", { name: /^yes/i }).first().click();
  await page.screenshot({ path: `${OUT}/event-invite-1280.png`, fullPage: true });
  await page.getByRole("button", { name: /Reserve with/ }).click();
  await page.waitForURL(/\/hold\//, { timeout: 30_000 });
  log("reserved with the invite; hold page open");
  const started = Date.now();
  // The wallet starts on mainnet, connects to the hub, registers, then waits for the sponsored CKB.
  await page.getByText(/Adding CKB from Vowd/).waitFor({ timeout: 120_000 });
  const node = await page.waitForFunction(() => document.body.innerText.match(/(Sending|arrived|could not send|budget|limit)[^\n]*/i)?.[0] ?? null, undefined, { timeout: 120_000 });
  log(`wallet step reached after ${Math.round((Date.now() - started) / 1000)} s: ${await node.jsonValue()}`);
  await page.screenshot({ path: `${OUT}/hold-funding-1280.png`, fullPage: true });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.screenshot({ path: `${OUT}/hold-funding-375.png`, fullPage: true });
  const reg = await fetch(`${BASE}/api/health`).then((r) => r.json());
  writeFileSync(`${OUT}/boot-summary.json`, JSON.stringify({ at: new Date().toISOString(), errors, health: reg }, null, 2));
  ok(errors.filter((e) => !/Failed to load resource/.test(e)).length === 0, "no console errors", errors.join(" | ").slice(0, 300));
  await browser.close();
}

/**
 * True when the host has its own receiving node with a ready hub channel. Connects the node from
 * E2E_NODE_RPC_URL and E2E_NODE_TOKEN when the host has none yet, then waits up to 10 minutes for
 * the hub channel.
 */
async function receivingNode(host: Host): Promise<boolean> {
  type Me = { mode: string | null; hubChannelReady: boolean; isDemoNode?: boolean };
  let me = await host.req<Me>("GET", "/api/host/me");
  if (me.mode !== "host_node") {
    const rpcUrl = process.env.E2E_NODE_RPC_URL;
    const token = process.env.E2E_NODE_TOKEN;
    if (!rpcUrl || !token) {
      log("the host has no receiving node and E2E_NODE_RPC_URL / E2E_NODE_TOKEN are not set");
      return false;
    }
    const res = await host.req<{ ok: boolean; error?: string }>("POST", "/api/host/node", { rpcUrl, token });
    ok(res.ok, "the host's own receiving node passes the connection test", res.error ?? "");
    me = await host.req<Me>("GET", "/api/host/me");
  }
  ok(me.mode === "host_node" && !me.isDemoNode, "the host receives on its own node");
  for (let i = 0; i < 60 && !me.hubChannelReady; i++) {
    await new Promise((r) => setTimeout(r, 10_000));
    me = await host.req<Me>("GET", "/api/host/me");
  }
  if (!me.hubChannelReady) log("the hub channel to the host's node is not ready yet");
  return me.hubChannelReady;
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
});
