// Waits until the treasury holds testnet CKB: checks the balance every 2 minutes and retries the
// faucet claim every 30 minutes (the faucet limits one claim per IP per 24 hours). Exits 0 once funded.
import path from "node:path";
import { createTreasury } from "../../src/lib/server/ckb/treasury";
import { CKB_RPC_URL, KEYS_DIR, loadEnv } from "./lib";

const FAUCET = "https://faucet-api.nervos.org/claim_events";

async function main(): Promise<void> {
  loadEnv();
  const t = createTreasury({ keyFile: path.join(KEYS_DIR, "treasury.key"), ckbRpcUrl: CKB_RPC_URL });
  const address = await t.address();
  let lastClaim = 0;
  for (;;) {
    const bal = await t.balance().catch(() => 0n);
    if (bal > 0n) {
      console.log(`${new Date().toISOString()} treasury funded: ${bal / 100_000_000n} CKB`);
      return;
    }
    if (Date.now() - lastClaim > 30 * 60_000) {
      lastClaim = Date.now();
      const res = await fetch(FAUCET, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ claim_event: { address_hash: address, amount: "100000" } }),
      }).catch((e: Error) => ({ ok: false, status: 0, text: async () => e.message }));
      const body = await res.text();
      console.log(`${new Date().toISOString()} faucet claim -> ${res.status} ${body.slice(0, 160)}`);
    }
    await new Promise((r) => setTimeout(r, 120_000));
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
