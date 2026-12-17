// The read-only MCP server: the handshake, the tool list, real tool results, and JSON-RPC errors.
import { describe, expect, it } from "vitest";
import { handleMcpGet, handleMcpPost } from "@/lib/server/services/mcp";
import { makeTestEnv, seedEvent, seedHost, seedRsvp } from "../helpers/ctx";

function post(body: unknown, raw?: string): Request {
  return new Request("http://localhost:41041/api/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: raw ?? JSON.stringify(body) });
}

async function call(env: ReturnType<typeof makeTestEnv>, body: unknown) {
  const res = await handleMcpPost(env.ctx, post(body));
  return { status: res.status, body: res.status === 202 ? null : await res.json() };
}

describe("MCP server", () => {
  it("answers initialize with its tools capability and a supported protocol version", async () => {
    const env = makeTestEnv();
    const { body } = await call(env, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    expect(body.result.protocolVersion).toBe("2025-03-26");
    expect(body.result.capabilities.tools).toBeDefined();
    expect(body.result.serverInfo.name).toBe("vowd");
    const unknown = await call(env, { jsonrpc: "2.0", id: 2, method: "initialize", params: { protocolVersion: "1999-01-01" } });
    expect(unknown.body.result.protocolVersion).toBe("2025-06-18");
  });

  it("lists read-only tools with input schemas", async () => {
    const env = makeTestEnv();
    const { body } = await call(env, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    const names = body.result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(["vowd_overview", "list_open_events", "get_event", "get_attendance_log", "network_status", "onchain_proofs", "judge_walkthrough"]);
    for (const t of body.result.tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.annotations.readOnlyHint).toBe(true);
    }
  });

  it("returns real data from the tools", async () => {
    const env = makeTestEnv();
    const host = seedHost(env);
    const ev = seedEvent(env, host, { status: "published", title: "Open meetup" });
    seedRsvp(env, ev, { state: "held" });
    const feed = await call(env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_open_events", arguments: {} } });
    expect(feed.body.result.structuredContent.upcoming[0]).toMatchObject({ slug: ev.slug, title: "Open meetup", seatsTaken: 1 });
    const proofs = await call(env, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "onchain_proofs" } });
    expect(proofs.body.result.structuredContent.proofs.every((p: { url: string }) => p.url.startsWith("https://"))).toBe(true);
    const overview = await call(env, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "vowd_overview", arguments: {} } });
    expect(JSON.parse(overview.body.result.content[0].text).repository).toContain("github.com");
  });

  it("reports a bad argument or an unknown event as a tool error, not a protocol error", async () => {
    const env = makeTestEnv();
    const missing = await call(env, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_event", arguments: {} } });
    expect(missing.body.result.isError).toBe(true);
    const unknown = await call(env, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_event", arguments: { slug: "no-such-event" } } });
    expect(unknown.body.result.isError).toBe(true);
    expect(unknown.body.result.content[0].text).toMatch(/not found/i);
  });

  it("follows JSON-RPC: notifications get 202, batches get arrays, bad input gets errors", async () => {
    const env = makeTestEnv();
    expect((await call(env, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const batch = await call(env, [
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "no/such" },
    ]);
    expect(batch.body).toHaveLength(2);
    expect(batch.body[1].error.code).toBe(-32601);
    const parse = await handleMcpPost(env.ctx, post(null, "{not json"));
    expect(parse.status).toBe(400);
    expect((await parse.json()).error.code).toBe(-32700);
    expect(handleMcpGet(env.ctx).status).toBe(405);
  });
});
