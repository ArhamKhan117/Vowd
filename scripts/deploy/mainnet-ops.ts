// Operator commands for Vowd's mainnet deployment, run on the app server from the mainnet app
// directory (it reads ./.env there and refuses to run unless FIBER_MODE=mainnet). Every send comes
// from the mainnet treasury key; nothing is ever printed but addresses, amounts and hashes.
//   npx tsx scripts/deploy/mainnet-ops.ts addresses
//   npx tsx scripts/deploy/mainnet-ops.ts balances [receiver address]
//   npx tsx scripts/deploy/mainnet-ops.ts send <ckb1 address> <CKB>
//   npx tsx scripts/deploy/mainnet-ops.ts split-hub <count> <CKB each>
//   npx tsx scripts/deploy/mainnet-ops.ts open-channel <receiver multiaddr with /p2p/<peer id>> <CKB>
import { ccc } from "@ckb-ccc/core";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createTreasury, readPrivateKey, sendCells } from "../../src/lib/server/ckb/treasury";

const CKB = 100_000_000n;
const hex = (n: bigint | number) => `0x${BigInt(n).toString(16)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fmt = (s: bigint) => `${(Number(s) / 1e8).toLocaleString("en-US", { maximumFractionDigits: 8 })} CKB`;

const dir = process.cwd();
if (!existsSync(path.join(dir, ".env"))) throw new Error("run from the mainnet app directory (no .env here)");
process.loadEnvFile(path.join(dir, ".env"));
if (process.env.FIBER_MODE !== "mainnet") throw new Error("this .env is not a mainnet deployment (FIBER_MODE must be mainnet)");
const rpcUrl = process.env.CKB_RPC_URL ?? "https://mainnet.ckbapp.dev/";
const hubRpc = process.env.HUB_RPC_URL ?? "http://127.0.0.1:41031";
const keyFile = path.resolve(dir, process.env.TREASURY_KEY_FILE ?? "./keys/treasury.key");
const hubKeyFile = path.join(dir, ".fiber", "hub", "ckb", "key");
const client = new ccc.ClientPublicMainnet({ url: rpcUrl });
const opts = { keyFile, ckbRpcUrl: rpcUrl, network: "mainnet" as const };

async function addressOfKey(file: string): Promise<string> {
  return new ccc.SignerCkbPrivateKey(client, readPrivateKey(file)).getRecommendedAddress();
}

/** The hub's address, recorded at bootstrap (fnn encrypts its key file on first start). */
function hubAddress(): string {
  const f = path.join(dir, ".fiber", "hub", "address.txt");
  if (!existsSync(f)) throw new Error("hub address not recorded; run `addresses` before the hub first starts");
  return readFileSync(f, "utf8").trim();
}

async function balanceOf(address: string): Promise<bigint> {
  const { script } = await ccc.Address.fromString(address, client);
  return client.getBalance([script]);
}

async function hub<T>(method: string, params: unknown[] = []): Promise<T> {
  const res = await fetch(hubRpc, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = (await res.json()) as { result?: T; error?: { message: string } };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result as T;
}

function ckbArg(v: string | undefined, what: string): bigint {
  if (!v || !/^\d+$/.test(v)) throw new Error(`${what}: a whole number of CKB`);
  return BigInt(v) * CKB;
}

async function main(): Promise<void> {
  const [cmd, a, b] = process.argv.slice(2);
  if (cmd === "addresses") {
    const treasury = await addressOfKey(keyFile);
    console.log(`treasury ${treasury}`);
    const hubAddrFile = path.join(dir, ".fiber", "hub", "address.txt");
    if (!existsSync(hubAddrFile) && existsSync(hubKeyFile)) {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(hubAddrFile, (await addressOfKey(hubKeyFile)) + "\n");
    }
    console.log(`hub      ${hubAddress()}`);
    return;
  }
  if (cmd === "balances") {
    const t = createTreasury(opts);
    console.log(`treasury ${await t.address()}  ${fmt(await t.balance())}`);
    console.log(`hub      ${hubAddress()}  ${fmt(await balanceOf(hubAddress()))}`);
    if (a) console.log(`receiver ${a}  ${fmt(await balanceOf(a))}`);
    return;
  }
  if (cmd === "send") {
    if (!a?.startsWith("ckb1")) throw new Error("send: a ckb1 mainnet address");
    const tx = await createTreasury(opts).send(a, ckbArg(b, "send"));
    console.log(`sent ${b} CKB to ${a}: ${tx}`);
    return;
  }
  if (cmd === "split-hub") {
    const count = Number(a);
    const tx = await sendCells(opts, hubAddress(), count, ckbArg(b, "split-hub"));
    console.log(`sent ${count} cells of ${b} CKB to the hub: ${tx}`);
    return;
  }
  if (cmd === "open-channel") {
    if (!a || !/\/p2p\/[1-9A-HJ-NP-Za-km-z]{20,}$/.test(a)) throw new Error("open-channel: the receiver's multiaddr ending in /p2p/<peer id>");
    const funding = ckbArg(b, "open-channel");
    await hub("connect_peer", [{ address: a }]);
    await sleep(3000);
    const { peers } = await hub<{ peers: { pubkey: string; address: string }[] }>("list_peers");
    const peer = peers.find((p) => a.endsWith(p.address.split("/p2p/")[1] ?? "-") || p.address === a);
    if (!peer) throw new Error("connected, but the peer is not listed");
    // Private, zero fee, 4-hour hop delta: set at open time (fnn refuses update_channel on private channels).
    await hub("open_channel", [{ pubkey: peer.pubkey, funding_amount: hex(funding), public: false, tlc_fee_proportional_millionths: "0x0", tlc_expiry_delta: hex(4 * 3_600_000) }]);
    const t0 = Date.now();
    for (let i = 0; i < 120; i++) {
      const { channels } = await hub<{ channels: { channel_id: string; state: { state_name: string }; channel_outpoint: string | null }[] }>("list_channels", [{ pubkey: peer.pubkey }]);
      const ready = channels.find((c) => c.state.state_name === "ChannelReady");
      if (ready) {
        console.log(`channel ready after ${Math.round((Date.now() - t0) / 1000)} s: ${ready.channel_id} outpoint ${ready.channel_outpoint}`);
        return;
      }
      await sleep(5000);
    }
    throw new Error("channel not ready after 10 minutes");
  }
  throw new Error("commands: addresses | balances [receiver] | send <address> <CKB> | split-hub <count> <CKB> | open-channel <multiaddr> <CKB>");
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
