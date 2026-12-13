// A test env whose hub transport can run a hook in the middle of a call (to interleave a host
// action with startLock's await on the hub), with two receiving nodes picked by URL so a host can
// really switch nodes ("http://sim/host" and "http://sim/host2").
import { loadConfig } from "@/lib/server/config";
import { createContext, createFiberGateway } from "@/lib/server/context";
import { LogSigner, SecretBox } from "@/lib/server/crypto";
import { openDb } from "@/lib/server/db";
import type { FiberTransport } from "@/lib/server/fiber/rpc";
import { SimFiberNetwork } from "@/lib/server/fiber/sim";
import { HOUR, makeClock, testConfigEnv, type TestEnv } from "./ctx";

export interface HookedEnv extends TestEnv {
  /** Runs once, inside the next hub call of this method, before the call answers. */
  onHub(method: string, fn: () => unknown | Promise<unknown>): void;
}

export function makeHookedEnv(opts: { env?: Record<string, string> } = {}): HookedEnv {
  const clock = makeClock();
  const sim = new SimFiberNetwork(() => clock.now());
  const hostNodePubkey = sim.addReceiver("host");
  sim.addReceiver("host2");
  const config = loadConfig(testConfigEnv(opts.env));
  const db = openDb(":memory:");
  const hooks: { method: string; fn: () => unknown | Promise<unknown> }[] = [];
  const inner = sim.transport("hub");
  const hub: FiberTransport = {
    name: "hub",
    call: async <T>(method: string, params: unknown[] = []): Promise<T> => {
      const i = hooks.findIndex((h) => h.method === method);
      if (i >= 0) {
        const [h] = hooks.splice(i, 1);
        await h!.fn();
      }
      return inner.call<T>(method, params);
    },
  };
  const fiber = createFiberGateway({
    mode: "sim",
    hubTransport: hub,
    makeReceiverTransport: (host) => sim.transport(host.node_rpc_url?.endsWith("/host2") ? "host2" : "host"),
    hubTlcExpiryDeltaMs: 4 * HOUR,
  });
  const ctx = createContext({ role: "test", config, db, fiber, clock, box: new SecretBox(config.VOWD_SECRET_KEY), log: new LogSigner(config.VOWD_LOG_KEY) });
  return {
    ctx,
    sim,
    clock,
    hostNodePubkey,
    onHub(method, fn) {
      hooks.push({ method, fn });
    },
  };
}
