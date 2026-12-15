// Vowd's watchtower gateway process (see src/lib/server/watchtower/gateway.ts). Listens on
// loopback behind Caddy: WebSocket at /w/<token> for browser nodes, GET /health for the wallet's
// pre-start check and the operators, GET /s/<token> for a wallet's own watched channels.
//   WATCHTOWER_UPSTREAM_URL=http://<watchtower node RPC> npx tsx src/watchtower/main.ts
// Other settings: HUB_RPC_URL (default http://127.0.0.1:41011), WATCHTOWER_GATEWAY_PORT (41005),
// WATCHTOWER_GATEWAY_DB (./data/watchtower-gateway.db), WATCHTOWER_ALLOWED_ORIGINS (comma list;
// default VOWD_NETWORK_LINKS' sites plus VOWD_PUBLIC_URL).
//
// fiber-js never reconnects its watchtower socket, so this process avoids closing one: it is not
// restarted on deploys (only when its own code changes), and no single client can crash it or
// exhaust its memory.
import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { TOKEN_RE, WatchtowerGateway, ownerOf } from "@/lib/server/watchtower/gateway";

const env = process.env;
const UPSTREAM = env.WATCHTOWER_UPSTREAM_URL;
const HUB = env.HUB_RPC_URL ?? "http://127.0.0.1:41011";
const PORT = Number(env.WATCHTOWER_GATEWAY_PORT ?? 41005);
const DB_PATH = env.WATCHTOWER_GATEWAY_DB ?? "./data/watchtower-gateway.db";
// Guests at one venue share an address, so the per-address cap is generous; idle sockets are cheap.
const MAX_PER_IP = 64;
const MAX_TOTAL = 5000;
/** Messages waiting per connection; a client that sends faster than it is answered is closed. */
const MAX_PENDING = 16;
/** Replies not yet read by the client; past this the client is not reading and is closed. */
const MAX_BUFFERED_BYTES = 1024 * 1024;
/** Preimages older than any hold's TLC expiry (fnn allows at most 14 days) are dropped. */
const PREIMAGE_MAX_AGE_MS = 15 * 24 * 3600_000;

function allowedOrigins(): Set<string> {
  const list = (env.WATCHTOWER_ALLOWED_ORIGINS ?? "").split(",");
  for (const part of (env.VOWD_NETWORK_LINKS ?? "").split(",")) list.push(part.split("=")[1] ?? "");
  list.push(env.VOWD_PUBLIC_URL ?? "");
  return new Set(list.map((o) => o.trim().replace(/\/+$/, "")).filter((o) => /^https?:\/\//.test(o)));
}

function log(line: string): void {
  console.log(`${new Date().toISOString()} [watchtower-gateway] ${line}`);
}

async function rpc(url: string, method: string, params: unknown[], timeoutMs = 10_000): Promise<{ result?: unknown; error?: { code: number; message: string } }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`${method}: HTTP ${res.status}`);
  return (await res.json()) as { result?: unknown; error?: { code: number; message: string } };
}

// Vowd's hub channels. A miss refreshes the list (one shared request at a time, at most once a
// second); a channel the hub is still registering gets two more looks, 2 s apart.
let hubChannels = new Set<string>();
let hubFetchedAt = 0;
let hubFetch: Promise<void> | null = null;
function refreshHub(): Promise<void> {
  if (!hubFetch) {
    hubFetch = (async () => {
      const wait = 1000 - (Date.now() - hubFetchedAt);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const res = await rpc(HUB, "list_channels", [{ include_closed: true }], 5000);
      const list = (res.result as { channels?: { channel_id: string }[] } | undefined)?.channels ?? [];
      hubChannels = new Set(list.map((c) => c.channel_id.toLowerCase()));
      hubFetchedAt = Date.now();
    })().finally(() => (hubFetch = null));
  }
  return hubFetch;
}
async function isHubChannel(channelId: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (hubChannels.has(channelId)) return true;
    if (attempt > 0) await new Promise((r) => setTimeout(r, 2000));
    await refreshHub().catch((e: unknown) => log(`hub list_channels failed: ${e instanceof Error ? e.message : e}`));
  }
  return hubChannels.has(channelId);
}

let upstreamOk = false;
async function checkUpstream(): Promise<void> {
  try {
    upstreamOk = !!(await rpc(UPSTREAM!, "node_info", [], 5000)).result;
  } catch {
    upstreamOk = false;
  }
}

function clientIp(req: IncomingMessage): string {
  // Caddy, the only proxy in front, sets X-Forwarded-For to the address it saw (the last entry is
  // always Caddy's own view, whatever a client sent); the socket itself is loopback.
  const fwd = req.headers["x-forwarded-for"];
  const parts = (Array.isArray(fwd) ? fwd.join(",") : (fwd ?? "")).split(",").map((s) => s.trim()).filter(Boolean);
  return parts[parts.length - 1] || req.socket.remoteAddress || "unknown";
}

function json(res: import("node:http").ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "access-control-allow-origin": "*", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

async function main(): Promise<void> {
  if (!UPSTREAM) throw new Error("WATCHTOWER_UPSTREAM_URL is required");
  // A backstop: one bad client must never take every guest's link down.
  process.on("uncaughtException", (err) => log(`uncaught: ${err instanceof Error ? err.message : err}`));
  process.on("unhandledRejection", (err) => log(`unhandled: ${err instanceof Error ? err.message : err}`));

  mkdirSync(path.dirname(path.resolve(DB_PATH)), { recursive: true });
  const db = new Database(DB_PATH);
  db.pragma("busy_timeout = 5000");
  const gw = new WatchtowerGateway({
    db,
    upstream: (body) => rpc(UPSTREAM, body.method, body.params),
    isHubChannel,
    log,
  });
  const origins = allowedOrigins();
  await checkUpstream();
  setInterval(() => void checkUpstream(), 30_000).unref();
  setInterval(() => {
    void (async () => {
      const old = gw.expiredPreimages(Date.now() - PREIMAGE_MAX_AGE_MS);
      for (const hash of old) await gw.dropPreimage(hash);
      if (old.length) log(`dropped ${old.length} expired preimage(s)`);
    })().catch((e: unknown) => log(`preimage expiry failed: ${e instanceof Error ? e.message : e}`));
  }, 3600_000).unref();

  const perIp = new Map<string, number>();
  let total = 0;
  const wss = new WebSocketServer({ noServer: true, maxPayload: gw.limits.maxMessageBytes });
  wss.on("error", (err) => log(`server error: ${err.message}`));

  const server = createServer((req, res) => {
    const url = req.url ?? "";
    if (req.method === "GET" && url === "/health") return json(res, upstreamOk ? 200 : 503, { ok: upstreamOk, ...gw.stats(), connections: total });
    const status = /^\/s\/([^/?#]+)$/.exec(url);
    if (req.method === "GET" && status && TOKEN_RE.test(status[1]!)) return json(res, 200, { ok: upstreamOk, channels: gw.watchedChannels(ownerOf(status[1]!)) });
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  });
  server.on("clientError", (_err, socket) => socket.destroy());

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const m = /^\/w\/([^/?#]+)$/.exec(req.url ?? "");
    const token = m?.[1] ?? "";
    const origin = String(req.headers.origin ?? "").replace(/\/+$/, "");
    const ip = clientIp(req);
    const refuse = (status: number, why: string) => {
      socket.end(`HTTP/1.1 ${status} ${why}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    if (!TOKEN_RE.test(token)) return refuse(404, "Not Found");
    if (origins.size && !origins.has(origin)) return refuse(403, "Forbidden");
    if (total >= MAX_TOTAL || (perIp.get(ip) ?? 0) >= MAX_PER_IP) return refuse(429, "Too Many Requests");
    wss.handleUpgrade(req, socket, head, (ws: WebSocket) => {
      total++;
      perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
      const session = gw.session(token);
      let alive = true;
      let pending = 0;
      let queue = Promise.resolve();
      // Invalid UTF-8, an oversized frame or a reset: close this socket only.
      ws.on("error", () => ws.terminate());
      ws.on("pong", () => (alive = true));
      const ping = setInterval(() => {
        if (!alive) return ws.terminate();
        alive = false;
        ws.ping();
      }, 30_000);
      const send = (reply: string) => {
        if (ws.readyState !== ws.OPEN) return;
        if (ws.bufferedAmount > MAX_BUFFERED_BYTES) return ws.terminate();
        ws.send(reply);
      };
      ws.on("message", (data) => {
        if (pending >= MAX_PENDING) return ws.close(1008, "too many pending calls");
        if (!session.admit()) return send(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32005, message: "rate limited" } }));
        const raw = Buffer.isBuffer(data) ? data.toString("utf8") : Array.isArray(data) ? Buffer.concat(data).toString("utf8") : Buffer.from(data).toString("utf8");
        pending++;
        // One call at a time per connection, in order: channel states must reach fnn in sequence.
        queue = queue
          .then(async () => send(await session.handle(raw, true)))
          .catch((e: unknown) => log(`call failed: ${e instanceof Error ? e.message : e}`))
          .finally(() => pending--);
      });
      ws.on("close", () => {
        clearInterval(ping);
        total--;
        const n = (perIp.get(ip) ?? 1) - 1;
        if (n <= 0) perIp.delete(ip);
        else perIp.set(ip, n);
      });
    });
  });

  server.listen(PORT, "127.0.0.1", () => log(`listening on 127.0.0.1:${PORT}; upstream ${upstreamOk ? "ok" : "DOWN"}; origins ${[...origins].join(" ") || "any"}`));
  const stop = () => {
    server.close();
    wss.close();
    db.close();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
