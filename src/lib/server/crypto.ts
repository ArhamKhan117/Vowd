// Server-side cryptography: sealed secrets (AES-256-GCM), preimages, tokens, Vowd's Ed25519
// log key, and verification of guest ticket signatures (ECDSA P-256 from WebCrypto).
// Nothing here logs secret material.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as nodeSign,
  timingSafeEqual,
  verify as nodeVerify,
  type KeyObject,
} from "node:crypto";

const b64u = (b: Buffer | Uint8Array): string => Buffer.from(b).toString("base64url");
const fromB64u = (s: string): Buffer => Buffer.from(s, "base64url");

export function randomId(bytes = 12): string {
  return b64u(randomBytes(bytes));
}

/** Short human-friendly id for tickets: 10 chars of Crockford base32. */
export function ticketId(): string {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const bytes = randomBytes(10);
  let out = "";
  for (const b of bytes) out += alphabet[b % 32];
  return out;
}

export function sha256Hex(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function hmacHex(key: string | Buffer, data: string): string {
  return createHmac("sha256", key).update(data).digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** 32 random bytes and their SHA-256, both 0x-hex, for a Fiber hold invoice (hash_algorithm sha256). */
export function newPreimage(): { preimage: string; paymentHash: string } {
  const pre = randomBytes(32);
  return { preimage: `0x${pre.toString("hex")}`, paymentHash: `0x${createHash("sha256").update(pre).digest("hex")}` };
}

export function paymentHashOf(preimage: string): string {
  return `0x${createHash("sha256").update(Buffer.from(preimage.slice(2), "hex")).digest("hex")}`;
}

/** AES-256-GCM box keyed from VOWD_SECRET_KEY (64 hex chars). Output: v1.<iv>.<tag>.<ciphertext>. */
export class SecretBox {
  private readonly key: Buffer;
  constructor(hexKey: string) {
    if (!/^[0-9a-fA-F]{64}$/.test(hexKey)) throw new Error("VOWD_SECRET_KEY must be 32 bytes of hex");
    this.key = Buffer.from(hexKey, "hex");
  }
  seal(plain: string, aad = ""): string {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, iv);
    c.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return ["v1", b64u(iv), b64u(c.getAuthTag()), b64u(ct)].join(".");
  }
  open(sealed: string, aad = ""): string {
    const [v, iv, tag, ct] = sealed.split(".");
    if (v !== "v1" || !iv || !tag || ct === undefined) throw new Error("Unsupported sealed value");
    const d = createDecipheriv("aes-256-gcm", this.key, fromB64u(iv));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(fromB64u(tag));
    return Buffer.concat([d.update(fromB64u(ct)), d.final()]).toString("utf8");
  }
}

/** Vowd's append-only attendance log key (Ed25519). The public key is published on every log page. */
export class LogSigner {
  private readonly priv: KeyObject;
  readonly publicKeyB64u: string;
  constructor(pkcs8B64u: string) {
    this.priv = createPrivateKey({ key: fromB64u(pkcs8B64u), format: "der", type: "pkcs8" });
    const pub = createPublicKey(this.priv).export({ format: "der", type: "spki" });
    this.publicKeyB64u = b64u(pub);
  }
  static generatePkcs8(): string {
    const { privateKey } = generateKeyPairSync("ed25519");
    return b64u(privateKey.export({ format: "der", type: "pkcs8" }));
  }
  sign(message: string): string {
    return b64u(nodeSign(null, Buffer.from(message), this.priv));
  }
  static verify(publicKeyB64u: string, message: string, signature: string): boolean {
    try {
      const key = createPublicKey({ key: fromB64u(publicKeyB64u), format: "der", type: "spki" });
      return nodeVerify(null, Buffer.from(message), key, fromB64u(signature));
    } catch {
      return false;
    }
  }
}

/**
 * Verifies a guest ticket signature: WebCrypto ECDSA P-256 with SHA-256, public key as SPKI
 * base64url, signature in WebCrypto's raw r||s form (64 bytes) base64url.
 */
export function verifyGuestSignature(spkiB64u: string, message: string, signatureB64u: string): boolean {
  try {
    const key = createPublicKey({ key: fromB64u(spkiB64u), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ec") return false;
    const sig = fromB64u(signatureB64u);
    if (sig.length !== 64) return false;
    return nodeVerify("sha256", Buffer.from(message), { key, dsaEncoding: "ieee-p1363" }, sig);
  } catch {
    return false;
  }
}
