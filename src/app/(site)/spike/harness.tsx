"use client";
// Exposes a fiber-js node on window.vowdSpike so Playwright scripts can drive the spikes
// (start with fixed keys, call any RPC, stop). Never shipped: the page 404s without VOWD_SPIKES=1.
import { useEffect, useState } from "react";

type FiberCtor = typeof import("@nervosnetwork/fiber-js").Fiber;
type FiberInstance = InstanceType<FiberCtor>;

interface SpikeApi {
  ready: boolean;
  isolated: boolean;
  start(o: { prefix: string; fiberKeyHex: string; ckbKeyHex: string; ckbRpcUrl: string; bootnode: string; logLevel?: "trace" | "debug" | "info" | "error"; udtWhitelist?: unknown[]; watchtowerUrl?: string }): Promise<unknown>;
  call(method: string, params?: unknown[]): Promise<unknown>;
  stop(): Promise<void>;
}

declare global {
  interface Window {
    vowdSpike?: SpikeApi;
  }
}

const fromHex = (h: string) => Uint8Array.from(h.replace(/^0x/, "").match(/.{2}/g)!.map((b) => parseInt(b, 16)));

export default function SpikeHarness() {
  const [lines, setLines] = useState<string[]>([]);
  useEffect(() => {
    let fiber: FiberInstance | null = null;
    const log = (s: string) => setLines((l) => [...l.slice(-40), `${new Date().toISOString().slice(11, 23)} ${s}`]);
    window.vowdSpike = {
      ready: true,
      isolated: window.crossOriginIsolated,
      async start(o) {
        const { Fiber } = await import("@nervosnetwork/fiber-js");
        const { parseDocument } = await import("yaml");
        fiber = new Fiber();
        const doc = parseDocument(fiber.getDefaultConfig("testnet", o.ckbRpcUrl), { schema: "failsafe" });
        doc.setIn(["fiber", "listening_addr"], "/ip4/127.0.0.1/tcp/8228");
        doc.setIn(["fiber", "bootnode_addrs"], [o.bootnode]);
        doc.setIn(["fiber", "announce_listening_addr"], "false");
        // Extra UDTs (for example Vowd's testnet stablecoin) next to the RUSD entry fiber-js ships.
        for (const entry of o.udtWhitelist ?? []) doc.addIn(["ckb", "udt_whitelist"], doc.createNode(entry));
        if (o.watchtowerUrl) doc.setIn(["fiber", "standalone_watchtower_rpc_url"], o.watchtowerUrl);
        await fiber.start(doc.toString({ lineWidth: 0 }), fromHex(o.fiberKeyHex), fromHex(o.ckbKeyHex), undefined, o.logLevel ?? "info", o.prefix);
        const info = await fiber.invokeCommand("node_info", []);
        log(`started ${JSON.stringify(info).slice(0, 160)}`);
        return info;
      },
      async call(method, params = []) {
        if (!fiber) throw new Error("not started");
        const t = performance.now();
        const res = await fiber.invokeCommand(method, params);
        log(`${method} ${Math.round(performance.now() - t)} ms`);
        return res;
      },
      async stop() {
        await fiber?.stop();
        fiber = null;
        log("stopped");
      },
    };
    log(`harness ready, crossOriginIsolated=${window.crossOriginIsolated}`);
  }, []);
  return (
    <div className="font-mono text-xs">
      <h1 className="mb-2 text-base font-semibold">Fiber spike harness</h1>
      <pre data-testid="log" className="whitespace-pre-wrap">{lines.join("\n")}</pre>
    </div>
  );
}
