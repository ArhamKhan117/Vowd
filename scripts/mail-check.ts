// Checks the Resend setup before switching email on: the API key works, the sender's domain is
// verified in Resend, and (with --send) a test email arrives. Reads ./.env; never prints the key.
//   npm run mail:check
//   npm run mail:check -- --send you@example.org
import { existsSync } from "node:fs";
import path from "node:path";

const envPath = path.join(process.cwd(), ".env");
if (existsSync(envPath)) process.loadEnvFile(envPath);
const key = process.env.RESEND_API_KEY;
const from = process.env.MAIL_FROM ?? "";
const fromAddress = /<([^>]+)>\s*$/.exec(from)?.[1] ?? from;
const domain = fromAddress.split("@")[1]?.toLowerCase() ?? "";
let failures = 0;
const say = (ok: boolean | null, what: string) => {
  if (ok === false) failures++;
  console.log(`${ok === null ? "NOTE" : ok ? "PASS" : "FAIL"}  ${what}`);
};

async function main(): Promise<void> {
  say(!!key, "RESEND_API_KEY is set");
  say(!!domain && !domain.endsWith(".local"), `MAIL_FROM is on a real domain (${fromAddress || "unset"})`);
  say(process.env.MAIL_PROVIDER === "resend" ? true : null, `MAIL_PROVIDER=${process.env.MAIL_PROVIDER ?? "unset"} (set it to resend to send)`);
  if (!key) return;
  const res = await fetch("https://api.resend.com/domains", { headers: { authorization: `Bearer ${key}` } });
  if (res.status === 401 || res.status === 403) {
    const body = (await res.json().catch(() => ({}))) as { name?: string; message?: string };
    if (/restricted/i.test(`${body.name} ${body.message}`)) say(null, "this key can only send, so the domain check is skipped (use --send to test)");
    else say(false, `Resend refused the key (${res.status})`);
  } else if (!res.ok) {
    say(false, `Resend answered ${res.status} for the domain list`);
  } else {
    const { data } = (await res.json()) as { data: { name: string; status: string; region?: string }[] };
    const d = data.find((x) => x.name.toLowerCase() === domain);
    say(!!d, `the sender's domain ${domain} is added in Resend`);
    if (d) say(d.status === "verified", `${domain} is verified (status: ${d.status}${d.region ? `, region ${d.region}` : ""})`);
  }
  const i = process.argv.indexOf("--send");
  const to = i > 0 ? process.argv[i + 1] : undefined;
  if (to) {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ from, to: [to], subject: "Vowd email check", text: "This is a test from Vowd's email setup. Sign-in links, tickets and reminders will arrive like this." }),
    });
    const body = (await r.json().catch(() => ({}))) as { id?: string; message?: string };
    say(r.ok, r.ok ? `test email accepted by Resend (id ${body.id})` : `test email refused: ${r.status} ${body.message ?? ""}`);
  }
}

main()
  .then(() => {
    console.log(failures === 0 ? "\nEmail setup looks right." : `\n${failures} problem(s) to fix.`);
    process.exit(failures === 0 ? 0 : 1);
  })
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
