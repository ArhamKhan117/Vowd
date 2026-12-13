// Host sign-in by email link and cookie sessions. Only SHA-256 hashes of link and session secrets
// are stored, so a database leak cannot be replayed as a login. Host mutations must also carry the
// session's CSRF token and a same-origin Origin header; requireHost enforces both for any method
// that is not a safe read, so a route cannot forget them.
import { z } from "zod";
import type { HostDto } from "@/lib/shared/api";
import { audit } from "../audit";
import type { Ctx } from "../context";
import { randomId, safeEqual, sha256Hex } from "../crypto";
import { tx } from "../db";
import type { HostRow } from "../db/rows";
import { HttpError, assertSameOrigin, rateLimit } from "../http";
import { deliverEmailNow, devMailboxShowsSignInLinks, mailTemplates, publicBase, queueEmail } from "../services/mail";
import { readCookie } from "./cookies";
import { hostAllowed } from "../services/network-limits";

export const SESSION_COOKIE = "vowd_session";
export const CSRF_HEADER = "x-csrf-token";
export const MAGIC_LINK_TTL_MS = 15 * 60_000;
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export const loginSchema = z.object({ email: z.string().trim().toLowerCase().max(254).pipe(z.email()) });

export interface LoginResponse {
  sent: true;
  /** Present only while email is mocked on a local machine: where the sign-in email can be read. */
  devMailbox?: string;
  /** Present when email is mocked and the link is not shown anywhere (the hosted demo uses demo accounts). */
  emailOff?: true;
}

interface SessionRow {
  token_hash: string;
  host_id: string;
  csrf_token: string;
  expires_at: number;
  created_at: number;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Starts an email sign-in. The response is identical whether or not a host exists for the email,
 * and the host row is created only once the link is used (the address is then proven).
 */
export async function requestMagicLink(ctx: Ctx, rawEmail: string, ip: string): Promise<LoginResponse> {
  const email = normalizeEmail(rawEmail);
  rateLimit(ctx, `login:ip:${ip}`, 10, 15 * 60_000);
  rateLimit(ctx, `login:email:${sha256Hex(email)}`, 5, 15 * 60_000);
  // Deployments with a host allowlist (always mainnet) answer the same for everyone, so the list
  // cannot be probed, but only send a link to a listed address.
  if (!hostAllowed(ctx, email)) {
    audit(ctx, "system", "login", sha256Hex(email).slice(0, 16), "refused_not_allowlisted", {});
    return loginAnswer(ctx);
  }
  const token = randomId(32);
  const now = ctx.clock.now();
  const emailId = tx(ctx.db, () => {
    ctx.db.prepare("DELETE FROM magic_links WHERE expires_at < ?").run(now - 24 * 60 * 60_000);
    const host = ctx.db.prepare("SELECT id FROM hosts WHERE email = ?").get(email) as { id: string } | undefined;
    ctx.db
      .prepare("INSERT INTO magic_links (token_hash, email, host_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(sha256Hex(token), email, host?.id ?? null, now + MAGIC_LINK_TTL_MS, now);
    const url = `${publicBase(ctx.config)}/auth/callback?token=${encodeURIComponent(token)}`;
    return queueEmail(ctx, { to: email, kind: "magic_link", ...mailTemplates.magicLink({ url, ttlMinutes: MAGIC_LINK_TTL_MS / 60_000 }) });
  });
  // Best effort: the worker delivers anything this misses.
  await deliverEmailNow(ctx, emailId).catch(() => false);
  return loginAnswer(ctx);
}

/** The same answer whether or not a link was sent, so nobody can probe who may sign in. */
function loginAnswer(ctx: Pick<Ctx, "config">): LoginResponse {
  // A public dev mailbox never lists sign-in links, so it is only offered where it shows them.
  if (devMailboxShowsSignInLinks(ctx.config)) return { sent: true, devMailbox: "/dev/mailbox" };
  if (ctx.config.MAIL_PROVIDER === "dev") return { sent: true, emailOff: true };
  return { sent: true };
}

export interface NewSession {
  token: string;
  csrfToken: string;
  expiresAt: number;
  host: HostRow;
}

/** Verifies and burns a sign-in link, creating the host on its first sign-in. Null if invalid. */
export function consumeMagicLink(ctx: Pick<Ctx, "db" | "clock">, token: string): NewSession | null {
  if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) return null;
  const now = ctx.clock.now();
  return tx(ctx.db, () => {
    const hash = sha256Hex(token);
    const link = ctx.db.prepare("SELECT * FROM magic_links WHERE token_hash = ?").get(hash) as
      | { email: string; expires_at: number; used_at: number | null }
      | undefined;
    if (!link || link.used_at !== null || link.expires_at <= now) return null;
    const burned = ctx.db.prepare("UPDATE magic_links SET used_at = ? WHERE token_hash = ? AND used_at IS NULL").run(now, hash);
    if (burned.changes !== 1) return null;
    let host = ctx.db.prepare("SELECT * FROM hosts WHERE email = ?").get(link.email) as HostRow | undefined;
    if (!host) {
      const id = randomId();
      ctx.db.prepare("INSERT INTO hosts (id, email, name, created_at) VALUES (?, ?, '', ?)").run(id, link.email, now);
      host = ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(id) as HostRow;
      audit(ctx, `host:${id}`, "host", id, "created", {});
    }
    const session = createSession(ctx, host.id);
    audit(ctx, `host:${host.id}`, "host", host.id, "signed_in", {});
    return { ...session, host };
  });
}

export function createSession(ctx: Pick<Ctx, "db" | "clock">, hostId: string): Omit<NewSession, "host"> {
  const token = randomId(32);
  const csrfToken = randomId(24);
  const now = ctx.clock.now();
  const expiresAt = now + SESSION_TTL_MS;
  ctx.db.prepare("DELETE FROM host_sessions WHERE expires_at < ?").run(now);
  ctx.db
    .prepare("INSERT INTO host_sessions (token_hash, host_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(sha256Hex(token), hostId, csrfToken, expiresAt, now);
  return { token, csrfToken, expiresAt };
}

export interface HostSession {
  host: HostRow;
  csrfToken: string;
  tokenHash: string;
}

export function readHostSession(ctx: Pick<Ctx, "db" | "clock">, req: Request): HostSession | null {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token || token.length > 200) return null;
  const hash = sha256Hex(token);
  const row = ctx.db.prepare("SELECT * FROM host_sessions WHERE token_hash = ?").get(hash) as SessionRow | undefined;
  if (!row || row.expires_at <= ctx.clock.now()) return null;
  const host = ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(row.host_id) as HostRow | undefined;
  if (!host) return null;
  return { host, csrfToken: row.csrf_token, tokenHash: hash };
}

/**
 * Authenticates a host request. For anything but GET/HEAD/OPTIONS it also requires the session's
 * CSRF token in `x-csrf-token` and a same-origin Origin header.
 */
export function requireHostSession(ctx: Pick<Ctx, "db" | "clock" | "config">, req: Request): HostSession {
  const session = readHostSession(ctx, req);
  if (!session) throw new HttpError(401, "signed_out", "Please sign in again.");
  if (!SAFE_METHODS.has(req.method.toUpperCase())) {
    assertSameOrigin(ctx, req);
    const sent = req.headers.get(CSRF_HEADER) ?? "";
    if (!sent || !safeEqual(sent, session.csrfToken)) {
      throw new HttpError(403, "bad_csrf", "This request could not be verified. Reload the page and try again.");
    }
  }
  return session;
}

export function requireHost(ctx: Pick<Ctx, "db" | "clock" | "config">, req: Request): HostRow {
  return requireHostSession(ctx, req).host;
}

export function destroySession(ctx: Pick<Ctx, "db">, tokenHash: string): void {
  ctx.db.prepare("DELETE FROM host_sessions WHERE token_hash = ?").run(tokenHash);
}

export function hostDto(host: HostRow, csrfToken: string): HostDto {
  const connected = host.mode === "host_node";
  return {
    id: host.id,
    email: host.email,
    name: host.name,
    mode: host.mode,
    nodeRpcUrl: connected ? host.node_rpc_url : null,
    nodePubkey: connected ? host.node_pubkey : null,
    isDemoNode: connected && host.is_demo_node === 1,
    hubChannelReady: connected && !!host.hub_channel_outpoint,
    liveHoldCap: host.live_hold_cap,
    defaultDestinationId: host.default_destination_id ?? null,
    csrfToken,
  };
}

export const updateHostSchema = z.object({ name: z.string().trim().min(1).max(80) });

export function updateHostName(ctx: Pick<Ctx, "db" | "clock">, host: HostRow, name: string): HostRow {
  ctx.db.prepare("UPDATE hosts SET name = ? WHERE id = ?").run(name, host.id);
  // Event pages show the host name; bump versions so open dashboards refresh.
  ctx.db.prepare("UPDATE events SET version = version + 1, updated_at = ? WHERE host_id = ?").run(ctx.clock.now(), host.id);
  audit(ctx, `host:${host.id}`, "host", host.id, "renamed", {});
  return ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(host.id) as HostRow;
}

