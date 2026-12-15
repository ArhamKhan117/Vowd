// Writes the CKB key of a watchtower node (fnn's encrypted ckb/key: version byte, 16-byte salt,
// 12-byte nonce, AES-256-GCM ciphertext, key = scrypt(password, salt, N=2^17, r=8, p=1)) as plain
// hex to a 0600 file, for the worker's watchtower payouts (WATCHTOWER_KEY_FILE). Never prints it.
//   FIBER_SECRET_KEY_PASSWORD=... npx tsx scripts/deploy/export-watchtower-key.ts <fnn ckb/key> <out file>
// Reads the encrypted file from stdin when the first argument is "-".
import { createDecipheriv, scryptSync } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";

const [src, out] = process.argv.slice(2);
if (!src || !out) throw new Error("usage: export-watchtower-key.ts <fnn ckb/key | -> <out file>");
const password = process.env.FIBER_SECRET_KEY_PASSWORD;
if (!password) throw new Error("FIBER_SECRET_KEY_PASSWORD is not set");
const bytes = readFileSync(src === "-" ? 0 : src);
// A key fnn has not started with yet is still plain hex.
const text = bytes.toString("utf8").trim();
let key: Buffer;
if (/^[0-9a-f]{64}$/i.test(text)) {
  key = Buffer.from(text, "hex");
} else {
  if (bytes[0] !== 0) throw new Error(`unknown fnn key file version ${bytes[0]}`);
  const salt = bytes.subarray(1, 17);
  const nonce = bytes.subarray(17, 29);
  const body = bytes.subarray(29);
  const aesKey = scryptSync(password, salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 512 * 1024 * 1024 });
  const decipher = createDecipheriv("aes-256-gcm", aesKey, nonce);
  decipher.setAuthTag(body.subarray(body.length - 16));
  key = Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]);
}
if (key.length !== 32) throw new Error("decrypted key is not 32 bytes");
writeFileSync(out, key.toString("hex") + "\n", { mode: 0o600 });
console.log(`wrote the watchtower key to ${out}`);
