// Drives the /spike harness in a real Chrome with a persistent profile, so IndexedDB (the
// browser node's channel state) survives "closing the tab" and reopening it.
// Usage: npx tsx scripts/spikes/browser.ts <profile> <command> [args]
//   boot                 start node, connect to the hub, print node_info and peers
//   open-channel <ckb>   open a private channel to the hub and wait for ChannelReady
//   channels             list channels
//   pay <invoice> <tlc_expiry_limit_ms> [hop_hints_json]   send_payment, print result
//   payment <hash>       get_payment
//   balance              print the node's CKB address
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { KEYS_DIR, ROOT, loadEnv, rpc } from "../nodes/lib";
import { ASSETS, failsafeYamlValue, fnnWhitelistEntry, parseAmount } from "../../src/lib/shared/assets";

const HARNESS = process.env.SPIKE_URL ?? "http://localhost:41040/spike";
const CKB_RPC = process.env.CKB_RPC_URL ?? "https://testnet.ckbapp.dev/";

export interface SpikeKeys {
  fiberKeyHex: string;
  ckbKeyHex: string;
}

export function spikeKeys(profile: string): SpikeKeys {
  const file = path.join(KEYS_DIR, `spike-${profile}.json`);
  if (!existsSync(file)) {
    mkdirSync(KEYS_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ fiberKeyHex: randomBytes(32).toString("hex"), ckbKeyHex: randomBytes(32).toString("hex") }), { mode: 0o600 });
  }
  return JSON.parse(readFileSync(file, "utf8")) as SpikeKeys;
}

/** The hub a run uses: Vowd's local hub, or another one named by HUB_RPC_URL and HUB_PUBLIC_MULTIADDR (a stack's own nodes). */
export async function hubMultiaddr(): Promise<{ pubkey: string; addr: string }> {
  const port = process.env.HUB_RPC_URL ? Number(new URL(process.env.HUB_RPC_URL).port) : 41011;
  const ws = (process.env.HUB_PUBLIC_MULTIADDR ?? "/ip4/127.0.0.1/tcp/41010/ws").replace(/\/+$/, "");
  const info = await rpc<{ pubkey: string }>(port, "node_info");
  const { nodeIdToPeerId } = await import("@fiber-pay/sdk");
  return { pubkey: info.pubkey, addr: `${ws}/p2p/${await nodeIdToPeerId(info.pubkey)}` };
}

export async function openHarness(profile: string): Promise<{ ctx: BrowserContext; page: Page }> {
  const dir = path.join(ROOT, ".fiber", "spike-profiles", profile);
  mkdirSync(dir, { recursive: true });
  const ctx = await chromium.launchPersistentContext(dir, { channel: "chrome", headless: true });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  page.on("console", (m) => {
    if (m.type() === "error" || process.env.SPIKE_VERBOSE) console.log(`[browser:${m.type()}] ${m.text().slice(0, 300)}`);
  });
  await page.goto(HARNESS);
  await page.waitForFunction(() => window.vowdSpike?.ready === true, null, { timeout: 120_000 });
  return { ctx, page };
}

export async function startNode(page: Page, profile: string): Promise<unknown> {
  const keys = spikeKeys(profile);
  const hub = await hubMultiaddr();
  return page.evaluate(
    (o) => window.vowdSpike!.start(o),
    {
      prefix: `/spike-${profile}`,
      fiberKeyHex: keys.fiberKeyHex,
      ckbKeyHex: keys.ckbKeyHex,
      ckbRpcUrl: CKB_RPC,
      bootnode: hub.addr,
      // Like the guest wallet: Vowd's testnet stablecoin next to the RUSD entry fiber-js ships.
      udtWhitelist: [failsafeYamlValue(fnnWhitelistEntry(ASSETS.vusd, parseAmount(ASSETS.vusd, 1)))],
      ...(process.env.SPIKE_WATCHTOWER_URL ? { watchtowerUrl: process.env.SPIKE_WATCHTOWER_URL } : {}),
    },
  );
}

export async function call<T = unknown>(page: Page, method: string, params: unknown[] = []): Promise<T> {
  return page.evaluate(([m, p]) => window.vowdSpike!.call(m as string, p as unknown[]), [method, params] as const) as Promise<T>;
}

async function main(): Promise<void> {
  loadEnv();
  const [profile = "a", cmd = "boot", ...args] = process.argv.slice(2);
  const { ctx, page } = await openHarness(profile);
  try {
    console.log("crossOriginIsolated:", await page.evaluate(() => window.vowdSpike!.isolated));
    const t0 = Date.now();
    const info = (await startNode(page, profile)) as { pubkey: string };
    console.log(`node started in ${Date.now() - t0} ms, pubkey ${info.pubkey}`);
    const hub = await hubMultiaddr();
    if (cmd === "boot") {
      await call(page, "connect_peer", [{ address: hub.addr }]);
      await new Promise((r) => setTimeout(r, 3000));
      console.log("peers:", JSON.stringify(await call(page, "list_peers", [])).slice(0, 400));
    } else if (cmd === "open-channel") {
      await call(page, "connect_peer", [{ address: hub.addr }]);
      await new Promise((r) => setTimeout(r, 3000));
      const amount = BigInt(Math.round(Number(args[0] ?? 500) * 1e8));
      const t1 = Date.now();
      const res = await call(page, "open_channel", [{ pubkey: hub.pubkey, funding_amount: `0x${amount.toString(16)}`, public: false }]);
      console.log("open_channel:", JSON.stringify(res));
      for (let i = 0; i < 120; i++) {
        const { channels } = await call<{ channels: { state: unknown; channel_id: string; channel_outpoint: unknown }[] }>(page, "list_channels", [{ pubkey: hub.pubkey }]);
        const states = channels.map((c) => JSON.stringify(c.state));
        console.log(`t+${Math.round((Date.now() - t1) / 1000)}s`, states.join(" "));
        if (states.some((s) => s.includes('"ChannelReady"'))) {
          console.log("READY", JSON.stringify(channels.find((c) => JSON.stringify(c.state).includes('"ChannelReady"'))));
          break;
        }
        await new Promise((r) => setTimeout(r, 5000));
      }
    } else if (cmd === "channels") {
      await new Promise((r) => setTimeout(r, 4000));
      console.log(JSON.stringify(await call(page, "list_channels", [{}]), null, 1));
    } else if (cmd === "pay") {
      await new Promise((r) => setTimeout(r, 4000));
      const [invoice, limit, hints] = args;
      const params: Record<string, unknown> = { invoice, tlc_expiry_limit: `0x${Number(limit).toString(16)}` };
      if (hints) params.hop_hints = JSON.parse(hints);
      const dry = await call(page, "send_payment", [{ ...params, dry_run: true }]).catch((e: Error) => ({ dryRunError: e.message }));
      console.log("dry_run:", JSON.stringify(dry).slice(0, 600));
      const res = await call(page, "send_payment", [params]);
      console.log("send_payment:", JSON.stringify(res).slice(0, 800));
      await new Promise((r) => setTimeout(r, 4000));
    } else if (cmd === "payment") {
      for (let i = 0; i < Number(args[1] ?? 6); i++) {
        const p = await call<{ status: string }>(page, "get_payment", [{ payment_hash: args[0] }]).catch((e: Error) => ({ status: `error ${e.message}` }));
        console.log(`t+${i * 2}s get_payment:`, JSON.stringify(p).slice(0, 400));
        if (p.status === "Success" || p.status === "Failed") break;
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
    await page.evaluate(() => window.vowdSpike!.stop()).catch(() => undefined);
  } finally {
    await ctx.close();
  }
}

if (process.argv[1]?.endsWith("browser.ts")) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.stack : err);
    process.exit(1);
  });
}
