import { createHash, generateKeyPairSync, sign, webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GENESIS, verifyAttendanceLog } from "@/components/public/verify-log";
import { checkinMethodLabel, eventStatusLabel, outcomeLabel, ticketStatusLabel } from "@/components/host/status";

const subtle = webcrypto.subtle as unknown as SubtleCrypto;

function b64u(buf: Buffer): string {
  return buf.toString("base64url");
}

function makeLog(n: number) {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pub = b64u(publicKey.export({ format: "der", type: "spki" }));
  const entries: { seq: number; body: string; signature: string }[] = [];
  let prev = GENESIS;
  for (let seq = 1; seq <= n; seq++) {
    const body = JSON.stringify({ v: 1, event_id: "e1", seq, ticket_id: `T${seq}`, payment_hash: null, method: "door_scan", outcome: "released", at: seq, prev_hash: prev });
    const signature = b64u(sign(null, Buffer.from(body), privateKey));
    entries.push({ seq, body, signature });
    prev = createHash("sha256").update(`${body}.${signature}`).digest("hex");
  }
  return { pub, entries };
}

describe("verifyAttendanceLog", () => {
  it("accepts an intact log", async () => {
    const { pub, entries } = makeLog(3);
    expect(await verifyAttendanceLog(subtle, pub, entries)).toEqual({ ok: true, checked: 3 });
    expect(await verifyAttendanceLog(subtle, pub, [])).toEqual({ ok: true, checked: 0 });
  });

  it("finds a tampered body", async () => {
    const { pub, entries } = makeLog(3);
    entries[1] = { ...entries[1]!, body: entries[1]!.body.replace("released", "kept") };
    expect(await verifyAttendanceLog(subtle, pub, entries)).toMatchObject({ ok: false, badSeq: 2, reason: "signature" });
  });

  it("finds a removed entry through the hash chain", async () => {
    const { pub, entries } = makeLog(3);
    expect(await verifyAttendanceLog(subtle, pub, [entries[0]!, entries[2]!])).toMatchObject({ ok: false, badSeq: 3, reason: "chain" });
  });

  it("rejects a log signed by another key", async () => {
    const { entries } = makeLog(2);
    const other = makeLog(1).pub;
    expect(await verifyAttendanceLog(subtle, other, entries)).toMatchObject({ ok: false, badSeq: 1, reason: "signature" });
    expect(await verifyAttendanceLog(subtle, "not-a-key", entries)).toMatchObject({ ok: false, reason: "key" });
  });
});

describe("status labels", () => {
  it("never shows raw codes", () => {
    expect(ticketStatusLabel("kept")).toEqual({ label: "Kept by host", tone: "kept" });
    expect(ticketStatusLabel("something_new")).toEqual({ label: "Something new", tone: "neutral" });
    expect(eventStatusLabel("published").label).toBe("Published");
    expect(checkinMethodLabel("door_scan")).toBe("Door scan");
    expect(checkinMethodLabel("judge_sandbox")).toBe("Judge sandbox auto-release");
    expect(outcomeLabel("returned").tone).toBe("returned");
  });
});
