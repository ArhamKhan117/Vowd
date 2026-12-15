// The real gateway process (src/watchtower/main.ts) under hostile clients: no single client may
// crash it, grow its memory without bound or get past the origin check. Ports 41056 (a fake fnn
// for the watchtower and the hub) and 41057 (the gateway).
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";

const FAKE = 41056;
const PORT = 41057;
const ORIGIN = "http://localhost:41041";
const TOKEN = "c".repeat(48);
let fake: Server;
let gw: ChildProcess;
let dir: string;
let exited = false;

function rpcFake(): Server {
  return createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      const { id, method } = JSON.parse(body) as { id: number; method: string };
      const result = method === "node_info" ? { pubkey: "02" } : method === "list_channels" ? { channels: [] } : null;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  }).listen(FAKE, "127.0.0.1");
}

async function health(): Promise<number> {
  return (await fetch(`http://127.0.0.1:${PORT}/health`)).status;
}

function open(origin = ORIGIN): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/w/${TOKEN}`, { headers: { origin } });
    ws.on("open", () => resolve(ws));
    ws.on("error", reject);
  });
}

function closed(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => ws.on("close", (code) => resolve(code)));
}

beforeAll(async () => {
  fake = rpcFake();
  dir = mkdtempSync(path.join(os.tmpdir(), "vowd-gw-"));
  gw = spawn("npx", ["tsx", "src/watchtower/main.ts"], {
    env: {
      ...process.env,
      WATCHTOWER_UPSTREAM_URL: `http://127.0.0.1:${FAKE}`,
      HUB_RPC_URL: `http://127.0.0.1:${FAKE}`,
      WATCHTOWER_GATEWAY_PORT: String(PORT),
      WATCHTOWER_GATEWAY_DB: path.join(dir, "gw.db"),
      WATCHTOWER_ALLOWED_ORIGINS: ORIGIN,
      VOWD_NETWORK_LINKS: "",
      VOWD_PUBLIC_URL: ORIGIN,
    },
    stdio: "ignore",
  });
  gw.on("exit", () => (exited = true));
  for (let i = 0; i < 100; i++) {
    try {
      if ((await health()) === 200) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("gateway did not start");
}, 30_000);

afterAll(() => {
  gw?.kill("SIGTERM");
  fake?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("watchtower gateway process", () => {
  it("survives an invalid UTF-8 frame and an oversized frame, closing only that socket", async () => {
    const a = await open();
    const ca = closed(a);
    // A masked text frame whose payload is not UTF-8.
    (a as unknown as { _socket: { write(b: Buffer): void } })._socket.write(Buffer.from([0x81, 0x82, 1, 2, 3, 4, 0xff ^ 1, 0xfe ^ 2]));
    await ca;
    const b = await open();
    const cb = closed(b);
    b.send("x".repeat(600 * 1024));
    await cb;
    await new Promise((r) => setTimeout(r, 300));
    expect(exited).toBe(false);
    expect(await health()).toBe(200);
  });

  it("closes a connection that queues calls faster than they are answered", async () => {
    const ws = await open();
    const code = closed(ws);
    // A made-up channel keeps the head of the queue busy looking for it at the hub.
    const create = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "create_watch_channel", params: [{ channel_id: `0x${"e".repeat(64)}` }] });
    for (let i = 0; i < 100; i++) ws.send(create);
    expect(await code).toBe(1008);
    expect(exited).toBe(false);
    expect(await health()).toBe(200);
  });

  it("refuses another origin and a malformed token, and tells a wallet only its own channels", async () => {
    await expect(open("https://evil.example")).rejects.toThrow(/403/);
    await expect(new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}/w/short`, { headers: { origin: ORIGIN } });
      ws.on("open", resolve);
      ws.on("error", reject);
    })).rejects.toThrow(/404/);
    const status = (await (await fetch(`http://127.0.0.1:${PORT}/s/${TOKEN}`)).json()) as { channels: string[] };
    expect(status.channels).toEqual([]);
  });
});
