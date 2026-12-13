// Prints a one-time host sign-in link (valid 15 minutes) for an email, for operators with shell
// access on the server when no email provider is configured. Never exposed over HTTP.
//   npx tsx scripts/host-login-link.ts team@example.org
import { getContext } from "../src/lib/server/context";
import { randomId, sha256Hex } from "../src/lib/server/crypto";
import { MAGIC_LINK_TTL_MS, normalizeEmail } from "../src/lib/server/auth/session";

const raw = process.argv[2];
if (!raw) {
  console.error("usage: npx tsx scripts/host-login-link.ts <email>");
  process.exit(1);
}
const ctx = getContext("script");
const email = normalizeEmail(raw);
const token = randomId(32);
const now = ctx.clock.now();
const host = ctx.db.prepare("SELECT id FROM hosts WHERE email = ?").get(email) as { id: string } | undefined;
ctx.db
  .prepare("INSERT INTO magic_links (token_hash, email, host_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
  .run(sha256Hex(token), email, host?.id ?? null, now + MAGIC_LINK_TTL_MS, now);
console.log(`${ctx.config.VOWD_PUBLIC_URL.replace(/\/$/, "")}/auth/callback?token=${encodeURIComponent(token)}`);
console.log(`(single use, expires in ${MAGIC_LINK_TTL_MS / 60_000} minutes)`);
