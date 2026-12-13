// Tiny loopback-only HTTP endpoint for supervisors and the admin page: GET /health returns the
// worker's phase and the last run of every job. It carries counts and notes, never secrets.
import { createServer, type Server } from "node:http";

export interface HealthServerOptions {
  port: number;
  host?: string;
  snapshot: () => unknown;
  log?: (line: string) => void;
}

/** Starts the server; resolves null (and logs) if the port is taken, since jobs matter more. */
export function startHealthServer(opts: HealthServerOptions): Promise<Server | null> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      let body: string;
      try {
        body = JSON.stringify(opts.snapshot());
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : "snapshot failed" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(body);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not found" }));
  });
  return new Promise((resolve) => {
    const onError = (err: NodeJS.ErrnoException) => {
      opts.log?.(`health server not started on ${opts.host ?? "127.0.0.1"}:${opts.port}: ${err.code ?? err.message}`);
      resolve(null);
    };
    server.once("error", onError);
    server.listen(opts.port, opts.host ?? "127.0.0.1", () => {
      server.off("error", onError);
      resolve(server);
    });
  });
}

export function closeServer(server: Server | null): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}
