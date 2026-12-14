// Stablecoin spike on testnet: a stablecoin (UDT) hold routed guest browser node -> hub-usd ->
// receiver-usd, released (cancel) and kept (settle), with the guest online and offline.
// Needs scripts/nodes/usd-nodes.ts running and the spike harness (VOWD_SPIKES=1) on SPIKE_URL.
//
//   npx tsx scripts/spikes/stablecoin.ts channel-hub [amount]                 hub-usd -> receiver-usd UDT channel
//   npx tsx scripts/spikes/stablecoin.ts guest <profile> [channel amount]      gift, then guest -> hub-usd UDT channel
//   npx tsx scripts/spikes/stablecoin.ts hold <profile> cancel|settle [--offline] [amount]
//   npx tsx scripts/spikes/stablecoin.ts state <profile>                      channel balances on both sides
// --asset rusd|vusd (default vusd).
import { ccc } from "@ckb-ccc/core";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import { createTreasury, udtBalanceOf } from "../../src/lib/server/ckb/treasury";
import { ASSETS, failsafeYamlValue, fnnWhitelistEntry, formatAmount, parseAmount, udtTypeScript, type AssetInfo } from "../../src/lib/shared/assets";
import { CKB_RPC_URL, FIBER_DIR, HUB_TLC_EXPIRY_DELTA_MS, KEYS_DIR, ckb, fmtCkb, hex, loadEnv } from "../nodes/lib";
import { USD_NODES, usdRpc } from "../nodes/usd-nodes";
import { call, openHarness, spikeKeys } from "./browser";

const t0 = Date.now();
const log = (s: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Channel {
  channel_id: string;
  pubkey: string;
  state: string | { state_name: string };
  local_balance: string;
  remote_balance: string;
  offered_tlc_balance: string;
  received_tlc_balance: string;
  funding_udt_type_script?: unknown;
  channel_outpoint?: string | null;
  pending_tlcs?: { status: unknown; payment_hash: string; expiry: string; amount: string }[];
  created_at?: string;
}
const st = (c: Channel) => (typeof c.state === "string" ? c.state : c.state.state_name);
const isUdt = (c: Channel, asset: AssetInfo) => JSON.stringify(c.funding_udt_type_script ?? null).toLowerCase().includes(asset.udt!.script.args.slice(2, 20));
const live = (c: Channel) => (c.pending_tlcs ?? []).filter((t) => !/Remove/.test(JSON.stringify(t.status)));

function assetArg(): AssetInfo {
  const i = process.argv.indexOf("--asset");
  return ASSETS[i > 0 && process.argv[i + 1] === "rusd" ? "rusd" : "vusd"];
}

async function peerAddr(name: keyof typeof USD_NODES, ws = false): Promise<{ pubkey: string; addr: string }> {
  const info = await usdRpc<{ pubkey: string }>(name, "node_info");
  const { nodeIdToPeerId } = await import("@fiber-pay/sdk");
  return { pubkey: info.pubkey, addr: `/ip4/127.0.0.1/tcp/${USD_NODES[name].p2pPort}${ws ? "/ws" : ""}/p2p/${await nodeIdToPeerId(info.pubkey)}` };
}

async function onchain(address: string, asset: AssetInfo): Promise<string> {
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
  const { script } = await ccc.Address.fromString(address, client);
  return `${fmtCkb(await client.getBalanceSingle(script))} + ${formatAmount(asset, await udtBalanceOf(client, script, asset.udt!))}`;
}
const nodeAddress = (n: string) => readFileSync(path.join(FIBER_DIR, n, "address.txt"), "utf8").trim();

async function channelHub(asset: AssetInfo, amount: string): Promise<void> {
  const recv = await peerAddr("receiver-usd");
  log(`hub-usd on chain before: ${await onchain(nodeAddress("hub-usd"), asset)}; receiver-usd: ${await onchain(nodeAddress("receiver-usd"), asset)}`);
  await usdRpc("hub-usd", "connect_peer", [{ address: recv.addr }]).catch((e: Error) => log(`connect_peer: ${e.message}`));
  await sleep(2000);
  const before = new Set((await usdRpc<{ channels: Channel[] }>("hub-usd", "list_channels", [{ pubkey: recv.pubkey }])).channels.map((c) => c.channel_id));
  const res = await usdRpc("hub-usd", "open_channel", [
    {
      pubkey: recv.pubkey,
      funding_amount: hex(parseAmount(asset, amount)),
      public: false,
      funding_udt_type_script: udtTypeScript(asset),
      tlc_fee_proportional_millionths: "0x0",
      tlc_expiry_delta: hex(HUB_TLC_EXPIRY_DELTA_MS),
    },
  ]);
  log(`open_channel ${formatAmount(asset, parseAmount(asset, amount))}: ${JSON.stringify(res)}`);
  for (let i = 0; i < 120; i++) {
    const chans = (await usdRpc<{ channels: Channel[] }>("hub-usd", "list_channels", [{ pubkey: recv.pubkey }])).channels.filter((c) => !before.has(c.channel_id));
    const c = chans[0];
    if (c && i % 3 === 0) log(`state ${st(c)}`);
    if (c && st(c) === "ChannelReady") {
      log(`READY ${c.channel_id} outpoint ${c.channel_outpoint} local ${formatAmount(asset, BigInt(c.local_balance))} remote ${formatAmount(asset, BigInt(c.remote_balance))} udt ${JSON.stringify(c.funding_udt_type_script)}`);
      await sleep(20_000);
      log(`hub-usd on chain after: ${await onchain(nodeAddress("hub-usd"), asset)}; receiver-usd: ${await onchain(nodeAddress("receiver-usd"), asset)}`);
      return;
    }
    await sleep(5000);
  }
  throw new Error("not ready after 10 min");
}

async function guestAddress(profile: string): Promise<string> {
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
  return new ccc.SignerCkbPrivateKey(client, `0x${spikeKeys(profile).ckbKeyHex}`).getRecommendedAddress();
}

async function bootGuest(profile: string, asset: AssetInfo): Promise<{ page: Page; close: () => Promise<void>; hub: { pubkey: string; addr: string } }> {
  const h = await openHarness(profile);
  const hub = await peerAddr("hub-usd", true);
  const keys = spikeKeys(profile);
  const tStart = Date.now();
  await h.page.evaluate((o) => window.vowdSpike!.start(o), {
    prefix: `/spike-${profile}`,
    fiberKeyHex: keys.fiberKeyHex,
    ckbKeyHex: keys.ckbKeyHex,
    ckbRpcUrl: CKB_RPC_URL,
    bootnode: hub.addr,
    // fiber-js ships RUSD already; Vowd's stand-in is appended.
    logLevel: (process.env.SPIKE_LOG as "debug" | "info" | undefined) ?? "info",
    udtWhitelist: asset.id === "rusd" ? [] : [failsafeYamlValue(fnnWhitelistEntry(asset, parseAmount(asset, 1)))],
  });
  log(`${profile}: node started in ${Date.now() - tStart} ms`);
  await call(h.page, "connect_peer", [{ address: hub.addr }]).catch(() => undefined);
  for (let i = 0; i < 20; i++) {
    const peers = await call<{ peers: { pubkey: string }[] }>(h.page, "list_peers", []);
    if (peers.peers.some((p) => p.pubkey === hub.pubkey)) break;
    await sleep(500);
  }
  return {
    page: h.page,
    hub,
    close: async () => {
      await h.page.evaluate(() => window.vowdSpike!.stop()).catch(() => undefined);
      await h.ctx.close();
    },
  };
}

async function guestChannels(page: Page, hubPubkey: string): Promise<Channel[]> {
  return (await call<{ channels: Channel[] }>(page, "list_channels", [{ pubkey: hubPubkey }])).channels;
}

async function guest(profile: string, asset: AssetInfo, amount: string): Promise<void> {
  const address = await guestAddress(profile);
  log(`${profile}: address ${address}; on chain ${await onchain(address, asset)}`);
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
  const { script } = await ccc.Address.fromString(address, client);
  if ((await udtBalanceOf(client, script, asset.udt!)) === 0n) {
    const treasury = createTreasury({ keyFile: path.join(KEYS_DIR, "treasury.key"), ckbRpcUrl: CKB_RPC_URL });
    const tx = await treasury.sendGift(address, ckb(Number(process.env.GIFT_CKB ?? 500)), { udt: asset.udt!, amount: parseAmount(asset, process.env.GIFT_UDT ?? "50") });
    log(`${profile}: gift sent ${tx}`);
    for (let i = 0; i < 60; i++) {
      if ((await treasury.txStatus(tx)) === "committed") break;
      await sleep(5000);
    }
    log(`${profile}: gift committed; on chain ${await onchain(address, asset)}`);
  }
  const g = await bootGuest(profile, asset);
  try {
    let ch = (await guestChannels(g.page, g.hub.pubkey)).find((c) => isUdt(c, asset) && st(c) === "ChannelReady");
    if (!ch) {
      const tOpen = Date.now();
      let res: unknown;
      for (let attempt = 1; ; attempt++) {
        try {
          res = await call(g.page, "open_channel", [{ pubkey: g.hub.pubkey, funding_amount: hex(parseAmount(asset, amount)), public: false, funding_udt_type_script: udtTypeScript(asset) }]);
          break;
        } catch (e) {
          log(`open_channel attempt ${attempt}: ${(e as Error).message}`);
          if (attempt >= 6) throw e;
          await sleep(5000);
        }
      }
      log(`${profile}: open_channel ${formatAmount(asset, parseAmount(asset, amount))}: ${JSON.stringify(res)}`);
      for (let i = 0; i < 200; i++) {
        const cs = await guestChannels(g.page, g.hub.pubkey);
        ch = cs.find((c) => isUdt(c, asset) && st(c) === "ChannelReady");
        if (i % 4 === 0) log(`states ${cs.map((c) => `${st(c)}${isUdt(c, asset) ? "(udt)" : "(ckb)"}`).join(" ")}`);
        if (ch) break;
        await sleep(3000);
      }
      if (!ch) throw new Error("guest channel not ready");
      log(`${profile}: channel READY after ${Math.round((Date.now() - tOpen) / 1000)} s: ${ch.channel_id} local ${formatAmount(asset, BigInt(ch.local_balance))} remote ${formatAmount(asset, BigInt(ch.remote_balance))}`);
    } else {
      log(`${profile}: channel already ready ${ch.channel_id} local ${formatAmount(asset, BigInt(ch.local_balance))}`);
    }
    await sleep(15_000);
    log(`${profile}: on chain after: ${await onchain(address, asset)}; hub-usd ${await onchain(nodeAddress("hub-usd"), asset)}`);
  } finally {
    await g.close();
  }
}

async function hubToReceiver(asset: AssetInfo): Promise<Channel> {
  const recv = await usdRpc<{ pubkey: string }>("receiver-usd", "node_info");
  const chans = (await usdRpc<{ channels: Channel[] }>("hub-usd", "list_channels", [{ pubkey: recv.pubkey }])).channels;
  const c = chans.find((x) => isUdt(x, asset) && st(x) === "ChannelReady");
  if (!c) throw new Error("no ready hub-usd -> receiver-usd channel for this asset");
  return c;
}

async function guestState(page: Page, hubPubkey: string, asset: AssetInfo): Promise<string> {
  const c = (await guestChannels(page, hubPubkey)).find((x) => isUdt(x, asset) && st(x) === "ChannelReady");
  if (!c) return "no channel";
  return `local ${formatAmount(asset, BigInt(c.local_balance))} offered ${formatAmount(asset, BigInt(c.offered_tlc_balance))} remote ${formatAmount(asset, BigInt(c.remote_balance))} live ${live(c).length}`;
}

async function hold(profile: string, asset: AssetInfo, action: "cancel" | "settle", offline: boolean, amount: string): Promise<void> {
  const preimage = `0x${randomBytes(32).toString("hex")}`;
  const paymentHash = `0x${createHash("sha256").update(Buffer.from(preimage.slice(2), "hex")).digest("hex")}`;
  const finalDelta = 160 * 60_000;
  const hubChan = await hubToReceiver(asset);
  const inv = await usdRpc<{ invoice_address: string }>("receiver-usd", "new_invoice", [
    {
      amount: hex(parseAmount(asset, amount)),
      currency: "Fibt",
      description: "vowd stablecoin spike",
      payment_hash: paymentHash,
      hash_algorithm: "sha256",
      expiry: hex(3600),
      final_expiry_delta: hex(finalDelta),
      udt_type_script: udtTypeScript(asset),
      allow_trampoline_routing: true,
    },
  ]);
  log(`invoice on receiver-usd ${formatAmount(asset, parseAmount(asset, amount))}: ${inv.invoice_address.slice(0, 40)}...`);
  const g = await bootGuest(profile, asset);
  let closed = false;
  try {
    await sleep(3000);
    log(`guest before: ${await guestState(g.page, g.hub.pubkey, asset)}; hub->receiver local ${formatAmount(asset, BigInt(hubChan.local_balance))}`);
    const params = {
      invoice: inv.invoice_address,
      tlc_expiry_limit: hex(finalDelta + 2 * HUB_TLC_EXPIRY_DELTA_MS + 10 * 60_000),
      hop_hints: [{ pubkey: g.hub.pubkey, channel_outpoint: hubChan.channel_outpoint, fee_rate: "0x0", tlc_expiry_delta: hex(HUB_TLC_EXPIRY_DELTA_MS) }],
    };
    const dry = await call(g.page, "send_payment", [{ ...params, dry_run: true }]).catch((e: Error) => ({ error: e.message }));
    log(`dry_run: ${JSON.stringify(dry).slice(0, 300)}`);
    const tSend = Date.now();
    const sent = await call<{ status: string }>(g.page, "send_payment", [params]);
    log(`send_payment: ${JSON.stringify(sent).slice(0, 200)}`);
    for (let i = 0; i < 120; i++) {
      const s = await usdRpc<{ status: string }>("receiver-usd", "get_invoice", [{ payment_hash: paymentHash }]);
      if (s.status === "Received") {
        log(`receiver-usd invoice Received ${Date.now() - tSend} ms after send_payment`);
        break;
      }
      if (i === 119) throw new Error(`invoice still ${s.status}`);
      await sleep(250);
    }
    const hubSide = (await usdRpc<{ channels: Channel[] }>("hub-usd", "list_channels", [{}])).channels.flatMap((c) => live(c).map((t) => ({ c, t }))).filter((x) => x.t.payment_hash === paymentHash);
    for (const { c, t } of hubSide) log(`hub-usd TLC on ${isUdt(c, asset) ? "UDT" : "CKB"} channel ${c.channel_id.slice(0, 10)} ${JSON.stringify(t.status)} amount ${formatAmount(asset, BigInt(t.amount))} expiry +${Math.round((Number(BigInt(t.expiry)) - tSend) / 60000)} min`);
    log(`guest while held: ${await guestState(g.page, g.hub.pubkey, asset)}`);
    if (offline) {
      await g.close();
      closed = true;
      log("guest browser closed (offline)");
    }
    const tAct = Date.now();
    if (action === "cancel") {
      const r = await usdRpc<{ status: string }>("receiver-usd", "cancel_invoice", [{ payment_hash: paymentHash }]);
      log(`cancel_invoice -> ${r.status} in ${Date.now() - tAct} ms`);
    } else {
      await usdRpc("receiver-usd", "settle_invoice", [{ payment_hash: paymentHash, payment_preimage: preimage }]);
      const r = await usdRpc<{ status: string }>("receiver-usd", "get_invoice", [{ payment_hash: paymentHash }]);
      log(`settle_invoice in ${Date.now() - tAct} ms; invoice ${r.status}`);
    }
    let page = g.page;
    let reopen: Awaited<ReturnType<typeof bootGuest>> | null = null;
    if (offline) {
      await sleep(10_000);
      reopen = await bootGuest(profile, asset);
      page = reopen.page;
      log("guest reopened");
    }
    const tWatch = Date.now();
    for (let i = 0; i < 240; i++) {
      const p = await call<{ status: string; failed_error?: string }>(page, "get_payment", [{ payment_hash: paymentHash }]).catch((e: Error) => ({ status: `error ${e.message}`, failed_error: undefined }));
      if (p.status === "Success" || p.status === "Failed") {
        log(`guest payment ${p.status}${p.failed_error ? ` (${p.failed_error})` : ""} ${Date.now() - tWatch} ms after ${offline ? "reopen" : action}`);
        break;
      }
      await sleep(250);
    }
    await sleep(3000);
    log(`guest after: ${await guestState(page, reopen?.hub.pubkey ?? g.hub.pubkey, asset)}`);
    const hc = await hubToReceiver(asset);
    log(`hub->receiver after: local ${formatAmount(asset, BigInt(hc.local_balance))} remote ${formatAmount(asset, BigInt(hc.remote_balance))} live ${live(hc).length}`);
    const inv2 = await usdRpc<{ status: string }>("receiver-usd", "get_invoice", [{ payment_hash: paymentHash }]);
    log(`receiver-usd invoice ${inv2.status}`);
    if (reopen) await reopen.close();
  } finally {
    if (!closed) await g.close();
  }
}

/** Dry runs only: an invoice on hub-usd (direct) and on receiver-usd (with and without the hint). */
async function dry(profile: string, asset: AssetInfo): Promise<void> {
  const g = await bootGuest(profile, asset);
  try {
    await sleep(3000);
    const mk = async (node: "hub-usd" | "receiver-usd", trampoline: boolean) =>
      (await usdRpc<{ invoice_address: string }>(node, "new_invoice", [{ amount: hex(parseAmount(asset, 1)), currency: "Fibt", description: "dry", payment_preimage: `0x${randomBytes(32).toString("hex")}`, hash_algorithm: "sha256", expiry: hex(600), final_expiry_delta: hex(160 * 60_000), udt_type_script: udtTypeScript(asset), ...(trampoline ? { allow_trampoline_routing: true } : {}) }])).invoice_address;
    const limit = hex(160 * 60_000 + 2 * HUB_TLC_EXPIRY_DELTA_MS + 10 * 60_000);
    const hubChan = await hubToReceiver(asset);
    const hint = [{ pubkey: g.hub.pubkey, channel_outpoint: hubChan.channel_outpoint, fee_rate: "0x0", tlc_expiry_delta: hex(HUB_TLC_EXPIRY_DELTA_MS) }];
    const tries: [string, Record<string, unknown>][] = [
      ["hub-usd direct", { invoice: await mk("hub-usd", false), tlc_expiry_limit: limit }],
      ["receiver hint", { invoice: await mk("receiver-usd", true), tlc_expiry_limit: limit, hop_hints: hint }],
      ["receiver hint + explicit udt", { invoice: await mk("receiver-usd", true), tlc_expiry_limit: limit, hop_hints: hint, udt_type_script: udtTypeScript(asset) }],
    ];
    for (const [name, p] of tries) {
      const r = await call(g.page, "send_payment", [{ ...p, dry_run: true }]).then((x) => JSON.stringify(x).slice(0, 200), (e: Error) => `ERROR ${e.message.slice(0, 160)}`);
      log(`${name}: ${r}`);
    }
    log(`graph channels: ${JSON.stringify(await call(g.page, "graph_channels", [{}]).catch((e: Error) => e.message)).slice(0, 1500)}`);
  } finally {
    await g.close();
  }
}

async function state(profile: string, asset: AssetInfo): Promise<void> {
  const g = await bootGuest(profile, asset);
  try {
    await sleep(3000);
    for (const c of await guestChannels(g.page, g.hub.pubkey)) log(`guest ${isUdt(c, asset) ? asset.symbol : "CKB"} ${st(c)} local ${BigInt(c.local_balance)} remote ${BigInt(c.remote_balance)} live ${live(c).length}`);
  } finally {
    await g.close();
  }
  for (const c of (await usdRpc<{ channels: Channel[] }>("hub-usd", "list_channels", [{}])).channels) {
    log(`hub-usd ${c.funding_udt_type_script ? "UDT" : "CKB"} ${c.pubkey.slice(0, 10)} ${st(c)} local ${BigInt(c.local_balance)} remote ${BigInt(c.remote_balance)} live ${live(c).length}`);
  }
}

async function main(): Promise<void> {
  loadEnv();
  const asset = assetArg();
  const args = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--asset");
  const [cmd, a1, a2, a3] = args;
  if (cmd === "channel-hub") await channelHub(asset, a1 ?? "1000");
  else if (cmd === "guest") await guest(a1 ?? "usd-a", asset, a2 ?? "20");
  else if (cmd === "hold") await hold(a1 ?? "usd-a", asset, a2 === "settle" ? "settle" : "cancel", process.argv.includes("--offline"), a3 ?? "5");
  else if (cmd === "state") await state(a1 ?? "usd-a", asset);
  else if (cmd === "dry") await dry(a1 ?? "usd-a", asset);
  else throw new Error("commands: channel-hub, guest, hold, state");
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
});
