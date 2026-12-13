// Runs the /check page under emulated phone profiles, to catch what can be caught without a device:
//   android: Chrome's engine with Pixel 7 emulation and a CDP virtual authenticator that supports PRF
//            (isolation, passkey PRF, node boot, hub connection, all end to end);
//   iphone:  WebKit (Safari's engine) with iPhone 15 emulation. Playwright cannot give WebKit a
//            passkey, so the passkey step is expected to fail here; isolation, the WASM Fiber node and
//            the hub WebSocket are real tests of the engine. Only a real iPhone answers the passkey.
//   CHECK_URL=https://vowd-rsvp.vercel.app/check npx tsx scripts/spikes/device-check.ts [android|iphone|desktop ...]
// On macOS 14 Playwright's WebKit is frozen at build 2251, which only Playwright 1.60 drives; run the
// iphone profile from a scratch install of playwright@1.60.0 there (newer macOS or Linux: any version).
// Screenshots: test-results/device-check/.
import { chromium, devices, webkit, type Browser, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";

const url = process.env.CHECK_URL ?? "http://localhost:41040/check";
const OUT = "test-results/device-check";
const wanted = process.argv.slice(2).length ? process.argv.slice(2) : ["android", "iphone"];

async function runCheck(page: Page, name: string): Promise<string> {
  const errors: string[] = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text().slice(0, 200)));
  page.on("pageerror", (e) => errors.push(`pageerror ${e.message.slice(0, 200)}`));
  await page.goto(url);
  await page.getByTestId("run-check").click();
  await page.getByTestId("summary").waitFor({ timeout: 120_000 });
  const summary = await page.getByTestId("summary").innerText();
  await page.screenshot({ path: `${OUT}/${name}.png`, fullPage: true });
  console.log(`${name}: ${summary}`);
  console.log(`${name}: console errors ${errors.length ? JSON.stringify(errors) : "none"}`);
  return summary;
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  for (const name of wanted) {
    let browser: Browser;
    if (name === "iphone") {
      browser = await webkit.launch();
      const ctx = await browser.newContext({ ...devices["iPhone 15"] });
      // Headless WebKit has no authenticator and its passkey prompt never settles; fail it at once so
      // the engine checks still run. The passkey step itself needs a real iPhone.
      // Passed as text: a function would be rewritten by tsx and fail in the page ("__name").
      await ctx.addInitScript({
        content: 'const refuse = () => Promise.reject(new DOMException("No authenticator in headless WebKit", "NotAllowedError")); Object.defineProperty(navigator, "credentials", { value: { create: refuse, get: refuse } });',
      });
      await runCheck(await ctx.newPage(), name);
    } else {
      browser = await chromium.launch({ channel: "chrome", headless: true });
      const ctx = await browser.newContext(name === "android" ? { ...devices["Pixel 7"] } : { viewport: { width: 1280, height: 900 } });
      const page = await ctx.newPage();
      const cdp = await ctx.newCDPSession(page);
      await cdp.send("WebAuthn.enable");
      await cdp.send("WebAuthn.addVirtualAuthenticator", {
        options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, hasPrf: true, automaticPresenceSimulation: true },
      });
      await runCheck(page, name);
    }
    await browser.close();
  }
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
