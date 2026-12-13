// Pure door-scanner logic: the offline scan queue and how a scan result reads on the result card.
// Storage is injected so the queue is unit tested without a browser.
import { decodeTicketQr } from "@/lib/shared/signing";
import type { ScanResult } from "./api";
import { formatClock } from "./time";

export interface QueuedScan {
  id: string;
  qr: string;
  queuedAt: number;
  attempts: number;
}

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Scans that could not reach the server (no connection), kept until they are sent. */
export class ScanQueue {
  private readonly key: string;
  constructor(
    private readonly store: KeyValueStore,
    doorToken: string,
  ) {
    // Keyed by a short fingerprint, not the raw door link, so the key does not leak it in devtools.
    this.key = `vowd:door-queue:${fingerprint(doorToken)}`;
  }

  list(): QueuedScan[] {
    try {
      const raw = this.store.getItem(this.key);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((x): x is QueuedScan => !!x && typeof x === "object" && typeof (x as QueuedScan).qr === "string" && typeof (x as QueuedScan).id === "string");
    } catch {
      return [];
    }
  }

  private save(items: QueuedScan[]): void {
    try {
      if (items.length === 0) this.store.removeItem(this.key);
      else this.store.setItem(this.key, JSON.stringify(items));
    } catch {
      // Storage full or blocked (private mode); the in-memory copy in the page still retries.
    }
  }

  /** Adds a scan unless the same ticket is already waiting. Returns the queue length. */
  enqueue(qr: string, now: number): number {
    const items = this.list();
    if (!items.some((i) => i.qr === qr)) {
      items.push({ id: `${now.toString(36)}-${fingerprint(qr)}`, qr, queuedAt: now, attempts: 0 });
      this.save(items);
    }
    return items.length;
  }

  remove(id: string): number {
    const items = this.list().filter((i) => i.id !== id);
    this.save(items);
    return items.length;
  }

  bumpAttempt(id: string): void {
    this.save(this.list().map((i) => (i.id === id ? { ...i, attempts: i.attempts + 1 } : i)));
  }
}

/**
 * Whether a failed scan should wait in the queue and be sent again. The door was told to let the
 * guest in, so anything that might succeed later is kept: no connection (status 0), a timeout,
 * rate limiting and server errors. Only a definite answer from the server (other 4xx) drops it.
 */
export function shouldRetryScan(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

/** Small non-cryptographic fingerprint (FNV-1a) for storage keys and ids. */
export function fingerprint(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

export type CardTone = "success" | "warn" | "error";

export interface ScanCard {
  tone: CardTone;
  title: string;
  name: string | null;
  ticketId: string | null;
  detail: string | null;
  paymentHash: string | null;
}

/** Maps a scan or check-in-by-name result to the big card the door phone shows. */
export function describeScan(r: ScanResult, timeZone?: string): ScanCard {
  const paymentHash = r.paymentHash ?? null;
  switch (r.result) {
    case "checked_in": {
      const title = r.releaseStatus === "released" ? "Checked in, released" : r.releaseStatus === "release_sent" ? "Checked in, release sent" : "Checked in";
      const detail =
        r.releaseStatus === "no_hold"
          ? "No hold was locked for this ticket, so there was nothing to release."
          : r.releaseStatus === "released"
            ? "The hold was released. Nothing moved."
            : "The hold is being released. Nothing moves.";
      return { tone: "success", title, name: r.name, ticketId: r.ticketId, detail, paymentHash };
    }
    case "admitted_late":
      return {
        tone: "warn",
        title: r.holdKept ? "Admitted late: hold kept" : "Admitted late",
        name: r.name,
        ticketId: r.ticketId,
        detail: r.restReleased
          ? "Arrived after the doors closed. Let them in; per the host's rule the late share is kept and the rest is released now."
          : r.holdKept
            ? "Arrived after the doors closed. Let them in; the hold is kept, per the host's rule."
            : "Arrived after the doors closed. Let them in; there was no hold to keep.",
        paymentHash,
      };
    case "duplicate":
      return {
        tone: "warn",
        title: `Already ${r.late ? "admitted late" : "checked in"} at ${formatClock(r.at, timeZone)} by ${r.byDoor}`,
        name: r.name,
        ticketId: r.ticketId,
        detail: "Check the name matches the person in front of you. Nothing else changed.",
        paymentHash,
      };
    case "not_admissible":
      return { tone: "error", title: "Not admitted", name: r.name, ticketId: r.ticketId, detail: r.reason, paymentHash };
    case "wrong_event":
      return { tone: "error", title: "Ticket for a different event", name: null, ticketId: null, detail: r.reason, paymentHash };
    case "invalid":
    default:
      return { tone: "error", title: "Not a valid Vowd ticket", name: null, ticketId: null, detail: "reason" in r ? r.reason : null, paymentHash };
  }
}

/**
 * Quick local check before calling the server, so a random QR code (a URL on a poster) gets an
 * instant answer instead of a round trip. The server still verifies the signature.
 */
export function looksLikeTicket(raw: string): boolean {
  return decodeTicketQr(raw) !== null;
}
