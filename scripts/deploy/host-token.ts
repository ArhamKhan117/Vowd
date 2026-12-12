// A fresh Biscuit key pair for a receiving node, and its invoice-only token (invoices read/write,
// node read). The private key is used once to mint the token and never written anywhere.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { HOST_TOKEN_DATALOG } from "../nodes/biscuit";
import { FIBER_DIR } from "../nodes/lib";

export function newHostToken(): { publicKey: string; token: string } {
  const biscuit = path.join(FIBER_DIR, "tools", "bin", "biscuit");
  const pair = execFileSync(biscuit, ["keypair"]).toString();
  const priv = /Private key: (ed25519-private\/[0-9a-f]{64})/.exec(pair)?.[1];
  const publicKey = /Public key: (ed25519\/[0-9a-f]{64})/.exec(pair)?.[1];
  if (!priv || !publicKey) throw new Error("biscuit keypair failed");
  const token = execFileSync(biscuit, ["generate", "--private-key", priv, "-"], { input: HOST_TOKEN_DATALOG }).toString().trim();
  return { publicKey, token };
}
