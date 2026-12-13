// M12c evidence: waits until just after the expiry-demo hold's guard time, then prints how the
// hold was resolved (state, reason, times) and reopens the guest's browser to confirm the funds
// came back. Usage: npx tsx scripts/e2e/check-expiry-demo.ts <payment hash> <browser profile>
import Database from "better-sqlite3";
import { call, hubMultiaddr, openHarness, startNode } from "../spikes/browser";
import { loadEnv } from "../nodes/lib";

async function main(): Promise<void> {
  loadEnv();
  const [hash, profile] = process.argv.slice(2);
  if (!hash || !profile) throw new Error("usage: check-expiry-demo.ts <payment hash> <profile>");
  const db = new Database("data/e2e-testnet.db", { readonly: true });
  const read = () =>
    db.prepare("SELECT state, cancel_reason, tlc_expiry, fail_back_at, guard_at, received_at, resolved_at FROM holds WHERE payment_hash = ?").get(hash) as Record<string, number | string | null>;
  const first = read();
  const waitUntil = Number(first.guard_at) + 90_000;
  while (Date.now() < waitUntil) await new Promise((r) => setTimeout(r, 30_000));
  for (let i = 0; i < 20 && read().state !== "cancelled"; i++) await new Promise((r) => setTimeout(r, 15_000));
  const h = read();
  const iso = (v: unknown) => (typeof v === "number" ? new Date(v).toISOString() : String(v));
  console.log(`hold ${hash.slice(0, 12)}: state ${h.state}, reason ${h.cancel_reason}`);
  console.log(`  received ${iso(h.received_at)}; guard ${iso(h.guard_at)}; resolved ${iso(h.resolved_at)}`);
  console.log(`  hub-reported TLC expiry ${iso(h.tlc_expiry)}; fnn fail-back point ${iso(h.fail_back_at)}`);
  if (typeof h.resolved_at === "number" && typeof h.fail_back_at === "number") {
    console.log(`  resolved ${Math.round((h.fail_back_at - h.resolved_at) / 60_000)} min before the fail-back point`);
  }
  const rsvp = db.prepare("SELECT r.state FROM rsvps r JOIN holds h ON h.rsvp_id = r.id WHERE h.payment_hash = ?").get(hash) as { state: string };
  console.log(`  rsvp state ${rsvp.state}`);
  const { ctx, page } = await openHarness(profile);
  try {
    await startNode(page, profile);
    await call(page, "connect_peer", [{ address: (await hubMultiaddr()).addr }]).catch(() => undefined);
    let st = "";
    for (let i = 0; i < 40 && st !== "Failed" && st !== "Success"; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      st = (await call<{ status: string }>(page, "get_payment", [{ payment_hash: hash }])).status;
    }
    console.log(`  guest node payment status after reopening: ${st}`);
    // On an event with no check-ins the guard returns the hold with reason no_checkins.
    const returned = h.state === "cancelled" && (h.cancel_reason === "guard" || h.cancel_reason === "no_checkins") && rsvp.state === "returned";
    console.log(returned && st === "Failed" ? "M12c PASS" : "M12c CHECK");
  } finally {
    await ctx.close();
  }
}

main().catch((e: unknown) => {
  console.error("M12c FAIL", e instanceof Error ? e.message : e);
  process.exit(1);
});
