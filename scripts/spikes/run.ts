// Day-one Fiber spikes on testnet, runnable step by step. Results print as plain lines for the
// build log. Requires a funded treasury (npm run faucet) and running nodes (npm run nodes:start).
//
//   npx tsx scripts/spikes/run.ts fund-nodes          treasury -> hub 20,000 CKB, host 1,000 CKB
//   npx tsx scripts/spikes/run.ts host-channel        hub opens a private 3,000 CKB channel to host, fee 0, delta 4 h
//   npx tsx scripts/spikes/run.ts guest-setup <p>     treasury -> 600 CKB to guest profile p, open 500 CKB channel
//   npx tsx scripts/spikes/run.ts spike-a <p> settle|cancel   hub-received hold, tab closed, resolve, reopen
//   npx tsx scripts/spikes/run.ts spike-b <p> settle|cancel   routed hold guest -> hub -> host
//   npx tsx scripts/spikes/run.ts reopen <p> <hash>   reopen the profile and poll get_payment
import { ccc } from "@ckb-ccc/core";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { createTreasury } from "../../src/lib/server/ckb/treasury";
import { CKB_RPC_URL, KEYS_DIR, loadEnv, rpc } from "../nodes/lib";
import { call, hubMultiaddr, openHarness, spikeKeys, startNode } from "./browser";

const CKB = 100_000_000n;
const HOUR = 3_600_000;
const MIN = 60_000;
const hex = (n: bigint | number) => `0x${BigInt(n).toString(16)}`;
const now = () => new Date().toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Channel {
  channel_id: string;
  pubkey: string;
  state: unknown;
  channel_outpoint: unknown;
  local_balance: string;
  offered_tlc_balance: string;
  remote_balance: string;
  pending_tlcs: { payment_hash: string; expiry: string; amount: string; status: unknown }[];
}

const hostToken = () => process.env.HOST_NODE_TOKEN;
const hub = <T>(m: string, p: unknown[] = []) => rpc<T>(41011, m, p);
const host = <T>(m: string, p: unknown[] = []) => rpc<T>(41021, m, p, hostToken());

function stateName(s: unknown): string {
  return typeof s === "string" ? s : ((s as { state_name?: string })?.state_name ?? JSON.stringify(s));
}

async function balanceOf(address: string): Promise<bigint> {
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
  const { script } = await ccc.Address.fromString(address, client);
  return BigInt(await client.getBalanceSingle(script));
}

async function waitFunded(address: string, min: bigint): Promise<void> {
  for (let i = 0; i < 60; i++) {
    const b = await balanceOf(address);
    if (b >= min) return void console.log(`${now()} funded ${address.slice(0, 20)}... balance ${b / CKB} CKB after ${i * 5}s`);
    await sleep(5000);
  }
  throw new Error("funding not confirmed in 5 minutes");
}

async function guestAddress(profile: string): Promise<string> {
  const keys = spikeKeys(profile);
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
  return new ccc.SignerCkbPrivateKey(client, `0x${keys.ckbKeyHex}`).getRecommendedAddress();
}

function treasury() {
  return createTreasury({ keyFile: path.join(KEYS_DIR, "treasury.key"), ckbRpcUrl: CKB_RPC_URL });
}

async function hostChannel(): Promise<Channel> {
  const hostInfo = await host<{ pubkey: string }>("node_info");
  const { channels } = await hub<{ channels: Channel[] }>("list_channels", [{ pubkey: hostInfo.pubkey }]);
  const ready = channels.find((c) => stateName(c.state) === "ChannelReady");
  if (!ready) throw new Error("no ready hub-to-host channel");
  return ready;
}

async function holdInvoice(on: "hub" | "host", amount: bigint, finalDeltaMs: number) {
  const preimage = `0x${randomBytes(32).toString("hex")}`;
  const paymentHash = `0x${createHash("sha256").update(Buffer.from(preimage.slice(2), "hex")).digest("hex")}`;
  const params = {
    amount: hex(amount),
    currency: "Fibt",
    description: "vowd spike",
    payment_hash: paymentHash,
    hash_algorithm: "sha256",
    expiry: hex(Math.ceil((finalDeltaMs + 5 * HOUR) / 1000)),
    final_expiry_delta: hex(finalDeltaMs),
    // fnn v0.10.1 rejects hop hints unless the invoice allows trampoline routing (payment.rs).
    ...(on === "host" ? { allow_trampoline_routing: true } : {}),
  };
  const res = on === "hub" ? await hub<{ invoice_address: string }>("new_invoice", [params]) : await host<{ invoice_address: string }>("new_invoice", [params]);
  return { preimage, paymentHash, invoice: res.invoice_address };
}

async function invoiceStatus(on: "hub" | "host", paymentHash: string): Promise<string> {
  const r = on === "hub" ? await hub<{ status: string }>("get_invoice", [{ payment_hash: paymentHash }]) : await host<{ status: string }>("get_invoice", [{ payment_hash: paymentHash }]);
  return r.status;
}

async function hubTlcs(paymentHash: string) {
  const { channels } = await hub<{ channels: Channel[] }>("list_channels", [{}]);
  return channels.flatMap((c) =>
    c.pending_tlcs
      .filter((t) => t.payment_hash === paymentHash)
      .map((t) => ({ channel: c.channel_id.slice(0, 10), peer: c.pubkey.slice(0, 10), expiry: Number(BigInt(t.expiry)), status: JSON.stringify(t.status), state: stateName(c.state) })),
  );
}

async function main(): Promise<void> {
  loadEnv();
  const [cmd, profile = "a", mode = "settle"] = process.argv.slice(2);
  if (cmd === "fund-nodes") {
    const t = treasury();
    console.log(`${now()} treasury balance ${(await t.balance()) / CKB} CKB`);
    for (const [name, amount] of [["hub", 20_000n], ["host", 1_000n]] as const) {
      const addr = (await import("node:fs")).readFileSync(path.join(".fiber", name, "address.txt"), "utf8").trim();
      console.log(`${now()} ${name}: sending ${amount} CKB, tx ${await t.send(addr, amount * CKB)}`);
    }
    return;
  }
  if (cmd === "host-channel") {
    const hostInfo = await host<{ pubkey: string; addresses: string[] }>("node_info");
    const { nodeIdToPeerId } = await import("@fiber-pay/sdk");
    const addr = `/ip4/127.0.0.1/tcp/41020/p2p/${await nodeIdToPeerId(hostInfo.pubkey)}`;
    await hub("connect_peer", [{ address: addr }]);
    await sleep(2000);
    const t0 = Date.now();
    const res = await hub("open_channel", [{ pubkey: hostInfo.pubkey, funding_amount: hex(3000n * CKB), public: false, tlc_fee_proportional_millionths: "0x0", tlc_expiry_delta: hex(4 * HOUR) }]);
    console.log(`${now()} open_channel ${JSON.stringify(res)}`);
    for (let i = 0; i < 120; i++) {
      const { channels } = await hub<{ channels: Channel[] }>("list_channels", [{ pubkey: hostInfo.pubkey }]);
      const s = channels.map((c) => stateName(c.state)).join(",");
      if (s.split(",").includes("ChannelReady")) {
        const c = channels.find((x) => stateName(x.state) === "ChannelReady")!;
        console.log(`${now()} READY after ${Math.round((Date.now() - t0) / 1000)}s channel ${c.channel_id} outpoint ${JSON.stringify(c.channel_outpoint)}`);
        await hub("update_channel", [{ channel_id: c.channel_id, tlc_fee_proportional_millionths: "0x0", tlc_expiry_delta: hex(4 * HOUR) }]).catch((e: Error) => console.log("update_channel:", e.message));
        console.log(JSON.stringify(c, null, 1).slice(0, 1500));
        return;
      }
      console.log(`t+${Math.round((Date.now() - t0) / 1000)}s ${s}`);
      await sleep(5000);
    }
    throw new Error("host channel not ready in 10 min");
  }
  if (cmd === "guest-setup") {
    const addr = await guestAddress(profile);
    console.log(`${now()} guest ${profile} address ${addr}`);
    if ((await balanceOf(addr)) < 590n * CKB) {
      const tx = await treasury().send(addr, 600n * CKB);
      console.log(`${now()} gift tx ${tx}`);
      await waitFunded(addr, 590n * CKB);
    }
    const t0 = Date.now();
    const { ctx, page } = await openHarness(profile);
    try {
      await startNode(page, profile);
      const hubAddr = await hubMultiaddr();
      await call(page, "connect_peer", [{ address: hubAddr.addr }]);
      await sleep(3000);
      const existing = (await call<{ channels: Channel[] }>(page, "list_channels", [{ pubkey: hubAddr.pubkey }])).channels;
      for (const c of existing) {
        if (stateName(c.state) === "ChannelReady") continue;
        console.log(`${now()} abandoning stale ${stateName(c.state)} channel ${c.channel_id}`);
        await call(page, "abandon_channel", [{ channel_id: c.channel_id }]).catch((e: Error) => console.log("abandon:", e.message));
      }
      if (!existing.some((c) => stateName(c.state) === "ChannelReady")) {
        console.log(`${now()} open_channel`, JSON.stringify(await call(page, "open_channel", [{ pubkey: hubAddr.pubkey, funding_amount: hex(500n * CKB), public: false }])));
      }
      for (let i = 0; i < 120; i++) {
        const { channels } = await call<{ channels: Channel[] }>(page, "list_channels", [{ pubkey: hubAddr.pubkey }]);
        const s = channels.map((c) => stateName(c.state)).join(",");
        console.log(`t+${Math.round((Date.now() - t0) / 1000)}s ${s}`);
        if (s.split(",").includes("ChannelReady")) {
          console.log(`${now()} guest channel READY in ${Math.round((Date.now() - t0) / 1000)}s`, JSON.stringify(channels[0]).slice(0, 600));
          break;
        }
        await sleep(5000);
      }
      await page.evaluate(() => window.vowdSpike!.stop()).catch(() => undefined);
    } finally {
      await ctx.close();
    }
    return;
  }
  if (cmd === "spike-a" || cmd === "spike-b") {
    const receiver = cmd === "spike-a" ? "hub" : "host";
    const F = 190 * MIN;
    const hubDelta = 4 * HOUR;
    const T = F + 4 * HOUR + (receiver === "host" ? hubDelta : 0);
    const inv = await holdInvoice(receiver, 10n * CKB, F);
    console.log(`${now()} ${cmd} ${mode}: invoice on ${receiver}, hash ${inv.paymentHash}, F=${F / MIN}min T=${T / MIN}min`);
    const { ctx, page } = await openHarness(profile);
    let sentAt = 0;
    try {
      await startNode(page, profile);
      const hubAddr = await hubMultiaddr();
      await call(page, "connect_peer", [{ address: hubAddr.addr }]);
      for (let i = 0; i < 30; i++) {
        const { channels } = await call<{ channels: Channel[] }>(page, "list_channels", [{ pubkey: hubAddr.pubkey }]);
        if (channels.some((c) => stateName(c.state) === "ChannelReady")) break;
        if (i % 5 === 0) console.log(`${now()} waiting for ChannelReady: ${channels.map((c) => stateName(c.state)).join(",")}`);
        await sleep(2000);
      }
      const params: Record<string, unknown> = { invoice: inv.invoice, tlc_expiry_limit: hex(T) };
      if (receiver === "host") {
        const hc = await hostChannel();
        params.hop_hints = [{ pubkey: hubAddr.pubkey, channel_outpoint: hc.channel_outpoint, fee_rate: "0x0", tlc_expiry_delta: hex(hubDelta) }];
        params.max_fee_amount = hex(CKB / 100n);
      }
      const dry = await call(page, "send_payment", [{ ...params, dry_run: true }]).catch((e: Error) => ({ error: e.message }));
      console.log(`${now()} dry_run ${JSON.stringify(dry).slice(0, 500)}`);
      sentAt = Date.now();
      const sent = await call(page, "send_payment", [params]);
      console.log(`${now()} send_payment ${JSON.stringify(sent).slice(0, 500)}`);
      for (let i = 0; i < 30; i++) {
        const st = await invoiceStatus(receiver, inv.paymentHash);
        if (st === "Received") {
          console.log(`${now()} invoice Received after ${Date.now() - sentAt} ms`);
          break;
        }
        await sleep(1000);
      }
      const tlcs = await hubTlcs(inv.paymentHash);
      for (const t of tlcs) {
        console.log(`hub TLC peer ${t.peer} ${t.status} expiry ${new Date(t.expiry).toISOString()} = send + ${((t.expiry - sentAt) / MIN).toFixed(1)} min (expected final X = send + ${(F + 4 * HOUR) / MIN} min)`);
      }
      console.log(`${now()} guest get_payment`, JSON.stringify(await call(page, "get_payment", [{ payment_hash: inv.paymentHash }])).slice(0, 300));
      if (mode === "cancel-online") {
        const before = (await call<{ channels: Channel[] }>(page, "list_channels", [{ pubkey: hubAddr.pubkey }])).channels[0];
        const t0 = Date.now();
        await (receiver === "hub" ? hub("cancel_invoice", [{ payment_hash: inv.paymentHash }]) : host("cancel_invoice", [{ payment_hash: inv.paymentHash }]));
        const rpcMs = Date.now() - t0;
        let status = "";
        while (Date.now() - t0 < 30_000) {
          status = (await call<{ status: string }>(page, "get_payment", [{ payment_hash: inv.paymentHash }])).status;
          if (status === "Failed" || status === "Success") break;
          await sleep(250);
        }
        const after = (await call<{ channels: Channel[] }>(page, "list_channels", [{ pubkey: hubAddr.pubkey }])).channels[0];
        console.log(`${now()} RELEASE: cancel_invoice RPC ${rpcMs} ms; guest payment ${status} after ${Date.now() - t0} ms (250 ms polling)`);
        console.log(`guest balance before ${BigInt(before!.local_balance) / CKB} CKB (offered ${BigInt(before!.offered_tlc_balance) / CKB}), after ${BigInt(after!.local_balance) / CKB} CKB (offered ${BigInt(after!.offered_tlc_balance) / CKB}), pending ${after!.pending_tlcs.length}`);
        console.log(`hub TLCs after: ${JSON.stringify(await hubTlcs(inv.paymentHash))}; invoice ${await invoiceStatus(receiver, inv.paymentHash)}`);
        await page.evaluate(() => window.vowdSpike!.stop()).catch(() => undefined);
        return;
      }
      await page.evaluate(() => window.vowdSpike!.stop()).catch(() => undefined);
    } finally {
      await ctx.close();
    }
    console.log(`${now()} tab closed (guest offline)`);
    await sleep(5000);
    const t1 = Date.now();
    if (mode === "settle") {
      await (receiver === "hub" ? hub("settle_invoice", [{ payment_hash: inv.paymentHash, payment_preimage: inv.preimage }]) : host("settle_invoice", [{ payment_hash: inv.paymentHash, payment_preimage: inv.preimage }]));
    } else {
      await (receiver === "hub" ? hub("cancel_invoice", [{ payment_hash: inv.paymentHash }]) : host("cancel_invoice", [{ payment_hash: inv.paymentHash }]));
    }
    console.log(`${now()} ${mode} called in ${Date.now() - t1} ms; invoice now ${await invoiceStatus(receiver, inv.paymentHash)}`);
    await sleep(5000);
    console.log(`${now()} hub TLCs while guest offline: ${JSON.stringify(await hubTlcs(inv.paymentHash))}`);
    console.log(`REOPEN LATER: npx tsx scripts/spikes/run.ts reopen ${profile} ${inv.paymentHash}`);
    return;
  }
  if (cmd === "reopen") {
    const hash = mode;
    const { ctx, page } = await openHarness(profile);
    try {
      const t0 = Date.now();
      await startNode(page, profile);
      const hubAddr = await hubMultiaddr();
      await call(page, "connect_peer", [{ address: hubAddr.addr }]).catch(() => undefined);
      for (let i = 0; i < 60; i++) {
        const p = await call<{ status: string }>(page, "get_payment", [{ payment_hash: hash }]);
        if (p.status === "Success" || p.status === "Failed") {
          console.log(`${now()} reopened: payment ${p.status} after ${Date.now() - t0} ms`, JSON.stringify(p).slice(0, 300));
          break;
        }
        if (i % 5 === 0) console.log(`t+${Math.round((Date.now() - t0) / 1000)}s ${p.status}`);
        await sleep(1000);
      }
      const { channels } = await call<{ channels: Channel[] }>(page, "list_channels", [{}]);
      console.log("guest channels:", channels.map((c) => `${stateName(c.state)} local ${BigInt(c.local_balance) / CKB} remote ${BigInt(c.remote_balance) / CKB} pending ${c.pending_tlcs.length}`).join(" | "));
      console.log(`hub TLCs now: ${JSON.stringify(await hubTlcs(hash))}`);
      await page.evaluate(() => window.vowdSpike!.stop()).catch(() => undefined);
    } finally {
      await ctx.close();
    }
    return;
  }
  throw new Error(`unknown command ${cmd}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
