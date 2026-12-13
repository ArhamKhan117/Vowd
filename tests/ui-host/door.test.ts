import { describe, expect, it } from "vitest";
import { ScanQueue, describeScan, looksLikeTicket, shouldRetryScan, type KeyValueStore } from "@/components/host/door-logic";

function memoryStore(): KeyValueStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
    removeItem: (k) => void data.delete(k),
  };
}

const QR = `VOWD1.evt_abc123.ABCDEFGHJK.0x${"ab".repeat(32)}.${"s".repeat(86)}`;

describe("ScanQueue", () => {
  it("keeps scans that could not be sent, once per ticket", () => {
    const store = memoryStore();
    const q = new ScanQueue(store, "door-secret-link");
    expect(q.enqueue(QR, 1000)).toBe(1);
    expect(q.enqueue(QR, 2000)).toBe(1);
    expect(q.enqueue(QR.replace("ABCDEFGHJK", "ZYXWVUTSRQ"), 3000)).toBe(2);
    expect(q.list().map((i) => i.queuedAt)).toEqual([1000, 3000]);
    // The storage key never contains the raw door link.
    expect([...store.data.keys()].some((k) => k.includes("door-secret-link"))).toBe(false);
  });

  it("survives a reload and clears when sent", () => {
    const store = memoryStore();
    const a = new ScanQueue(store, "door");
    a.enqueue(QR, 1000);
    const b = new ScanQueue(store, "door");
    const [item] = b.list();
    expect(item?.qr).toBe(QR);
    b.bumpAttempt(item!.id);
    expect(b.list()[0]?.attempts).toBe(1);
    expect(b.remove(item!.id)).toBe(0);
    expect(store.data.size).toBe(0);
  });

  it("ignores corrupt storage", () => {
    const store = memoryStore();
    const q = new ScanQueue(store, "door");
    q.enqueue(QR, 1);
    for (const k of store.data.keys()) store.data.set(k, "{not json");
    expect(q.list()).toEqual([]);
  });
});

describe("shouldRetryScan", () => {
  it("keeps scans that may still succeed and drops definite refusals", () => {
    for (const status of [0, 408, 429, 500, 502, 503]) expect(shouldRetryScan(status)).toBe(true);
    for (const status of [400, 401, 403, 404, 409, 422]) expect(shouldRetryScan(status)).toBe(false);
  });
});

describe("describeScan", () => {
  it("reads a check-in with a release in flight", () => {
    const c = describeScan({ result: "checked_in", name: "Ada", ticketId: "ABCDEFGHJK", releaseStatus: "release_sent", at: 0, paymentHash: "0x12" });
    expect(c).toMatchObject({ tone: "success", title: "Checked in, release sent", name: "Ada", paymentHash: "0x12" });
    expect(describeScan({ result: "checked_in", name: "Ada", ticketId: "T", releaseStatus: "released", at: 0 }).title).toBe("Checked in, released");
  });

  it("warns on a duplicate with time and door", () => {
    const at = Date.parse("2026-12-16T17:03:00Z");
    const c = describeScan({ result: "duplicate", name: "Ada", ticketId: "T", at, byDoor: "Door 1" }, "UTC");
    expect(c.tone).toBe("warn");
    expect(c.title).toBe("Already checked in at 17:03 by Door 1");
  });

  it("is red for invalid and wrong-event tickets", () => {
    expect(describeScan({ result: "invalid", reason: "Bad signature" })).toMatchObject({ tone: "error", detail: "Bad signature" });
    expect(describeScan({ result: "wrong_event", reason: "Another event" })).toMatchObject({ tone: "error", title: "Ticket for a different event" });
  });

  it("recognises the ticket format locally", () => {
    expect(looksLikeTicket(QR)).toBe(true);
    expect(looksLikeTicket("https://example.com")).toBe(false);
  });
});

import { linkify } from "@/components/public/dev-mailbox";
import { lumaSnippet } from "@/components/host/share-panel";

describe("linkify", () => {
  it("makes links clickable without swallowing sentence punctuation", () => {
    expect(linkify("Sign in: http://localhost:41047/auth/callback?token=abc. Thanks")).toEqual([
      { text: "Sign in: " },
      { text: "http://localhost:41047/auth/callback?token=abc", href: "http://localhost:41047/auth/callback?token=abc" },
      { text: ". Thanks" },
    ]);
    expect(linkify("no links here")).toEqual([{ text: "no links here" }]);
    expect(linkify("javascript:alert(1)")).toEqual([{ text: "javascript:alert(1)" }]);
  });
});

describe("lumaSnippet", () => {
  it("uses plain words and the event's own zone", () => {
    const s = lumaSnippet({ shareUrl: "https://vowd.example/e/x", bondShannons: "10000000000", releaseCutoffAt: Date.parse("2026-12-15T17:00:00Z"), timezone: "Europe/Berlin" });
    expect(s).toContain("https://vowd.example/e/x");
    expect(s).toContain("Hold 100 CKB to save a seat");
    expect(s).toContain("Tue 15 Dec, 18:00 (Europe/Berlin)");
    expect(s).not.toMatch(/stake|bet|pool|token|first|\u2014/i);
  });
});
