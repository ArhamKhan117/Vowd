// Liveness for the web app, its database, the hub node and the worker (by its heartbeat).
import { getContext } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import type { NodeInfoResult } from "@/lib/server/fiber/types";

const HUB_TIMEOUT_MS = 3_000;

export const GET = handle(async () => {
  const ctx = getContext();
  const db = (ctx.db.prepare("SELECT 1 AS ok").get() as { ok: number }).ok === 1;
  let hub: { ok: boolean; pubkey?: string };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const info = await Promise.race([
      ctx.fiber.hub.transport.call<NodeInfoResult>("node_info", [], { timeoutMs: HUB_TIMEOUT_MS }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), HUB_TIMEOUT_MS);
      }),
    ]);
    hub = { ok: true, pubkey: info.pubkey };
  } catch {
    hub = { ok: false };
  } finally {
    clearTimeout(timer);
  }
  const beat = ctx.db.prepare("SELECT value FROM system_state WHERE key = 'worker_heartbeat'").get() as { value: string } | undefined;
  const parsed = beat ? (/^\d+$/.test(beat.value) ? Number(beat.value) : Date.parse(beat.value)) : NaN;
  return json({
    ok: db && hub.ok,
    mode: ctx.config.FIBER_MODE,
    db,
    hub,
    worker: { heartbeatAt: Number.isFinite(parsed) ? parsed : null },
  });
});
