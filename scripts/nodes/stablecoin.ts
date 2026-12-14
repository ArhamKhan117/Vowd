// Vowd's testnet stablecoin stand-in (vUSD, "Vowd test dollar"): an xUDT owned by Vowd's issuer
// key (keys/vusd-issuer.key, git-ignored), so Vowd can give guests a stable-value bond on testnet.
// Testnet only: the registry refuses it on mainnet.
//
//   npx tsx scripts/nodes/stablecoin.ts issuer                    issuer address and token args
//   npx tsx scripts/nodes/stablecoin.ts fund-issuer [ckb]         treasury -> issuer CKB (default 400)
//   npx tsx scripts/nodes/stablecoin.ts mint <amount> [address]   issue vUSD (default: to the treasury)
//   npx tsx scripts/nodes/stablecoin.ts send <address> <amount> [--asset rusd|vusd] [--ckb N]
//                                                                 treasury -> address (UDT cell plus N CKB)
//   npx tsx scripts/nodes/stablecoin.ts split [count] [each] [--asset]  treasury stock into several cells
//   npx tsx scripts/nodes/stablecoin.ts balance <address...> [--asset rusd|vusd]
import { ccc } from "@ckb-ccc/core";
import path from "node:path";
import { createTreasury, readPrivateKey, udtBalanceOf, udtCellDeps, udtOutput } from "../../src/lib/server/ckb/treasury";
import { ASSETS, formatAmount, parseAmount, type AssetInfo } from "../../src/lib/shared/assets";
import { CKB_RPC_URL, KEYS_DIR, ckb, ensureKeyFile, fmtCkb, loadEnv } from "./lib";

const ISSUER_KEY = path.join(KEYS_DIR, "vusd-issuer.key");
const TREASURY_KEY = path.join(KEYS_DIR, "treasury.key");

function assetArg(): AssetInfo {
  const i = process.argv.indexOf("--asset");
  const id = i > 0 ? process.argv[i + 1] : "vusd";
  if (id !== "rusd" && id !== "vusd") throw new Error("--asset must be rusd or vusd");
  return ASSETS[id];
}

async function main(): Promise<void> {
  loadEnv();
  const client = new ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
  const vusd = ASSETS.vusd;
  const treasury = createTreasury({ keyFile: TREASURY_KEY, ckbRpcUrl: CKB_RPC_URL });
  const [cmd, ...rest] = process.argv.slice(2).filter((a, i, all) => !a.startsWith("--") && !all[i - 1]?.startsWith("--"));
  // Only the issuer commands need the issuer key (it lives on the machine that mints, not on servers).
  const needsIssuer = cmd === "issuer" || cmd === "fund-issuer" || cmd === "mint";
  const issuer = needsIssuer ? new ccc.SignerCkbPrivateKey(client, ensureKeyFile(ISSUER_KEY)) : null!;
  const issuerAddr = needsIssuer ? await issuer.getAddressObjSecp256k1() : null!;
  if (needsIssuer && issuerAddr.script.hash() !== vusd.udt!.script.args) throw new Error("issuer key does not own the registered vUSD token");

  if (cmd === "issuer") {
    console.log(`issuer ${issuerAddr.toString()}\ntoken args (issuer lock hash) ${issuerAddr.script.hash()}`);
    console.log(`issuer CKB ${fmtCkb(await client.getBalanceSingle(issuerAddr.script))}`);
  } else if (cmd === "fund-issuer") {
    const tx = await treasury.send(issuerAddr.toString(), ckb(Number(rest[0] ?? 400)));
    console.log(`treasury -> issuer ${rest[0] ?? 400} CKB: ${tx}`);
  } else if (cmd === "mint") {
    const amount = parseAmount(vusd, rest[0] ?? "");
    const to = rest[1] ?? (await treasury.address());
    const { script: lock } = await ccc.Address.fromString(to, client);
    const out = udtOutput(lock, vusd.udt!, amount);
    // Owner mode: an input locked by the issuer (whose lock hash is the token's args) may mint.
    const tx = ccc.Transaction.from({ outputs: [out.output], outputsData: [out.data] });
    tx.addCellDeps(...(await udtCellDeps(client, vusd.udt!)));
    await tx.completeInputsByCapacity(issuer);
    await tx.completeFeeBy(issuer, 1000);
    console.log(`minted ${formatAmount(vusd, amount)} to ${to}: ${await issuer.sendTransaction(tx)}`);
  } else if (cmd === "send") {
    const asset = assetArg();
    const [to, amt] = rest;
    if (!to || !amt) throw new Error("usage: send <address> <amount>");
    const ckbIdx = process.argv.indexOf("--ckb");
    const extra = ckbIdx > 0 ? ckb(Number(process.argv[ckbIdx + 1])) : 0n;
    const tx = await treasury.sendGift(to, extra, { udt: asset.udt!, amount: parseAmount(asset, amt) });
    console.log(`treasury -> ${to}: ${formatAmount(asset, parseAmount(asset, amt))}${extra ? ` + ${fmtCkb(extra)}` : ""}: ${tx}`);
  } else if (cmd === "balance") {
    const asset = assetArg();
    const addrs = rest.length ? rest : [await treasury.address()];
    for (const a of addrs) {
      const { script } = await ccc.Address.fromString(a, client);
      console.log(`${a}: ${formatAmount(asset, await udtBalanceOf(client, script, asset.udt!))}, ${fmtCkb(await client.getBalanceSingle(script))}`);
    }
  } else if (cmd === "split") {
    // Several stock cells, so concurrent gifts do not all wait on one cell (each holds ~142 CKB).
    const asset = assetArg();
    const count = Number(rest[0] ?? 8);
    const each = parseAmount(asset, rest[1] ?? "5000");
    if (!Number.isInteger(count) || count < 2 || count > 20) throw new Error("count must be 2-20");
    const key = readPrivateKey(TREASURY_KEY);
    const signer = new ccc.SignerCkbPrivateKey(client, key);
    const own = (await signer.getAddressObjSecp256k1()).script;
    const tx = ccc.Transaction.from({});
    for (let i = 0; i < count; i++) {
      const o = udtOutput(own, asset.udt!, each);
      tx.addOutput(o.output, o.data);
    }
    tx.addCellDeps(...(await udtCellDeps(client, asset.udt!)));
    const type = ccc.Script.from({ codeHash: asset.udt!.script.codeHash, hashType: asset.udt!.script.hashType, args: asset.udt!.script.args });
    await tx.completeInputsByUdt(signer, type);
    const change = (await tx.getInputsUdtBalance(client, type)) - tx.getOutputsUdtBalance(type);
    if (change < 0n) throw new Error("not enough stock");
    if (change > 0n) {
      const o = udtOutput(own, asset.udt!, change);
      tx.addOutput(o.output, o.data);
    }
    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer, 1000);
    console.log(`split treasury ${asset.symbol} into ${count} x ${formatAmount(asset, each)} + change: ${await signer.sendTransaction(tx)}`);
  } else {
    throw new Error("commands: issuer, fund-issuer, mint, send, split, balance");
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
