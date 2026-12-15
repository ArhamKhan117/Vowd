// The gateway in front of Vowd's watchtower (an fnn node with only its watchtower and info RPC
// on). A guest's browser node (fiber-js, `standalone_watchtower_rpc_url`) streams its channel
// states here over a WebSocket, so the channel stays watched after the tab closes.
//
// fnn's watchtower tells callers apart only by a Biscuit token, which a browser node cannot send,
// so without this gateway any caller could replace or delete another guest's watch. The gateway:
// - takes a per-wallet token in the URL (/w/<token>, derived from the wallet's own key, never
//   sent anywhere else) and stores only its hash;
// - forwards only the watchtower methods, one JSON-RPC call per message, size-capped;
// - accepts a channel only if Vowd's hub has a channel with that id (every guest channel is with
//   the hub), so nobody can fill the watchtower with made-up channels;
// - binds each channel and preimage to the first token that registers it and refuses every other
//   token's calls for it;
// - rate-limits per connection and caps channels per token.
// Nothing here can block a hold, a release or a settlement: a refused or failed call is logged by
// the browser node and its built-in watchtower keeps working while the tab is open.
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";

export const WATCHTOWER_METHODS = [
  "create_watch_channel",
  "remove_watch_channel",
  "update_revocation",
  "update_pending_remote_settlement",
  "update_local_settlement",
  "create_preimage",
  "remove_preimage",
] as const;
export type WatchtowerMethod = (typeof WATCHTOWER_METHODS)[number];

export const TOKEN_RE = /^[0-9a-f]{48}$/;

export interface GatewayLimits {
  maxMessageBytes: number;
  maxChannelsPerToken: number;
  maxPreimagesPerToken: number;
  /** Across all wallets, so nobody can grow the watchtower's store without bound. */
  maxChannelsTotal: number;
  maxPreimagesTotal: number;
  /** Calls per connection per minute. */
  callsPerMinute: number;
}

export const DEFAULT_LIMITS: GatewayLimits = {
  maxMessageBytes: 512 * 1024,
  maxChannelsPerToken: 8,
  maxPreimagesPerToken: 200,
  maxChannelsTotal: 5000,
  maxPreimagesTotal: 50_000,
  callsPerMinute: 600,
};

export interface GatewayDeps {
  db: Database.Database;
  /** Sends one JSON-RPC request body to the watchtower node and returns its parsed response. */
  upstream: (body: { jsonrpc: "2.0"; id: number; method: string; params: unknown[] }) => Promise<{ result?: unknown; error?: { code: number; message: string } }>;
  /** True when Vowd's hub has a channel with this id (any state). */
  isHubChannel: (channelId: string) => Promise<boolean>;
  now?: () => number;
  limits?: Partial<GatewayLimits>;
  log?: (line: string) => void;
}

interface RpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

const HEX32 = /^0x[0-9a-f]{64}$/;

export function migrateGatewayDb(db: Database.Database): void {
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS watch_channels (
      channel_id TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      removed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS watch_channels_owner ON watch_channels(owner);
    CREATE TABLE IF NOT EXISTS watch_preimages (
      payment_hash TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS watch_preimages_owner ON watch_preimages(owner);
  `);
}

export function ownerOf(token: string): string {
  return createHash("sha256").update(`vowd-watchtower-owner:${token}`).digest("hex");
}

class Refusal extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

/** One WebSocket connection's view: its token and its rate budget. */
export class GatewaySession {
  private windowStart = 0;
  private calls = 0;
  readonly owner: string;

  constructor(
    private readonly gw: WatchtowerGateway,
    token: string,
  ) {
    if (!TOKEN_RE.test(token)) throw new Error("bad token");
    this.owner = ownerOf(token);
  }

  /** Counts one arriving message against the per-minute budget; false when over it. */
  admit(): boolean {
    const now = this.gw.now();
    if (now - this.windowStart >= 60_000) {
      this.windowStart = now;
      this.calls = 0;
    }
    this.calls++;
    return this.calls <= this.gw.limits.callsPerMinute;
  }

  /**
   * Handles one incoming message; returns the JSON reply (always one, even for a refusal). The
   * server counts a message when it arrives (`admitted`); otherwise it is counted here.
   */
  async handle(raw: string, admitted = false): Promise<string> {
    const withinBudget = admitted || this.admit();
    let id: unknown = null;
    try {
      if (Buffer.byteLength(raw) > this.gw.limits.maxMessageBytes) throw new Refusal(-32600, "message too large");
      let req: RpcRequest;
      try {
        req = JSON.parse(raw) as RpcRequest;
      } catch {
        throw new Refusal(-32700, "parse error");
      }
      if (!req || typeof req !== "object" || Array.isArray(req)) throw new Refusal(-32600, "one JSON-RPC call per message");
      id = typeof req.id === "number" || typeof req.id === "string" ? req.id : null;
      if (!withinBudget) throw new Refusal(-32005, "rate limited");
      const result = await this.gw.call(this.owner, req);
      return JSON.stringify({ jsonrpc: "2.0", id, result });
    } catch (err) {
      const code = err instanceof Refusal ? err.code : -32603;
      const message = err instanceof Error ? err.message : String(err);
      return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
    }
  }
}

export class WatchtowerGateway {
  readonly limits: GatewayLimits;
  readonly now: () => number;
  private nextId = 1;
  private readonly log: (line: string) => void;

  constructor(private readonly deps: GatewayDeps) {
    migrateGatewayDb(deps.db);
    this.limits = { ...DEFAULT_LIMITS, ...deps.limits };
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => undefined);
  }

  session(token: string): GatewaySession {
    return new GatewaySession(this, token);
  }

  /** Active watches and distinct wallets, for health checks (counts only). */
  stats(): { channels: number; wallets: number } {
    const row = this.deps.db
      .prepare("SELECT COUNT(*) AS channels, COUNT(DISTINCT owner) AS wallets FROM watch_channels WHERE removed_at IS NULL")
      .get() as { channels: number; wallets: number };
    return row;
  }

  /** Channel ids this wallet has under watch (the wallet panel shows "watched" only for these). */
  watchedChannels(owner: string): string[] {
    return (this.deps.db.prepare("SELECT channel_id FROM watch_channels WHERE owner = ? AND removed_at IS NULL").all(owner) as { channel_id: string }[]).map((r) => r.channel_id);
  }

  /** Preimages registered before `cutoff` (ms), oldest first: past any hold's TLC expiry, safe to drop. */
  expiredPreimages(cutoff: number, limit = 500): string[] {
    return (this.deps.db.prepare("SELECT payment_hash FROM watch_preimages WHERE created_at < ? ORDER BY created_at LIMIT ?").all(cutoff, limit) as { payment_hash: string }[]).map((r) => r.payment_hash);
  }

  /** Drops an expired preimage here and at the watchtower (best effort there). */
  async dropPreimage(hash: string): Promise<void> {
    await this.forward("remove_preimage", [{ payment_hash: hash }]).catch(() => undefined);
    this.deps.db.prepare("DELETE FROM watch_preimages WHERE payment_hash = ?").run(hash);
  }

  async call(owner: string, req: RpcRequest): Promise<unknown> {
    const method = req.method;
    if (typeof method !== "string" || !(WATCHTOWER_METHODS as readonly string[]).includes(method)) throw new Refusal(-32601, "method not allowed");
    const params = Array.isArray(req.params) ? req.params : req.params && typeof req.params === "object" ? [req.params] : [];
    const p = (params[0] ?? {}) as Record<string, unknown>;
    const db = this.deps.db;
    const now = this.now();
    const m = method as WatchtowerMethod;
    const count = (sql: string, ...args: unknown[]) => (db.prepare(sql).get(...args) as { n: number }).n;

    // Every check and the claim on a row happen synchronously before any await, so two calls can
    // never both pass an ownership or cap check; a claim whose forward fails is given back.
    if (m === "create_preimage" || m === "remove_preimage") {
      const hash = String(p.payment_hash ?? "").toLowerCase();
      if (!HEX32.test(hash)) throw new Refusal(-32602, "payment_hash required");
      const row = db.prepare("SELECT owner FROM watch_preimages WHERE payment_hash = ?").get(hash) as { owner: string } | undefined;
      if (row && row.owner !== owner) throw new Refusal(-32003, "not yours");
      if (m === "remove_preimage") {
        if (!row) throw new Refusal(-32003, "not yours");
        const result = await this.forward(m, params);
        db.prepare("DELETE FROM watch_preimages WHERE payment_hash = ? AND owner = ?").run(hash, owner);
        return result;
      }
      if (row) return this.forward(m, params);
      // Only a wallet with a watched channel registers preimages (they settle its channel's TLCs).
      if (count("SELECT COUNT(*) AS n FROM watch_channels WHERE owner = ? AND removed_at IS NULL", owner) === 0) throw new Refusal(-32001, "no watched channel for this wallet");
      if (count("SELECT COUNT(*) AS n FROM watch_preimages WHERE owner = ?", owner) >= this.limits.maxPreimagesPerToken) throw new Refusal(-32004, "too many preimages for this wallet");
      if (count("SELECT COUNT(*) AS n FROM watch_preimages") >= this.limits.maxPreimagesTotal) throw new Refusal(-32004, "watchtower is full");
      db.prepare("INSERT INTO watch_preimages (payment_hash, owner, created_at) VALUES (?, ?, ?)").run(hash, owner, now);
      try {
        return await this.forward(m, params);
      } catch (err) {
        db.prepare("DELETE FROM watch_preimages WHERE payment_hash = ? AND owner = ?").run(hash, owner);
        throw err;
      }
    }

    const channelId = String(p.channel_id ?? "").toLowerCase();
    if (!HEX32.test(channelId)) throw new Refusal(-32602, "channel_id required");
    const read = () => db.prepare("SELECT owner, removed_at FROM watch_channels WHERE channel_id = ?").get(channelId) as { owner: string; removed_at: number | null } | undefined;
    const row = read();
    if (row && row.owner !== owner) throw new Refusal(-32003, "not yours");

    if (m === "create_watch_channel") {
      const live = !!row && row.removed_at === null;
      if (!live) {
        const capCheck = () => {
          if (count("SELECT COUNT(*) AS n FROM watch_channels WHERE owner = ? AND removed_at IS NULL", owner) >= this.limits.maxChannelsPerToken) throw new Refusal(-32004, "too many channels for this wallet");
          if (count("SELECT COUNT(*) AS n FROM watch_channels WHERE removed_at IS NULL") >= this.limits.maxChannelsTotal) throw new Refusal(-32004, "watchtower is full");
        };
        capCheck();
        if (!(await this.deps.isHubChannel(channelId))) throw new Refusal(-32002, "not a channel with Vowd's hub");
        // Re-checked after the await, then claimed in the same synchronous step.
        const again = read();
        if (again && again.owner !== owner) throw new Refusal(-32003, "not yours");
        if (!again || again.removed_at !== null) capCheck();
        db.prepare(
          `INSERT INTO watch_channels (channel_id, owner, created_at, updated_at, removed_at) VALUES (?, ?, ?, ?, NULL)
           ON CONFLICT(channel_id) DO UPDATE SET updated_at = excluded.updated_at, removed_at = NULL`,
        ).run(channelId, owner, now, now);
        try {
          const result = await this.forward(m, params);
          this.log(`watch ${channelId.slice(0, 12)} added`);
          return result;
        } catch (err) {
          if (!again) db.prepare("DELETE FROM watch_channels WHERE channel_id = ? AND owner = ?").run(channelId, owner);
          else db.prepare("UPDATE watch_channels SET removed_at = ? WHERE channel_id = ?").run(again.removed_at, channelId);
          throw err;
        }
      }
      const result = await this.forward(m, params);
      db.prepare("UPDATE watch_channels SET updated_at = ? WHERE channel_id = ?").run(now, channelId);
      return result;
    }

    if (!row || row.removed_at !== null) throw new Refusal(-32001, "channel is not watched");
    const result = await this.forward(m, params);
    if (m === "remove_watch_channel") {
      db.prepare("UPDATE watch_channels SET removed_at = ?, updated_at = ? WHERE channel_id = ?").run(now, now, channelId);
      this.log(`watch ${channelId.slice(0, 12)} removed`);
    } else {
      db.prepare("UPDATE watch_channels SET updated_at = ? WHERE channel_id = ?").run(now, channelId);
    }
    return result;
  }

  private async forward(method: string, params: unknown[]): Promise<unknown> {
    const res = await this.deps.upstream({ jsonrpc: "2.0", id: this.nextId++, method, params });
    if (res.error) throw new Refusal(res.error.code, res.error.message);
    return res.result ?? null;
  }
}
