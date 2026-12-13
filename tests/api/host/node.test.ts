import { describe, expect, it, vi } from "vitest";
import type { Ctx } from "@/lib/server/context";
import type { HostDto } from "@/lib/shared/api";
import { EgressError, assertPublicUrl, guardedFetch, isBlockedAddress } from "@/lib/server/auth/ssrf";
import type { FiberTransport } from "@/lib/server/fiber/rpc";
import { connectNode, demoNodeRpcUrl, testNodeConnection, useDemoNode, useFallback } from "@/lib/server/services/host-nodes";
import { body, heldGuest, hostEnv, hostRequest, seedEvent, type HostEnv } from "./helpers";

const holder = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/server/context", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/server/context")>();
  return { ...mod, getContext: () => holder.ctx as Ctx };
});

const nodeRoute = await import("@/app/api/host/node/route");
const nodeTestRoute = await import("@/app/api/host/node/test/route");
const fallbackRoute = await import("@/app/api/host/fallback/route");
const meRoute = await import("@/app/api/host/me/route");

const unconnected = { mode: null, node_pubkey: null, node_rpc_url: null, hub_channel_outpoint: null, hub_channel_id: null, is_demo_node: 0 } as const;

function hostCalls(env: HostEnv): string[] {
  return env.sim.calls.filter((c) => c.node === "host").map((c) => c.method);
}

describe("egress guard", () => {
  it("classifies private, loopback, link-local and metadata addresses", () => {
    for (const a of ["127.0.0.1", "10.2.3.4", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.100.100.200", "0.0.0.0", "::1", "fd00:ec2::254", "fe80::1", "::ffff:10.0.0.1", "::ffff:169.254.169.254", "not-an-ip", "::7f00:1", "::a9fe:a9fe"]) {
      expect(isBlockedAddress(a), a).toBe(true);
    }
    for (const a of ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"]) expect(isBlockedAddress(a), a).toBe(false);
  });

  it("refuses non-http schemes, credentials, plain http and private targets; trusts only Vowd's own URL", async () => {
    const bad = [
      "file:///etc/passwd",
      "gopher://example.org/",
      "http://node.example.org:8227",
      "https://user:pass@node.example.org",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.5:8227",
      "https://[::1]:8227",
      "https://[::ffff:a9fe:a9fe]/",
      "https://localhost:41043/",
      "not a url",
    ];
    for (const u of bad) await expect(assertPublicUrl(u), u).rejects.toBeInstanceOf(EgressError);
    expect((await assertPublicUrl("https://1.1.1.1/rpc")).trusted).toBe(false);
    expect((await assertPublicUrl("http://127.0.0.1:41021", { trustedUrls: ["http://127.0.0.1:41021"] })).trusted).toBe(true);
    // Only the exact configured URL is trusted, not its neighbours.
    await expect(assertPublicUrl("http://127.0.0.1:41022", { trustedUrls: ["http://127.0.0.1:41021"] })).rejects.toBeInstanceOf(EgressError);
  });

  it("checks the address again when the socket connects (no DNS rebinding) and never follows redirects", async () => {
    const f = guardedFetch();
    await expect(f("http://127.0.0.1:41043/")).rejects.toMatchObject({ code: "blocked_address" });
    // A host name is resolved by the guarded lookup at connect time: localhost resolves to loopback.
    const err = await f("http://localhost:41043/").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message)).toMatch(/address not allowed/);
  });

  it("the connect route rejects metadata, private and file URLs before any request", async () => {
    const env = hostEnv(unconnected);
    holder.ctx = env.ctx;
    for (const rpcUrl of ["https://169.254.169.254/", "https://10.1.2.3:8227/", "file:///etc/passwd", "http://node.example.org/"]) {
      const res = await nodeRoute.POST(hostRequest(env, "/api/host/node", { body: { rpcUrl, token: "biscuit-token-value" } }));
      expect(res.status, rpcUrl).toBe(400);
      expect((await body<{ error: { code: string } }>(res)).error.code).toBe("bad_node_url");
    }
    const t = await nodeTestRoute.POST(hostRequest(env, "/api/host/node/test", { body: { rpcUrl: "https://192.168.0.10/", token: "x" } }));
    expect(t.status).toBe(400);
    expect(env.sim.calls).toHaveLength(0);
    const host = env.ctx.db.prepare("SELECT mode, node_token_enc FROM hosts WHERE id = ?").get(env.host.id);
    expect(host).toEqual({ mode: null, node_token_enc: null });
  });
});

describe("connection test", () => {
  it("reads node_info, creates a 1 CKB probe hold invoice and cancels it at once", async () => {
    const env = hostEnv(unconnected);
    const out = await testNodeConnection(env.ctx, env.host, { rpcUrl: "https://1.1.1.1/rpc", token: "t" }, { transport: env.sim.transport("host") });
    expect(out.result).toEqual({
      ok: true,
      pubkey: env.hostNodePubkey,
      version: "0.10.1-sim",
      network: "testnet",
      probeInvoice: "created_and_cancelled",
    });
    expect(hostCalls(env)).toEqual(["node_info", "new_invoice", "cancel_invoice", "get_invoice"]);
    // Nothing saved by a test.
    expect(env.ctx.db.prepare("SELECT mode FROM hosts WHERE id = ?").get(env.host.id)).toEqual({ mode: null });
  });

  it("asks a mainnet node for a Fibb invoice (fnn refuses any other currency on mainnet)", async () => {
    const env = hostEnv(unconnected);
    const sim = env.sim.transport("host");
    const currencies: unknown[] = [];
    const mainnetNode: FiberTransport = {
      name: "mainnet-node",
      async call<T>(method: string, params?: unknown[]): Promise<T> {
        if (method === "new_invoice") {
          const currency = (params?.[0] as { currency?: unknown }).currency;
          currencies.push(currency);
          if (currency !== "Fibb") {
            const { FiberRpcError } = await import("@/lib/server/fiber/rpc");
            throw new FiberRpcError(method, "Currency must be Fibb with the chain network", -32602, 200);
          }
          const res = await sim.call<Record<string, unknown>>(method, params);
          return { ...res, invoice_address: `fibb${String(res.invoice_address).slice(4)}` } as T;
        }
        return sim.call<T>(method, params);
      },
    };
    const config = env.ctx.config as { FIBER_MODE: string };
    config.FIBER_MODE = "mainnet";
    try {
      const out = await testNodeConnection(env.ctx, env.host, { rpcUrl: "https://1.1.1.1/", token: "t" }, { transport: mainnetNode });
      expect(currencies).toEqual(["Fibb"]);
      expect(out.result).toMatchObject({ ok: true, probeInvoice: "created_and_cancelled" });
    } finally {
      config.FIBER_MODE = "sim";
    }
  });

  it("reports a node on another network and a token that cannot write invoices", async () => {
    const env = hostEnv(unconnected);
    const sim = env.sim.transport("host");
    const mainnet: FiberTransport = {
      name: "mainnet",
      async call<T>(method: string, params?: unknown[]): Promise<T> {
        const res = await sim.call<Record<string, unknown>>(method, params);
        if (method === "new_invoice") return { ...res, invoice_address: `fibb${String(res.invoice_address).slice(4)}` } as T;
        return res as T;
      },
    };
    const wrongNet = await testNodeConnection(env.ctx, env.host, { rpcUrl: "https://1.1.1.1/", token: "t" }, { transport: mainnet });
    expect(wrongNet.result).toMatchObject({ ok: false, network: "mainnet", probeInvoice: "failed", error: expect.stringMatching(/not on testnet/) });
    expect(hostCalls(env)).toContain("cancel_invoice"); // the probe is still cancelled

    const readOnly: FiberTransport = {
      name: "read-only",
      async call<T>(method: string, params?: unknown[]): Promise<T> {
        if (method === "new_invoice") {
          const { FiberRpcError } = await import("@/lib/server/fiber/rpc");
          throw new FiberRpcError(method, "Unauthorized", -32999, 200);
        }
        return sim.call<T>(method, params);
      },
    };
    const denied = await testNodeConnection(env.ctx, env.host, { rpcUrl: "https://1.1.1.1/", token: "t" }, { transport: readOnly });
    expect(denied.result).toMatchObject({ ok: false, probeInvoice: "failed", error: expect.stringMatching(/refused the access token/) });
  });

  it("connect saves the node, seals the token for this host and finds Vowd's channel to it", async () => {
    const env = hostEnv(unconnected);
    const { result, host } = await connectNode(env.ctx, env.host, { rpcUrl: "https://1.1.1.1/rpc", token: "biscuit-secret" }, { transport: env.sim.transport("host") });
    expect(result).toMatchObject({ ok: true, hubChannelReady: true });
    expect(host.mode).toBe("host_node");
    expect(host.node_pubkey).toBe(env.hostNodePubkey);
    expect(host.is_demo_node).toBe(0);
    expect(host.node_token_enc).not.toContain("biscuit-secret");
    expect(env.ctx.box.open(host.node_token_enc!, `host-token:${host.id}`)).toBe("biscuit-secret");
    expect(host.hub_channel_outpoint).toBeTruthy();
    const audit = env.ctx.db.prepare("SELECT detail FROM audit_log WHERE action = 'node_connected'").get() as { detail: string };
    expect(audit.detail).not.toContain("biscuit-secret");
  });

  it("a failed test saves nothing", async () => {
    const env = hostEnv(unconnected);
    env.sim.faults.set("host", { unreachable: true });
    const { result } = await connectNode(env.ctx, env.host, { rpcUrl: "https://1.1.1.1/rpc", token: "x" }, { transport: env.sim.transport("host") });
    expect(result).toMatchObject({ ok: false, error: "Could not reach your node at that address." });
    expect(env.ctx.db.prepare("SELECT mode, node_token_enc FROM hosts WHERE id = ?").get(env.host.id)).toEqual({ mode: null, node_token_enc: null });
  });

  it("the demo node is labelled as running on Vowd's server", async () => {
    const env = hostEnv(unconnected);
    const { result, host } = await useDemoNode(env.ctx, env.host, { transport: env.sim.transport("host") });
    expect(result.ok).toBe(true);
    expect(host).toMatchObject({ mode: "host_node", is_demo_node: 1, node_rpc_url: demoNodeRpcUrl(env.ctx.config) });
    holder.ctx = env.ctx;
    const me = await body<HostDto>(await meRoute.GET(hostRequest(env, "/api/host/me")));
    expect(me).toMatchObject({ mode: "host_node", isDemoNode: true, hubChannelReady: true });
  });
});

describe("switching receivers", () => {
  it("fallback mode clears the node; refused while guests' holds are live on the host's node", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const ev = seedEvent(env, env.host);
    const g = await heldGuest(env, ev);
    const refused = await fallbackRoute.POST(hostRequest(env, "/api/host/fallback", { body: {} }));
    expect(refused.status).toBe(409);
    expect((await body<{ error: { code: string } }>(refused)).error.code).toBe("live_holds");
    expect(() => useFallback(env.ctx, env.host)).toThrow();

    env.ctx.db.prepare("UPDATE holds SET state = 'cancelled' WHERE id = ?").run(g.holdId);
    const ok = await fallbackRoute.POST(hostRequest(env, "/api/host/fallback", { body: {} }));
    expect(ok.status).toBe(200);
    expect((await body<{ host: HostDto }>(ok)).host).toMatchObject({ mode: "fallback", nodeRpcUrl: null, nodePubkey: null, hubChannelReady: false });
    expect(env.ctx.db.prepare("SELECT node_token_enc FROM hosts WHERE id = ?").get(env.host.id)).toEqual({ node_token_enc: null });
  });

  it("refuses connecting a different node while holds are live on the current one", async () => {
    const env = hostEnv();
    const ev = seedEvent(env, env.host);
    await heldGuest(env, ev);
    const other = env.sim.addReceiver("other-host");
    await expect(
      connectNode(env.ctx, env.host, { rpcUrl: "https://1.1.1.1/rpc", token: "x" }, { transport: env.sim.transport("other-host") }),
    ).rejects.toMatchObject({ status: 409 });
    expect(other).not.toBe(env.hostNodePubkey);
    expect(env.ctx.db.prepare("SELECT node_pubkey FROM hosts WHERE id = ?").get(env.host.id)).toEqual({ node_pubkey: env.hostNodePubkey });
  });

  it("the test route refuses private plain-http targets and is rate-limited per host", async () => {
    const env = hostEnv(unconnected);
    holder.ctx = env.ctx;
    // Plain http to a private address is only allowed for Vowd's own configured node URL.
    for (let i = 0; i < 20; i++) {
      const res = await nodeTestRoute.POST(hostRequest(env, "/api/host/node/test", { body: { rpcUrl: "http://127.0.0.1:41043/", token: "x" } }));
      expect(res.status).toBe(400);
    }
    const limited = await nodeTestRoute.POST(hostRequest(env, "/api/host/node/test", { body: { rpcUrl: "http://127.0.0.1:41043/", token: "x" } }));
    expect(limited.status).toBe(429);
  });
});
