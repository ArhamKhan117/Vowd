// Drives guests through the real HTTP flow against a FIBER_MODE=sim server, the way a guest's
// browser does: RSVP with a P-256 ticket key, lock, pay through the simulator's wallet, sign the
// ticket and report lock-sent. Prints each guest's ticket QR for door-scanner tests.
//   npx tsx tests/ui-host/seed-guests.ts http://localhost:41047 <event-slug> "Ada Lovelace" "Grace Hopper"
import { webcrypto } from "node:crypto";
import { ticketTokenMessage } from "../../src/lib/shared/signing";

const subtle = webcrypto.subtle;

export interface SeededGuest {
  name: string;
  rsvpId: string;
  ticketId: string;
  secret: string;
  state: string;
  paymentHash: string | null;
  ticketQr: string | null;
}

function b64u(buf: ArrayBuffer): string {
  return Buffer.from(buf).toString("base64url");
}

async function call<T>(base: string, path: string, init: { method?: string; body?: unknown; secret?: string } = {}): Promise<T> {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: {
      "content-type": "application/json",
      origin: base,
      ...(init.secret ? { "x-vowd-rsvp-secret": init.secret } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? (init.body === undefined ? "GET" : "POST")} ${path} -> ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}

export async function seedGuest(base: string, slug: string, name: string, opts: { lock?: boolean; showFirstName?: boolean } = {}): Promise<SeededGuest> {
  const keys = (await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as webcrypto.CryptoKeyPair;
  const spki = b64u(await subtle.exportKey("spki", keys.publicKey));
  const email = `${name.toLowerCase().replace(/[^a-z]+/g, ".")}.${Date.now().toString(36)}@example.org`;
  const rsvp = await call<{ rsvpId: string; ticketId: string; rsvpSecret: string; state: string }>(base, `/api/events/${slug}/rsvps`, {
    body: { name, email, commitment: true, ticketPubkey: spki, deviceId: `seed-${Date.now().toString(36)}`, ...(opts.showFirstName ? { showFirstName: true } : {}) },
  });
  const out: SeededGuest = { name, rsvpId: rsvp.rsvpId, ticketId: rsvp.ticketId, secret: rsvp.rsvpSecret, state: rsvp.state, paymentHash: null, ticketQr: null };
  if (rsvp.state !== "reserved" || opts.lock === false) return out;

  const lock = await call<{ status: string; plan?: { invoice: string; tlcExpiryLimitMs: number; paymentHash: string }; eventId?: string }>(base, `/api/rsvps/${rsvp.rsvpId}/lock`, {
    body: {},
    secret: rsvp.rsvpSecret,
  });
  if (lock.status !== "ready" || !lock.plan) return out;
  const payer = await call<{ pubkey: string }>(base, "/api/dev/sim/payer", { body: {} });
  const paid = await call<{ status: string; paymentHash?: string }>(base, "/api/dev/sim/pay", {
    body: { payer: payer.pubkey, invoice: lock.plan.invoice, tlcExpiryLimitMs: lock.plan.tlcExpiryLimitMs },
  });
  const paymentHash = paid.paymentHash ?? lock.plan.paymentHash;
  const ticket0 = await call<{ eventId: string }>(base, `/api/rsvps/${rsvp.rsvpId}`, { secret: rsvp.rsvpSecret });
  const message = ticketTokenMessage({ eventId: ticket0.eventId, ticketId: rsvp.ticketId, paymentHash });
  const sig = b64u(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, new TextEncoder().encode(message)));
  const ticket = await call<{ state: string; ticketQr: string | null }>(base, `/api/rsvps/${rsvp.rsvpId}/lock-sent`, {
    body: { paymentHash, ticketSignature: sig },
    secret: rsvp.rsvpSecret,
  });
  return { ...out, state: ticket.state, paymentHash, ticketQr: ticket.ticketQr };
}

export async function releaseGuest(base: string, g: SeededGuest): Promise<void> {
  await call(base, `/api/rsvps/${g.rsvpId}/release`, { body: {}, secret: g.secret });
}

async function main(): Promise<void> {
  const [base, slug, ...names] = process.argv.slice(2);
  if (!base || !slug || names.length === 0) throw new Error("usage: seed-guests.ts <base> <slug> <name>...");
  const out: SeededGuest[] = [];
  for (const n of names) out.push(await seedGuest(base, slug, n));
  console.log(JSON.stringify(out, null, 2));
}

if (process.argv[1]?.endsWith("seed-guests.ts")) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
