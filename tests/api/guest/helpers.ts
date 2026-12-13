// Helpers for the guest API tests: real P-256 ticket keys (WebCrypto, raw r||s signatures, as
// the browser makes them), request builders and a few end-to-end steps.
import type { CreateRsvpResponse, LockPlanDto, TicketDto } from "@/lib/shared/api";
import { ticketTokenMessage } from "@/lib/shared/signing";
import type { Ctx } from "@/lib/server/context";
import { randomId } from "@/lib/server/crypto";
import type { EventRow } from "@/lib/server/db/rows";
import { HttpError, RSVP_SECRET_HEADER } from "@/lib/server/http";
import { registerGuestNode } from "@/lib/server/services/guest-nodes";
import { createRsvp, lockRsvp, lockSent } from "@/lib/server/services/rsvps";
import type { TestEnv } from "../../helpers/ctx";

export const TEST_ORIGIN = "http://localhost:41041";

export interface GuestKeys {
  spki: string;
  sign(message: string): Promise<string>;
}

export async function makeGuestKeys(): Promise<GuestKeys> {
  const subtle = globalThis.crypto.subtle;
  const pair = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const spki = Buffer.from(await subtle.exportKey("spki", pair.publicKey)).toString("base64url");
  return {
    spki,
    async sign(message: string) {
      const sig = await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(message));
      return Buffer.from(sig).toString("base64url");
    },
  };
}

let ipCounter = 0;

export function apiRequest(
  path: string,
  opts: { body?: unknown; secret?: string; ip?: string; method?: string; signal?: AbortSignal } = {},
): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    // Each request gets its own address unless a test pins one, so IP rate limits stay out of the way.
    "x-forwarded-for": opts.ip ?? `198.51.100.${(ipCounter++ % 250) + 1}`,
  };
  if (opts.secret !== undefined) headers[RSVP_SECRET_HEADER] = opts.secret;
  return new Request(`${TEST_ORIGIN}${path}`, {
    method: opts.method ?? (opts.body === undefined ? "GET" : "POST"),
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    signal: opts.signal,
  });
}

/** Runs a call that must fail with an HttpError and returns that error. */
export async function httpError(fn: () => unknown): Promise<HttpError> {
  try {
    await fn();
  } catch (err) {
    if (err instanceof HttpError) return err;
    throw err;
  }
  throw new Error("expected the call to fail with an HttpError");
}

export interface TestGuest extends CreateRsvpResponse {
  keys: GuestKeys;
  email: string;
  name: string;
  deviceId: string;
}

let guestCounter = 0;

export async function rsvpAs(
  ctx: Ctx,
  ev: Pick<EventRow, "slug">,
  over: { email?: string; name?: string; deviceId?: string; ip?: string; invite?: string } = {},
): Promise<TestGuest> {
  const keys = await makeGuestKeys();
  guestCounter++;
  const email = over.email ?? `guest${guestCounter}-${randomId(4).toLowerCase()}@example.org`;
  const name = over.name ?? `Guest Number${guestCounter}`;
  const deviceId = over.deviceId ?? `device-${randomId(8)}`;
  const res = await createRsvp(
    ctx,
    apiRequest(`/api/events/${ev.slug}/rsvps`, {
      body: { name, email, commitment: true, ticketPubkey: keys.spki, deviceId, ...(over.invite ? { invite: over.invite } : {}) },
      ip: over.ip,
    }),
    ev.slug,
  );
  return { ...res, keys, email, name, deviceId };
}

export function withMode(ctx: Ctx, mode: "testnet" | "sim"): Ctx {
  return { ...ctx, config: { ...ctx.config, FIBER_MODE: mode } };
}

export const TESTNET_ADDRESS = "ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqgx8zlh5tz7mzeumn3zqnhg7gdzrwcj6ycxqgyrt";

/** Registers the sim payer as the guest's wallet, locks, pays through the simulator and reports lock-sent. */
export async function lockAndHold(
  env: TestEnv,
  ev: Pick<EventRow, "id">,
  guest: TestGuest,
): Promise<{ plan: LockPlanDto; payer: string; ticket: TicketDto }> {
  const payer = env.sim.addPayer();
  await registerGuestNode(
    env.ctx,
    apiRequest("/api/guest-nodes", { body: { rsvpId: guest.rsvpId, nodePubkey: payer, ckbAddress: TESTNET_ADDRESS }, secret: guest.rsvpSecret }),
  );
  const lock = await lockRsvp(env.ctx, apiRequest(`/api/rsvps/${guest.rsvpId}/lock`, { method: "POST", secret: guest.rsvpSecret }), guest.rsvpId);
  if (lock.status !== "ready") throw new Error(`expected a lock plan, got ${lock.status}`);
  env.sim.pay(payer, lock.plan.invoice, lock.plan.tlcExpiryLimitMs);
  const ticketSignature = await guest.keys.sign(
    ticketTokenMessage({ eventId: ev.id, ticketId: guest.ticketId, paymentHash: lock.plan.paymentHash }),
  );
  const ticket = await lockSent(
    env.ctx,
    apiRequest(`/api/rsvps/${guest.rsvpId}/lock-sent`, { body: { paymentHash: lock.plan.paymentHash, ticketSignature }, secret: guest.rsvpSecret }),
    guest.rsvpId,
  );
  return { plan: lock.plan, payer, ticket };
}

export function rsvpRow(ctx: Ctx, id: string): { state: string; waitlist_position: number | null; version: number } {
  return ctx.db.prepare("SELECT state, waitlist_position, version FROM rsvps WHERE id = ?").get(id) as {
    state: string;
    waitlist_position: number | null;
    version: number;
  };
}
