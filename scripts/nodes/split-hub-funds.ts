// Gives the hub many spendable on-chain cells so it can fund several new guest channels at the
// same time (the hub adds its reserve share to each one). Sent from the treasury in one transaction.
//   npx tsx scripts/nodes/split-hub-funds.ts [count=30] [ckb each=250]
import path from "node:path";
import { readFileSync } from "node:fs";
import { sendCells } from "../../src/lib/server/ckb/treasury";
import { CKB_RPC_URL, KEYS_DIR, loadEnv, nodeDir } from "./lib";

async function main(): Promise<void> {
  loadEnv();
  const count = Number(process.argv[2] ?? 30);
  const each = BigInt(Number(process.argv[3] ?? 250)) * 100_000_000n;
  const hub = readFileSync(path.join(nodeDir("hub"), "address.txt"), "utf8").trim();
  const tx = await sendCells({ keyFile: path.join(KEYS_DIR, "treasury.key"), ckbRpcUrl: CKB_RPC_URL }, hub, count, each);
  console.log(`sent ${count} cells of ${each / 100_000_000n} CKB to the hub in ${tx}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
