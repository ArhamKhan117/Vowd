// Watchtower breach drill on TESTNET: a guest's browser node (fiber-js, through the /spike harness)
// reports to Vowd's watchtower gateway, pays a counterparty a few times and goes offline; the
// counterparty then cheats by broadcasting an old, revoked channel state. Vowd's watchtower must
// spot it on chain and claim the channel's money for the guest.
//
// The cheat needs a debug build of fnn v0.10.1 (its dev RPC can submit an old commitment), so the
// counterparty here is a throwaway "cheater" node standing in for the hub, never Vowd's hub.
//   setup   cheater key and config in .fiber/cheater (P2P+WS 41089, RPC 41090 with the dev
//           module), funds it and Vowd's local watchtower node from the treasury
//   start   starts the cheater with the debug fnn in CHEATER_FNN
//   run     the drill (needs: the watchtower node on 41085, a gateway on 41091 whose HUB_RPC_URL
//           is the cheater, and the /spike harness on 41040)
//   stop    stops the cheater
import { ccc } from "@ckb-ccc/core";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { nodeIdToPeerId } from "@fiber-pay/sdk";
import { createTreasury } from "../../src/lib/server/ckb/treasury";
import { watchtowerToken } from "../../src/lib/client/watchtower";
import { CKB_RPC_URL, FIBER_DIR, KEYS_DIR, ckb, ensureKeyFile, fmtCkb, hex, isRunning, loadEnv, rpc } from "../nodes/lib";
import { buildNodeConfig } from "../nodes/node-config";
import { call, openHarness, spikeKeys } from "../spikes/browser";

const DIR = path.join(FIBER_DIR, "cheater");
const P2P = 41089;
const RPC = 41090;
const GATEWAY = process.env.DRILL_GATEWAY_URL ?? "ws://127.0.0.1:41091";
const CKB = 100_000_000n;
const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });

function log(...a: unknown[]): void {
  console.log(new Date().toISOString().slice(11, 19), ...a);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function addressOfKey(file: string): Promise<string> {
  return new ccc.SignerCkbPrivateKey(client, ensureKeyFile(file)).getRecommendedAddress();
}

async function topUp(address: string, target: bigint): Promise<void> {
  const { script } = await ccc.Address.fromString(address, client);
  const have = BigInt(await client.getBalanceSingle(script));
  if (have >= target) return log(`${address.slice(0, 20)}... has ${fmtCkb(have)}`);
  const treasury = createTreasury({ keyFile: path.join(KEYS_DIR, "treasury.key"), ckbRpcUrl: CKB_RPC_URL });
  const tx = await treasury.send(address, target - have);
  log(`sent ${fmtCkb(target - have)} to ${address.slice(0, 20)}...: ${tx}`);
  await waitTx(tx);
}

async function waitTx(hash: string, timeoutMs = 300_000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const res = await client.getTransaction(hash);
    if (res?.status === "committed") return;
    await sleep(4000);
  }
  throw new Error(`tx ${hash} not committed`);
}

async function setup(): Promise<void> {
  mkdirSync(path.join(DIR, "ckb"), { recursive: true, mode: 0o700 });
  const addrFile = path.join(DIR, "address.txt");
  if (!existsSync(addrFile)) writeFileSync(addrFile, (await addressOfKey(path.join(DIR, "ckb", "key"))) + "\n");
  const spec = { name: "cheater", p2pPort: P2P, rpcPort: RPC, autoAcceptMinFunding: 100n * CKB, autoAcceptFunding: 100n * CKB };
  const modules = ["channel", "graph", "payment", "info", "invoice", "peer", "dev"];
  writeFileSync(path.join(DIR, "config.yml"), buildNodeConfig(spec, path.join(FIBER_DIR, "bin", "config"), { rpcModules: modules }), { mode: 0o600 });
  await topUp(readFileSync(addrFile, "utf8").trim(), 350n * CKB);
  await topUp(readFileSync(path.join(FIBER_DIR, "watchtower", "address.txt"), "utf8").trim(), 200n * CKB);
  log("cheater ready; start it with CHEATER_FNN=<debug fnn> ... start");
}

async function start(): Promise<void> {
  const bin = process.env.CHEATER_FNN;
  if (!bin || !existsSync(bin)) throw new Error("CHEATER_FNN must point at a debug build of fnn v0.10.1");
  const pidFile = path.join(DIR, "fnn.pid");
  if (existsSync(pidFile) && isRunning(Number(readFileSync(pidFile, "utf8")))) return log("cheater already running");
  const out = openSync(path.join(DIR, "fnn.log"), "a");
  const child = spawn(bin, ["-c", path.join(DIR, "config.yml"), "-d", DIR], {
    detached: true,
    stdio: ["ignore", out, out],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, FIBER_SECRET_KEY_PASSWORD: process.env.FIBER_SECRET_KEY_PASSWORD, RUST_LOG: "info" } as unknown as NodeJS.ProcessEnv,
  });
  closeSync(out);
  writeFileSync(pidFile, String(child.pid));
  child.unref();
  for (let i = 0; i < 90; i++) {
    try {
      const info = await rpc<{ pubkey: string }>(RPC, "node_info");
      return log(`cheater started (pid ${child.pid}) ${info.pubkey}`);
    } catch {
      await sleep(1000);
    }
  }
  throw new Error("cheater did not start");
}

function stop(): void {
  const pidFile = path.join(DIR, "fnn.pid");
  if (!existsSync(pidFile)) return;
  const pid = Number(readFileSync(pidFile, "utf8"));
  if (isRunning(pid)) process.kill(pid, "SIGTERM");
  log(`cheater stopped (pid ${pid})`);
}

interface Chan {
  channel_id: string;
  state: { state_name: string };
  local_balance: string;
  remote_balance: string;
  channel_outpoint: string | null;
}

async function run(): Promise<void> {
  const summary: Record<string, unknown> = {};
  const cheater = await rpc<{ pubkey: string }>(RPC, "node_info");
  const cheaterAddr = `/ip4/127.0.0.1/tcp/${P2P}/ws/p2p/${await nodeIdToPeerId(cheater.pubkey)}`;
  const profile = `wt-drill-${Date.now().toString(36)}`;
  const keys = spikeKeys(profile);
  const token = await watchtowerToken(Buffer.from(keys.fiberKeyHex, "hex"));
  const { ctx, page } = await openHarness(profile);
  const info = await page.evaluate(
    (o) => window.vowdSpike!.start(o),
    { prefix: `/spike-${profile}`, fiberKeyHex: keys.fiberKeyHex, ckbKeyHex: keys.ckbKeyHex, ckbRpcUrl: CKB_RPC_URL, bootnode: cheaterAddr, watchtowerUrl: `${GATEWAY}/w/${token}` },
  ) as { pubkey: string; default_funding_lock_script: { code_hash: string; hash_type: string; args: string } };
  const guestLock = info.default_funding_lock_script;
  const guestAddress = ccc.Address.fromScript({ codeHash: guestLock.code_hash, hashType: guestLock.hash_type as ccc.HashTypeLike, args: guestLock.args }, client).toString();
  summary.guest = { pubkey: info.pubkey, address: guestAddress };
  log(`guest node ${info.pubkey.slice(0, 16)}... address ${guestAddress}`);
  await topUp(guestAddress, 400n * CKB);

  await call(page, "connect_peer", [{ address: cheaterAddr }]);
  await sleep(3000);
  await call(page, "open_channel", [{ pubkey: cheater.pubkey, funding_amount: hex(ckb(250)), public: false }]);
  let chan: Chan | undefined;
  for (let i = 0; i < 120; i++) {
    const { channels } = await call<{ channels: Chan[] }>(page, "list_channels", [{ pubkey: cheater.pubkey }]);
    chan = channels.find((c) => c.state.state_name === "ChannelReady");
    if (chan) break;
    await sleep(5000);
  }
  if (!chan) throw new Error("channel not ready");
  summary.channel = { id: chan.channel_id, outpoint: chan.channel_outpoint };
  log(`channel ready ${chan.channel_id}`);

  // A few payments from the guest to the counterparty: each one revokes the state before it.
  for (let i = 1; i <= 3; i++) {
    const inv = await rpc<{ invoice_address: string }>(RPC, "new_invoice", [
      { amount: hex(ckb(10)), currency: "Fibt", description: `drill ${i}`, payment_preimage: `0x${randomBytes(32).toString("hex")}`, hash_algorithm: "sha256", expiry: hex(600), final_expiry_delta: hex(160 * 60_000) },
    ]);
    const pay = await call<{ payment_hash: string }>(page, "send_payment", [{ invoice: inv.invoice_address }]);
    for (let j = 0; j < 60; j++) {
      const p = await call<{ status: string }>(page, "get_payment", [{ payment_hash: pay.payment_hash }]);
      if (p.status === "Success") break;
      if (p.status === "Failed") throw new Error(`payment ${i} failed`);
      await sleep(1000);
    }
    log(`payment ${i} of 10 CKB done`);
  }
  await sleep(5000);
  const tower = await fetch(`${GATEWAY.replace(/^ws/, "http")}/health`).then((r) => r.json());
  summary.gatewayBeforeCheat = tower;
  log(`gateway: ${JSON.stringify(tower)}`);

  // The guest goes offline; the counterparty broadcasts the oldest state it kept.
  await page.evaluate(() => window.vowdSpike?.stop()).catch(() => undefined);
  await ctx.close();
  log("guest offline");
  let cheat: { tx_hash: string } | null = null;
  for (let n = 0; n <= 3 && !cheat; n++) {
    try {
      cheat = await rpc<{ tx_hash: string }>(RPC, "submit_commitment_transaction", [{ channel_id: chan.channel_id, commitment_number: hex(n) }]);
      summary.revokedCommitmentNumber = n;
    } catch (err) {
      log(`commitment ${n}: ${err instanceof Error ? err.message.slice(0, 120) : err}`);
    }
  }
  if (!cheat) throw new Error("could not submit an old commitment");
  summary.cheatTx = cheat.tx_hash;
  log(`cheater broadcast revoked state: ${cheat.tx_hash}`);
  await waitTx(cheat.tx_hash);

  // Vowd's watchtower must spend the revoked commitment's output to the guest's own lock.
  const t0 = Date.now();
  const outPoint = { txHash: cheat.tx_hash, index: 0 };
  let claim: string | null = null;
  while (Date.now() - t0 < 30 * 60_000 && !claim) {
    const live = await client.getCellLive(outPoint, false, true);
    if (!live) {
      // Spent: find the spender among the guest's new cells (the indexer may lag the chain a little).
      const { script } = await ccc.Address.fromString(guestAddress, client);
      for (let tries = 0; tries < 18 && !claim; tries++) {
        for await (const cell of client.findCellsByLock(script, null, true)) {
          const full = await client.getTransaction(cell.outPoint.txHash);
          if (full?.transaction.inputs.some((inp) => inp.previousOutput.txHash === cheat!.tx_hash)) {
            claim = cell.outPoint.txHash;
            summary.claimedForGuest = fmtCkb(full.transaction.outputs.filter((o) => o.lock.eq(script)).reduce((s, o) => s + o.capacity, 0n));
            break;
          }
        }
        if (!claim) await sleep(10_000);
      }
      if (!claim) summary.spentBy = "not to the guest";
      break;
    }
    await sleep(10_000);
  }
  summary.claimTx = claim;
  summary.claimAfterMs = Date.now() - t0;
  mkdirSync("test-results/watchtower-drill", { recursive: true });
  writeFileSync(`test-results/watchtower-drill/summary-${profile}.json`, JSON.stringify(summary, null, 2));
  if (!claim) throw new Error(`no claim for the guest: ${JSON.stringify(summary)}`);
  log("WATCHTOWER DRILL PASS", JSON.stringify(summary));
}

async function main(): Promise<void> {
  loadEnv();
  const cmd = process.argv[2];
  if (cmd === "setup") return setup();
  if (cmd === "start") return start();
  if (cmd === "stop") return stop();
  if (cmd === "run") return run();
  throw new Error("usage: watchtower-drill.ts setup | start | run | stop");
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
