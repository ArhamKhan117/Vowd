// Helpers for host, door and admin API tests: a signed-in host, real guest ticket keys, held
// holds on the Fiber simulator, and requests shaped like the browser's.
import { generateKeyPairSync, sign } from "node:crypto";
import { createSession, SESSION_COOKIE } from "@/lib/server/auth/session";
import type { EventRow, HostRow, RsvpRow } from "@/lib/server/db/rows";
import { markPaymentSent, observeHold, startLock } from "@/lib/server/services/holds";
import { encodeTicketQr, ticketTokenMessage } from "@/lib/shared/signing";
import { makeTestEnv, seedEvent, seedHost, seedRsvp, type TestEnv } from "../../helpers/ctx";

export const ORIGIN = "http://localhost:41041";

export interface HostEnv extends TestEnv {
  host: HostRow;
  cookie: string;
  csrf: string;
}

export function hostEnv(hostOver: Partial<HostRow> = {}): HostEnv {
  const env = makeTestEnv();
  const host = seedHost(env, hostOver);
  const s = createSession(env.ctx, host.id);
  return { ...env, host, cookie: `${SESSION_COOKIE}=${s.token}`, csrf: s.csrfToken };
}

export interface CallOptions {
  method?: string;
  body?: unknown;
  cookie?: string | null;
  csrf?: string | null;
  origin?: string | null;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/** Builds a Request the way the host console sends it (cookie, CSRF header, same Origin). */
export function hostRequest(env: HostEnv, path: string, o: CallOptions = {}): Request {
  const method = o.method ?? (o.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  const cookie = o.cookie === undefined ? env.cookie : o.cookie;
  if (cookie) headers.cookie = cookie;
  if (method !== "GET") {
    const csrf = o.csrf === undefined ? env.csrf : o.csrf;
    if (csrf) headers["x-csrf-token"] = csrf;
    const origin = o.origin === undefined ? ORIGIN : o.origin;
    if (origin) headers.origin = origin;
  }
  if (o.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
    signal: o.signal,
  });
}

/** A plain request (door scanner, admin scripts, public pages). */
export function plainRequest(path: string, o: CallOptions = {}): Request {
  const method = o.method ?? (o.body === undefined ? "GET" : "POST");
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (o.cookie) headers.cookie = o.cookie;
  if (o.origin) headers.origin = o.origin;
  if (o.body !== undefined) headers["content-type"] = "application/json";
  return new Request(`${ORIGIN}${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
}

export function params<T extends Record<string, string>>(p: T): { params: Promise<T> } {
  return { params: Promise.resolve(p) };
}

export async function body<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

/** A guest ticket key as the browser makes it: WebCrypto ECDSA P-256, SPKI and raw r||s. */
export function guestKey(): { pubkey: string; sign: (message: string) => string } {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return {
    pubkey: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    sign: (message) => sign("sha256", Buffer.from(message), { key: privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url"),
  };
}

export interface HeldGuest {
  rsvp: RsvpRow;
  holdId: string;
  paymentHash: string;
  payer: string;
  qr: string;
  key: ReturnType<typeof guestKey>;
}

/** Seeds an RSVP with a real ticket key, locks and pays its hold so it is `held`. */
export async function heldGuest(env: TestEnv, ev: EventRow, o: { name?: string; online?: boolean } = {}): Promise<HeldGuest> {
  const key = guestKey();
  const rsvp = seedRsvp(env, ev, { ticket_pubkey: key.pubkey });
  if (o.name) env.ctx.db.prepare("UPDATE guests SET name = ? WHERE id = ?").run(o.name, rsvp.guest_id);
  const res = await startLock(env.ctx, rsvp.id, "system");
  if (!res.ok || !("plan" in res)) throw new Error(`lock failed: ${JSON.stringify(res)}`);
  const payer = env.sim.addPayer({ online: true });
  env.sim.pay(payer, res.plan.invoice, res.plan.tlcExpiryLimitMs);
  markPaymentSent(env.ctx, rsvp.id, res.plan.paymentHash, "system");
  await observeHold(env.ctx, res.plan.holdId);
  if (o.online === false) env.sim.setPayerOnline(payer, false);
  const sig = key.sign(ticketTokenMessage({ eventId: ev.id, ticketId: rsvp.ticket_id, paymentHash: res.plan.paymentHash }));
  const qr = encodeTicketQr({ e: ev.id, t: rsvp.ticket_id, h: res.plan.paymentHash, s: sig });
  return { rsvp, holdId: res.plan.holdId, paymentHash: res.plan.paymentHash, payer, qr, key };
}

export function rsvpState(env: TestEnv, id: string): string {
  return (env.ctx.db.prepare("SELECT state FROM rsvps WHERE id = ?").get(id) as { state: string }).state;
}

export function holdState(env: TestEnv, id: string): string {
  return (env.ctx.db.prepare("SELECT state FROM holds WHERE id = ?").get(id) as { state: string }).state;
}

export function rpcCount(env: TestEnv, method: string, node?: string): number {
  return env.sim.calls.filter((c) => c.method === method && (node === undefined || c.node === node)).length;
}

export { seedEvent, seedHost, seedRsvp };
