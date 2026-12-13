// The real browser wallet path, short of spending: passkey (CDP virtual authenticator with PRF)
// -> keys -> fiber-js node in the page -> CKB address -> wallet registration. The event is
// presented as a testnet event and the wallet endpoints are stubbed at "funding", so no channel
// is opened and nothing is paid. Run against a dev server:
//   REAL_HUB_MULTIADDR=/ip4/127.0.0.1/tcp/41010/ws/p2p/<peer id> npx tsx tests/client/guest-fiber.browser.ts <fixtures.json> [baseUrl]
import { mkdirSync, readFileSync } from "node:fs";
import { chromium, type Page, type Route } from "@playwright/test";
import type { GuestNodeDto, PublicEventDto, RegisterGuestNodeRequest } from "@/lib/shared/api";

const fx = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")) as { second: { slug: string } };
const BASE = process.argv[3] ?? "http://localhost:41045";
const HUB = process.env.REAL_HUB_MULTIADDR ?? "";
const OUT = "test-results/guest-ui";
mkdirSync(OUT, { recursive: true });

const problems: string[] = [];
const registered: RegisterGuestNodeRequest[] = [];

function node(state: GuestNodeDto["state"], body: RegisterGuestNodeRequest, polls: number): GuestNodeDto {
  return {
    id: "stub-node",
    state,
    nodePubkey: body.nodePubkey,
    ckbAddress: body.ckbAddress,
    giftShannons: "60000000000",
    fundingTxHash: polls > 1 ? "0x" + "5e".repeat(32) : null,
    fundedAt: null,
    channelId: null,
    readyAt: null,
    mockedFunding: true,
  };
}

async function stub(page: Page): Promise<void> {
  let polls = 0;
  await page.route(`**/api/events/${fx.second.slug}`, async (route: Route) => {
    const res = await route.fetch();
    const e = (await res.json()) as PublicEventDto;
    await route.fulfill({ response: res, json: { ...e, fiberMode: "testnet", hubMultiaddr: HUB || e.hubMultiaddr } });
  });
  await page.route("**/api/guest-nodes", async (route) => {
    const body = route.request().postDataJSON() as RegisterGuestNodeRequest;
    registered.push(body);
    await route.fulfill({ json: node("funding", body, 0) });
  });
  await page.route("**/api/guest-nodes/stub-node", async (route) => {
    polls++;
    await route.fulfill({ json: node("funding", registered.at(-1)!, polls) });
  });
}

async function main(): Promise<void> {
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(`console.error: ${m.text().slice(0, 300)}`);
  });
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message.slice(0, 300)}`));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
  });
  await stub(page);

  await page.goto(`${BASE}/e/${fx.second.slug}`);
  await page.getByRole("button", { name: "Yes, I will" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Katherine Johnson");
  await page.getByLabel("Email").fill(`kj-${Date.now().toString(36)}@example.test`);
  const started = Date.now();
  await page.locator("form button[type=submit]").click();
  await page.waitForURL(/\/hold\//);
  await page.getByText("Node key").first().waitFor({ timeout: 90_000 });
  const nodeUpMs = Date.now() - started;
  await page.getByText("Funding tx").first().waitFor({ timeout: 30_000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${OUT}/40-fiber-setup-funding.png`, fullPage: true });
  const isolated = await page.evaluate(() => window.crossOriginIsolated);
  const peers = await page.evaluate(() => localStorage.getItem("passkey_id_vowd-guest") !== null);

  // A hard reload loses the in-memory keys: the page asks before prompting again.
  await page.reload();
  await page.getByRole("button", { name: "Unlock and continue" }).waitFor({ timeout: 30_000 });
  await page.screenshot({ path: `${OUT}/41-fiber-unlock.png`, fullPage: true });
  await page.getByRole("button", { name: "Unlock and continue" }).click();
  await page.getByText("Node key").first().waitFor({ timeout: 90_000 });
  await page.waitForTimeout(500);

  const [first, second] = registered;
  console.log(
    JSON.stringify(
      {
        crossOriginIsolated: isolated,
        passkeyStored: peers,
        nodeUpMsFromReserveClick: nodeUpMs,
        registrations: registered.length,
        nodePubkey: first?.nodePubkey,
        ckbAddress: first?.ckbAddress,
        sameKeyAfterUnlock: !!first && !!second && first.nodePubkey === second.nodePubkey && first.ckbAddress === second.ckbAddress,
        problems,
      },
      null,
      2,
    ),
  );
  await context.close();
  await browser.close();
}

main().catch((err: unknown) => {
  console.error(err);
  console.log(JSON.stringify({ registered, problems }, null, 2));
  process.exit(1);
});
