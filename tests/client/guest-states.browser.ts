// Error and slow-path screens that a happy run never reaches, each in its own browser profile:
// passkey without PRF, no wallet for a held ticket, wallet not on testnet, setup timeout, and the
// 60 s / 120 s securing messages (fake clock). Stubs are labelled per scenario below.
//   npx tsx tests/client/guest-states.browser.ts <fixtures.json> [baseUrl]
import { mkdirSync, readFileSync } from "node:fs";
import { chromium, type Browser, type Page } from "@playwright/test";
import type { GuestNodeDto, LockResponse, PublicEventDto, RegisterGuestNodeRequest } from "@/lib/shared/api";

interface Fx {
  meetup: { slug: string };
  second: { slug: string };
  full: { slug: string };
  online: { slug: string };
}
const fx = JSON.parse(readFileSync(process.argv[2] ?? "", "utf8")) as Fx;
const BASE = process.argv[3] ?? "http://localhost:41045";
const OUT = "test-results/guest-ui";
const RUN = Date.now().toString(36);
mkdirSync(OUT, { recursive: true });
const problems: string[] = [];
const done: string[] = [];

async function open(browser: Browser, tag: string, width = 1280): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width, height: 900 } });
  const page = await ctx.newPage();
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") problems.push(`[${tag}] console.${m.type()}: ${m.text().slice(0, 200)}`);
  });
  page.on("pageerror", (e) => problems.push(`[${tag}] pageerror: ${e.message.slice(0, 200)}`));
  return page;
}

async function reserve(page: Page, slug: string, who: string): Promise<void> {
  await page.goto(`${BASE}/e/${slug}`);
  await page.getByRole("button", { name: "Yes, I will" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Mary Jackson");
  await page.getByLabel("Email").fill(`${who}-${RUN}@example.test`);
  await page.locator("form button[type=submit]").click();
}

async function shot(page: Page, name: string): Promise<void> {
  await page.waitForTimeout(300);
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });
  done.push(name);
}

function stubNode(body: RegisterGuestNodeRequest): GuestNodeDto {
  return {
    id: "stub-node",
    state: "funding",
    nodePubkey: body.nodePubkey,
    ckbAddress: body.ckbAddress,
    giftShannons: "60000000000",
    fundingTxHash: null,
    fundedAt: null,
    channelId: null,
    readyAt: null,
    mockedFunding: true,
  };
}

async function main(): Promise<void> {
  const browser = await chromium.launch({ channel: "chrome", headless: true });

  // 1. Passkey without PRF (stub: the event is presented as a testnet event).
  {
    const page = await open(browser, "no-prf");
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: false, automaticPresenceSimulation: true },
    });
    await page.route(`**/api/events/${fx.meetup.slug}`, async (route) => {
      const res = await route.fetch();
      const e = (await res.json()) as PublicEventDto;
      await route.fulfill({ response: res, json: { ...e, fiberMode: "testnet" } });
    });
    await reserve(page, fx.meetup.slug, "noprf");
    await page.getByText("This browser can't run the wallet").first().waitFor({ timeout: 60_000 });
    await page.getByRole("button", { name: "Use a password instead" }).click();
    await shot(page, "23-unsupported-prf-password");
    await page.context().close();
  }

  // 2. Wallet not on testnet (stub: the lock plan carries a non-testnet invoice).
  {
    const page = await open(browser, "wrong-net");
    await page.route("**/api/rsvps/*/lock", async (route) => {
      const res = await route.fetch();
      const body = (await res.json()) as LockResponse;
      if (body.status === "ready") {
        const invoice = "fibb" + body.plan.invoice.slice(4);
        await route.fulfill({ response: res, json: { ...body, plan: { ...body.plan, invoice, sendPayment: { ...body.plan.sendPayment, invoice } } } });
      } else await route.fulfill({ response: res });
    });
    await reserve(page, fx.second.slug, "wrongnet");
    await page.getByText("This wallet is not on testnet").first().waitFor({ timeout: 30_000 });
    await shot(page, "24-not-on-testnet");
    await page.context().close();
  }

  // 3. Setup timeout (stub: funding never completes; fake clock jumps 5 minutes).
  {
    const page = await open(browser, "timeout");
    await page.clock.install();
    await page.route("**/api/guest-nodes", async (route) => route.fulfill({ json: stubNode(route.request().postDataJSON() as RegisterGuestNodeRequest) }));
    let last: RegisterGuestNodeRequest = { rsvpId: "", nodePubkey: "", ckbAddress: "" };
    page.on("request", (r) => {
      if (r.url().endsWith("/api/guest-nodes") && r.method() === "POST") last = r.postDataJSON() as RegisterGuestNodeRequest;
    });
    await page.route("**/api/guest-nodes/stub-node", async (route) => route.fulfill({ json: stubNode(last) }));
    await reserve(page, fx.meetup.slug, "timeout");
    await page
      .getByText(/Sending 600 CKB|test CKB in its channel/)
      .first()
      .waitFor({ timeout: 30_000 })
      .catch(async (err: unknown) => {
        await page.screenshot({ path: `${OUT}/failure-timeout.png`, fullPage: true });
        console.log("url", page.url());
        throw err;
      });
    await page.clock.fastForward("05:05");
    await page.getByText("Setup took too long").first().waitFor({ timeout: 30_000 });
    await shot(page, "25-setup-timeout");
    await page.context().close();
  }

  // 4. Still securing (60 s) and Try again (120 s) (stub: lock-sent is swallowed, so the server
  // never looks at the receiver; fake clock).
  {
    const page = await open(browser, "securing");
    await page.clock.install();
    await page.route("**/api/rsvps/*/lock-sent", async (route) => route.fulfill({ status: 200, contentType: "application/json", body: "null" }));
    await reserve(page, fx.online.slug, "securing");
    await page.getByText("Waiting for the receiving node to confirm.").first().waitFor({ timeout: 30_000 });
    await page.clock.fastForward("01:02");
    await page.getByText("Still securing your seat").first().waitFor({ timeout: 10_000 });
    await shot(page, "26-still-securing");
    await page.clock.fastForward("01:00");
    await page.getByRole("button", { name: "Try again" }).waitFor({ timeout: 10_000 });
    await shot(page, "27-try-again");
    await page.context().close();
  }

  // 5. No wallet for a held ticket: this browser's simulated wallet is forgotten, then reload.
  {
    const page = await open(browser, "no-wallet");
    await reserve(page, fx.second.slug, "nowallet");
    await page.waitForURL(/\/t\//, { timeout: 30_000 });
    await page.getByText("Your seat is held").first().waitFor();
    await page.evaluate(() => localStorage.removeItem("vowd-sim-payer"));
    await page.reload();
    await page.getByText("This browser has no wallet for this ticket").first().waitFor({ timeout: 20_000 });
    await shot(page, "28-no-wallet-for-ticket");
    await page.context().close();
  }

  await browser.close();
  console.log(JSON.stringify({ done, problems }, null, 2));
}

main().catch((err: unknown) => {
  console.error(err);
  console.log(JSON.stringify({ done, problems }, null, 2));
  process.exit(1);
});
