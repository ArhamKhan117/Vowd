// What this browser remembers about its tickets, in IndexedDB (database "vowd"):
// - tickets: per RSVP {rsvpId, eventSlug, ticketId, rsvpSecret, ticket key}. The ticket key is a
//   WebCrypto ECDSA P-256 pair whose private half is non-extractable; CryptoKey objects are
//   structured-cloneable, so IndexedDB stores the handle without ever exposing the key bytes.
// - payments: one "sent" marker per payment hash, written before send_payment, so a reload can
//   never pay the same invoice twice.
// - wallet: which guest node this browser runs (server id, node key, channel).
// Storage sits behind an interface so the logic can be tested without a browser.
import { bytesToB64u, randomToken } from "./encoding";

export interface StoredTicket {
  rsvpId: string;
  eventSlug: string | null;
  eventId: string | null;
  ticketId: string | null;
  rsvpSecret: string;
  /** null when the secret arrived by email link in a browser that did not make the RSVP. */
  ticketKey: CryptoKeyPair | null;
  ticketPubkey: string | null;
  /** Guest node that locked this ticket's hold, once known. */
  nodePubkey: string | null;
  createdAt: number;
}

export interface SentPayment {
  paymentHash: string;
  rsvpId: string;
  holdId: string;
  amountShannons: string;
  nodePubkey: string;
  sentAt: number;
}

export interface WalletRecord {
  /** "fiber" or "sim": one wallet of each kind per browser profile. */
  id: "fiber" | "sim";
  guestNodeId: string | null;
  nodePubkey: string;
  ckbAddress: string;
  channelId: string | null;
  channelOutpoint: string | null;
  /** Passkey credential id (base64url) or "password". */
  credential: string | null;
  createdAt: number;
}

export interface KvStore<T> {
  get(key: string): Promise<T | undefined>;
  put(value: T): Promise<void>;
  delete(key: string): Promise<void>;
  all(): Promise<T[]>;
}

export interface GuestStorage {
  tickets: KvStore<StoredTicket>;
  payments: KvStore<SentPayment>;
  wallets: KvStore<WalletRecord>;
}

// ---------------------------------------------------------------------------------------------
// In-memory storage (tests, and a fallback when IndexedDB is unavailable)
// ---------------------------------------------------------------------------------------------

function memoryKv<T>(keyOf: (v: T) => string): KvStore<T> {
  const m = new Map<string, T>();
  return {
    get: async (k) => m.get(k),
    put: async (v) => void m.set(keyOf(v), v),
    delete: async (k) => void m.delete(k),
    all: async () => [...m.values()],
  };
}

export function memoryStorage(): GuestStorage {
  return {
    tickets: memoryKv<StoredTicket>((t) => t.rsvpId),
    payments: memoryKv<SentPayment>((p) => p.paymentHash),
    wallets: memoryKv<WalletRecord>((w) => w.id),
  };
}

// ---------------------------------------------------------------------------------------------
// IndexedDB storage
// ---------------------------------------------------------------------------------------------

const DB_NAME = "vowd";
const DB_VERSION = 1;

function promisify<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB request failed"));
  });
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains("tickets")) db.createObjectStore("tickets", { keyPath: "rsvpId" });
        if (!db.objectStoreNames.contains("payments")) db.createObjectStore("payments", { keyPath: "paymentHash" });
        if (!db.objectStoreNames.contains("wallet")) db.createObjectStore("wallet", { keyPath: "id" });
      };
      req.onsuccess = () => {
        const db = req.result;
        // Another tab upgrading the schema closes this handle; reopen lazily next time.
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        reject(req.error ?? new Error("Could not open this browser's storage"));
      };
      req.onblocked = () => reject(new Error("Vowd's storage is blocked by another tab"));
    });
  }
  return dbPromise;
}

function idbKv<T>(store: string): KvStore<T> {
  const run = async <R>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<R>): Promise<R> => {
    const db = await openDb();
    const tx = db.transaction(store, mode, mode === "readwrite" ? { durability: "strict" } : undefined);
    // Resolve writes only once committed, so "sent" markers survive a crash right after.
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write failed"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB write aborted"));
    });
    const result = await promisify(fn(tx.objectStore(store)));
    await done;
    return result;
  };
  return {
    get: (k) => run("readonly", (s) => s.get(k) as IDBRequest<T | undefined>),
    put: async (v) => void (await run("readwrite", (s) => s.put(v))),
    delete: async (k) => void (await run("readwrite", (s) => s.delete(k))),
    all: () => run("readonly", (s) => s.getAll() as IDBRequest<T[]>),
  };
}

let defaultStorage: GuestStorage | null = null;

export function guestStorage(): GuestStorage {
  if (!defaultStorage) {
    defaultStorage =
      typeof indexedDB === "undefined"
        ? memoryStorage()
        : { tickets: idbKv<StoredTicket>("tickets"), payments: idbKv<SentPayment>("payments"), wallets: idbKv<WalletRecord>("wallet") };
  }
  return defaultStorage;
}

/** Tests inject a memory store. */
export function setGuestStorage(s: GuestStorage | null): void {
  defaultStorage = s;
}

// ---------------------------------------------------------------------------------------------
// Ticket key
// ---------------------------------------------------------------------------------------------

const ECDSA_GEN: EcKeyGenParams = { name: "ECDSA", namedCurve: "P-256" };
const ECDSA_SIGN: EcdsaParams = { name: "ECDSA", hash: "SHA-256" };

export interface TicketKey {
  pair: CryptoKeyPair;
  /** SPKI, base64url: what the server stores and verifies against. */
  publicKey: string;
}

export async function generateTicketKey(): Promise<TicketKey> {
  // extractable=false applies to the private key; WebCrypto keeps public keys exportable.
  const pair = (await crypto.subtle.generateKey(ECDSA_GEN, false, ["sign", "verify"])) as CryptoKeyPair;
  const spki = await crypto.subtle.exportKey("spki", pair.publicKey);
  return { pair, publicKey: bytesToB64u(spki) };
}

/** WebCrypto ECDSA returns raw r||s (64 bytes for P-256); base64url of that is what the server checks. */
export async function signWithTicketKey(pair: CryptoKeyPair, message: string): Promise<string> {
  const sig = await crypto.subtle.sign(ECDSA_SIGN, pair.privateKey, new TextEncoder().encode(message));
  return bytesToB64u(sig);
}

// ---------------------------------------------------------------------------------------------
// Ticket records
// ---------------------------------------------------------------------------------------------

export async function saveNewTicket(
  s: GuestStorage,
  t: { rsvpId: string; eventSlug: string; eventId: string; ticketId: string; rsvpSecret: string; key: TicketKey },
  now = Date.now(),
): Promise<StoredTicket> {
  const rec: StoredTicket = {
    rsvpId: t.rsvpId,
    eventSlug: t.eventSlug,
    eventId: t.eventId,
    ticketId: t.ticketId,
    rsvpSecret: t.rsvpSecret,
    ticketKey: t.key.pair,
    ticketPubkey: t.key.publicKey,
    nodePubkey: null,
    createdAt: now,
  };
  await s.tickets.put(rec);
  return rec;
}

export async function updateTicket(s: GuestStorage, rsvpId: string, patch: Partial<Omit<StoredTicket, "rsvpId">>): Promise<StoredTicket | null> {
  const cur = await s.tickets.get(rsvpId);
  if (!cur) return null;
  const next = { ...cur, ...patch };
  await s.tickets.put(next);
  return next;
}

export async function ticketForEvent(s: GuestStorage, eventSlug: string): Promise<StoredTicket | null> {
  const all = await s.tickets.all();
  return all.filter((t) => t.eventSlug === eventSlug).sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
}

/** Reads `#s=<secret>` from an email link. Returns null when absent or malformed. */
export function parseSecretFragment(hash: string): string | null {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const v = new URLSearchParams(raw).get("s");
  return v && /^[A-Za-z0-9_-]{16,128}$/.test(v) ? v : null;
}

/**
 * Imports a secret from the address bar fragment (email link) and removes it from the address bar
 * so it is not left in history or shared by copy-paste. Keeps any existing ticket key.
 */
export async function importSecretFromLocation(s: GuestStorage, rsvpId: string, loc: Location, hist: History): Promise<StoredTicket | null> {
  const secret = parseSecretFragment(loc.hash);
  if (!secret) return null;
  const cur = await s.tickets.get(rsvpId);
  const rec: StoredTicket = cur
    ? { ...cur, rsvpSecret: secret }
    : { rsvpId, eventSlug: null, eventId: null, ticketId: null, rsvpSecret: secret, ticketKey: null, ticketPubkey: null, nodePubkey: null, createdAt: Date.now() };
  await s.tickets.put(rec);
  // Only once it is stored: a second read started meanwhile (React runs effects twice in
  // development) still finds the fragment and imports it too, instead of finding no ticket.
  hist.replaceState(hist.state, "", loc.pathname + loc.search);
  return rec;
}

// ---------------------------------------------------------------------------------------------
// Device and funnel session ids
// ---------------------------------------------------------------------------------------------

export function deviceId(store: Storage = localStorage): string {
  const k = "vowd-device-id";
  let v = store.getItem(k);
  if (!v) {
    v = randomToken(16);
    store.setItem(k, v);
  }
  return v;
}

export function funnelSession(store: Storage = sessionStorage): string {
  const k = "vowd-funnel-session";
  let v = store.getItem(k);
  if (!v) {
    v = randomToken(12);
    store.setItem(k, v);
  }
  return v;
}
