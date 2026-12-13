// Seeds the labelled demo host (its node runs on Vowd's server) and the standing judge event.
// Safe to re-run. Usage: npm run seed
import { getContext } from "../src/lib/server/context";
import { ensureDemoHost, ensureJudgeEvent } from "../src/lib/server/services/judge";

async function main(): Promise<void> {
  const ctx = getContext("script");
  if (ctx.config.FIBER_MODE === "mainnet") {
    console.log("mainnet: no demo host or standing judge event (mainnet events are invite-only, created by listed hosts)");
    return;
  }
  const host = await ensureDemoHost(ctx);
  console.log(`demo host ${host.id}: node ${host.node_pubkey?.slice(0, 16)}..., hub channel ${host.hub_channel_outpoint ? "ready" : "NOT READY (open one with scripts/spikes/run.ts host-channel)"}`);
  const ev = ensureJudgeEvent(ctx, host);
  console.log(`judge event /e/${ev.slug}: ${new Date(ev.starts_at).toISOString()} - ${new Date(ev.ends_at).toISOString()}`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
