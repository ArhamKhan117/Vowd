// Claims testnet CKB from the official Nervos Pudge faucet (faucet.nervos.org) into the
// treasury, then tops up Vowd's hub and host nodes from the treasury.
// The faucet allows claims of 10,000 or 100,000 CKB and caps each address at 300,000 CKB a month.
// Usage: npm run faucet [-- --claim 100000] [--fund-nodes]
import { readFileSync } from "node:fs";
import path from "node:path";
import { createTreasury } from "../../src/lib/server/ckb/treasury";
import { CKB_RPC_URL, KEYS_DIR, NODES, fmtCkb, loadEnv, nodeDir } from "./lib";

const FAUCET_API = "https://faucet-api.nervos.org";
const CKB = 100_000_000n;

/** On-chain targets for our own nodes: the hub funds guest channels and the hub-to-host channel. */
const NODE_TARGETS: Record<string, bigint> = { hub: 20_000n * CKB, host: 1_000n * CKB };

async function remaining(address: string): Promise<number | null> {
  const res = await fetch(`${FAUCET_API}/claim_events?address_hash=${encodeURIComponent(address)}`);
  if (!res.ok) return null;
  const body = (await res.json()) as { userAccount?: { remaining?: number } };
  return typeof body.userAccount?.remaining === "number" ? body.userAccount.remaining : null;
}

async function claim(address: string, amount: number): Promise<void> {
  const res = await fetch(`${FAUCET_API}/claim_events`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ claim_event: { address_hash: address, amount: String(amount) } }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Faucet refused (${res.status}): ${text.slice(0, 300)}`);
  }
  console.log(`Faucet accepted a claim of ${amount.toLocaleString()} CKB; it lands after the faucet's next batch.`);
}

async function main(): Promise<void> {
  loadEnv();
  const treasury = createTreasury({ keyFile: path.join(KEYS_DIR, "treasury.key"), ckbRpcUrl: CKB_RPC_URL });
  const address = await treasury.address();
  console.log(`Treasury ${address}`);
  console.log(`  balance ${fmtCkb(await treasury.balance())}`);
  const left = await remaining(address);
  console.log(`  faucet allowance left this month: ${left === null ? "unknown" : left.toLocaleString() + " CKB"}`);

  const claimIdx = process.argv.indexOf("--claim");
  if (claimIdx > 0) {
    const amount = Number(process.argv[claimIdx + 1] ?? 100000);
    if (![10000, 100000].includes(amount)) throw new Error("The faucet only accepts 10000 or 100000");
    if (left !== null && left < amount) throw new Error(`Only ${left} CKB left this month for the treasury address`);
    await claim(address, amount);
  }

  if (process.argv.includes("--fund-nodes")) {
    for (const [name, target] of Object.entries(NODE_TARGETS)) {
      const nodeAddress = readFileSync(path.join(nodeDir(name as keyof typeof NODES), "address.txt"), "utf8").trim();
      const client = await import("@ckb-ccc/core");
      const c = new client.ccc.ClientPublicTestnet({ url: CKB_RPC_URL });
      const { script } = await client.ccc.Address.fromString(nodeAddress, c);
      const have = BigInt(await c.getBalanceSingle(script));
      if (have >= target) {
        console.log(`${name}: has ${fmtCkb(have)}, target ${fmtCkb(target)}; no top-up`);
        continue;
      }
      const tx = await treasury.send(nodeAddress, target - have);
      console.log(`${name}: sent ${fmtCkb(target - have)} in ${tx}`);
    }
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
