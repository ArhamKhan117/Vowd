// Verifies a Vowd attendance log independently of the server, with WebCrypto only:
// 1. every entry's `body` string is signed with Ed25519 by Vowd's log key (SPKI, base64url);
// 2. each entry's `prev_hash` is SHA-256 (hex) of the previous entry's `body + "." + signature`,
//    and the first entry's is "genesis", so no entry can be removed or reordered unnoticed.
// The same rules the server uses; anyone can run them in a browser console or in Node.

export const GENESIS = "genesis";

export interface VerifiableEntry {
  seq: number;
  body: string;
  signature: string;
}

export type VerifyOutcome = { ok: true; checked: number } | { ok: false; checked: number; badSeq: number; reason: "signature" | "chain" | "body" | "key" | "unsupported" };

export function fromBase64Url(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(s.length / 4) * 4, "=");
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function utf8(s: string): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(s);
  const out = new Uint8Array(new ArrayBuffer(encoded.length));
  out.set(encoded);
  return out;
}

export async function sha256Hex(subtle: SubtleCrypto, s: string): Promise<string> {
  return toHex(await subtle.digest("SHA-256", utf8(s)));
}

export async function verifyAttendanceLog(subtle: SubtleCrypto, publicKeyB64u: string, entries: VerifiableEntry[]): Promise<VerifyOutcome> {
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  let key: CryptoKey;
  try {
    key = await subtle.importKey("spki", fromBase64Url(publicKeyB64u), { name: "Ed25519" }, false, ["verify"]);
  } catch (err) {
    const unsupported = err instanceof DOMException && err.name === "NotSupportedError";
    return { ok: false, checked: 0, badSeq: sorted[0]?.seq ?? 0, reason: unsupported ? "unsupported" : "key" };
  }
  let prev = GENESIS;
  let checked = 0;
  for (const e of sorted) {
    let prevHash: unknown;
    try {
      prevHash = (JSON.parse(e.body) as { prev_hash?: unknown }).prev_hash;
    } catch {
      return { ok: false, checked, badSeq: e.seq, reason: "body" };
    }
    if (prevHash !== prev) return { ok: false, checked, badSeq: e.seq, reason: "chain" };
    let valid = false;
    try {
      valid = await subtle.verify({ name: "Ed25519" }, key, fromBase64Url(e.signature), utf8(e.body));
    } catch {
      valid = false;
    }
    if (!valid) return { ok: false, checked, badSeq: e.seq, reason: "signature" };
    prev = await sha256Hex(subtle, `${e.body}.${e.signature}`);
    checked++;
  }
  return { ok: true, checked };
}
