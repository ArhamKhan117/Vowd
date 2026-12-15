// Real-browser check of the screens for approval-required events, trusted guests (bond waived)
// and partial forfeits, against a FIBER_MODE=sim stack. Guests are driven over HTTP the way their
// browser does (P-256 ticket keys, simulator wallet); the host and guest screens are opened in
// Chrome at 1280 and 375 px. Screenshots go to test-results/rules/. Console errors, horizontal
// overflow and 5xx responses fail the run.
//   npx tsx scripts/e2e/rules-ui.ts http://localhost:41063 [approval|trusted|partial|all]
import { execFileSync } from "node:child_process";
import { webcrypto } from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { chromium, type BrowserContext, type Page } from "@playwright/test";
import { WAIVED_QR_HASH, waiverProofMessage } from "../../src/lib/shared/bond";
import { ticketTokenMessage } from "../../src/lib/shared/signing";

const BASE = process.argv[2] ?? "http://localhost:41063";
const WHICH = process.argv[3] ?? "all";
const OUT = path.resolve("test-results/rules");
const HOUR = 3_600_000;
const subtle = webcrypto.subtle;
const problems: string[] = [];
const run = Date.now().toString(36);

function step(msg: string): void {
  console.log(`- ${msg}`);
}

async function call<T>(p: string, init: { method?: string; body?: unknown; secret?: string; cookie?: string; csrf?: string } = {}): Promise<T> {
  const res = await fetch(BASE + p, {
    method: init.method ?? (init.body === undefined ? "GET" : "POST"),
    headers: {
      "content-type": "application/json",
      origin: BASE,
      ...(init.secret ? { "x-vowd-rsvp-secret": init.secret } : {}),
      ...(init.cookie ? { cookie: init.cookie, "x-csrf-token": init.csrf ?? "" } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    redirect: "manual",
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${init.method ?? "POST"} ${p} -> ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}

class Host {
  cookie = "";
  csrf = "";
  req<T>(method: string, p: string, body?: unknown): Promise<T> {
    return call<T>(p, { method, body, cookie: this.cookie, csrf: this.csrf });
  }
  async login(email: string): Promise<void> {
    await call("/api/host/login", { body: { email } });
    const mails = await call<{ emails?: { to: string; text: string }[] } | { to: string; text: string }[]>("/api/dev/mailbox");
    const list = Array.isArray(mails) ? mails : (mails.emails ?? []);
    const text = list.find((m) => m.to === email && /auth\/callback\?token=/.test(m.text))?.text ?? "";
    const url = /(https?:\/\/[^\s]+\/auth\/callback\?token=[A-Za-z0-9_\-.%]+)/.exec(text)?.[1];
    if (!url) throw new Error("no magic link");
    const res = await fetch(BASE + new URL(url).pathname + new URL(url).search, { redirect: "manual" });
    const set = res.headers.getSetCookie().find((c) => c.startsWith("vowd_session="));
    if (!set) throw new Error("no session cookie");
    this.cookie = set.split(";")[0]!;
    this.csrf = (await this.req<{ csrfToken: string }>("GET", "/api/host/me")).csrfToken;
  }
}

interface Guest {
  name: string;
  email: string;
  rsvpId: string;
  ticketId: string;
  secret: string;
  state: string;
  keys: webcrypto.CryptoKeyPair;
}

const sign = async (keys: webcrypto.CryptoKeyPair, message: string) =>
  Buffer.from(await subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, new TextEncoder().encode(message))).toString("base64url");

async function rsvp(slug: string, name: string, email = `${name.toLowerCase().replace(/[^a-z]+/g, ".")}.${run}@example.org`): Promise<Guest> {
  const keys = (await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as webcrypto.CryptoKeyPair;
  const spki = Buffer.from(await subtle.exportKey("spki", keys.publicKey)).toString("base64url");
  const r = await call<{ rsvpId: string; ticketId: string; rsvpSecret: string; state: string }>(`/api/events/${slug}/rsvps`, {
    body: { name, email, commitment: true, ticketPubkey: spki, deviceId: `ui-${run}-${Math.random().toString(36).slice(2, 8)}` },
  });
  return { name, email, rsvpId: r.rsvpId, ticketId: r.ticketId, secret: r.rsvpSecret, state: r.state, keys };
}

/** Registers a simulator wallet (the same one again for a repeat guest) and pays every part of the bond. */
async function lock(g: Guest, payer?: string, proof?: Guest): Promise<string> {
  const wallet = payer ?? (await call<{ pubkey: string }>("/api/dev/sim/payer", { body: {} })).pubkey;
  await call("/api/guest-nodes", {
    body: { rsvpId: g.rsvpId, nodePubkey: wallet, ckbAddress: "sim-wallet-address", ...(proof ? { proof: { rsvpId: proof.rsvpId, rsvpSecret: proof.secret } } : {}) },
    secret: g.secret,
  });
  const t = await call<{ eventId: string }>(`/api/rsvps/${g.rsvpId}`, { secret: g.secret });
  let first: string | null = null;
  for (let i = 0; i < 3; i++) {
    const l = await call<{ status: string; plan?: { invoice: string; tlcExpiryLimitMs: number; paymentHash: string; partIndex?: number; partCount?: number } }>(`/api/rsvps/${g.rsvpId}/lock`, {
      body: {},
      secret: g.secret,
    });
    if (l.status !== "ready" || !l.plan) break;
    await call("/api/dev/sim/pay", { body: { payer: wallet, invoice: l.plan.invoice, tlcExpiryLimitMs: l.plan.tlcExpiryLimitMs } });
    first ??= l.plan.paymentHash;
    const sig = await sign(g.keys, ticketTokenMessage({ eventId: t.eventId, ticketId: g.ticketId, paymentHash: l.plan.paymentHash }));
    await call(`/api/rsvps/${g.rsvpId}/lock-sent`, { body: { paymentHash: l.plan.paymentHash, ticketSignature: sig }, secret: g.secret });
    if ((l.plan.partIndex ?? 0) + 1 >= (l.plan.partCount ?? 1)) break;
  }
  return wallet;
}

async function createEvent(host: Host, input: Record<string, unknown>): Promise<{ id: string; slug: string }> {
  const ev = await host.req<{ id: string; slug: string } | { event: { id: string; slug: string } }>("POST", "/api/host/events", input);
  const e = "event" in ev ? ev.event : ev;
  await host.req("POST", `/api/host/events/${e.id}/publish`, {});
  return e;
}

function watch(page: Page, label: string): void {
  page.on("console", (m) => {
    if (m.type() === "error" && !m.text().startsWith("Failed to load resource")) problems.push(`[${label}] console: ${m.text()}`);
  });
  page.on("pageerror", (e) => problems.push(`[${label}] pageerror: ${e.message}`));
  page.on("response", (r) => {
    if (r.status() >= 500) problems.push(`[${label}] ${r.status()} ${r.url()}`);
  });
}

async function shoot(page: Page, name: string): Promise<void> {
  for (const w of [1280, 375]) {
    await page.setViewportSize({ width: w, height: w < 640 ? 812 : 900 });
    await page.waitForTimeout(400);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    if (overflow > 0) {
      const culprits = await page.evaluate(() => {
        const W = document.documentElement.clientWidth;
        const out: string[] = [];
        // The deepest elements past the edge: those whose children all fit.
        document.querySelectorAll("body *").forEach((el) => {
          const r = el.getBoundingClientRect();
          const kidsFit = [...el.children].every((c) => c.getBoundingClientRect().right <= W + 0.5);
          if (r.right > W + 0.5 && kidsFit && out.length < 4) out.push(`${el.tagName.toLowerCase()}.${String((el as HTMLElement).className).slice(0, 60)} "${(el.textContent ?? "").slice(0, 30)}" w=${Math.round(r.width)}`);
        });
        return out;
      });
      // Which block forces the width: hide each block of the page in turn and see which one fixes it.
      const forcing = await page.evaluate(() => {
        const W = document.documentElement.clientWidth;
        const found: string[] = [];
        const blocks = [...document.querySelectorAll("main *")].filter((el) => el.children.length > 0 || (el.textContent ?? "").length > 0);
        for (const el of blocks) {
          const h = el as HTMLElement;
          const prev = h.style.display;
          h.style.display = "none";
          const fits = document.documentElement.scrollWidth <= W;
          h.style.display = prev;
          if (fits) found.push(`${h.tagName.toLowerCase()}.${String(h.className).slice(0, 50)} "${(h.textContent ?? "").slice(0, 40)}"`);
        }
        return found.slice(-3);
      });
      problems.push(`[${name}-${w}] horizontal overflow of ${overflow}px: ${culprits.join(" | ")} || forcing: ${forcing.join(" | ")}`);
    }
    await page.screenshot({ path: path.join(OUT, `${name}-${w}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}

async function ticketPage(ctx: BrowserContext, g: Guest, name: string, expect: RegExp): Promise<Page> {
  const page = await ctx.newPage();
  watch(page, name);
  await page.goto(`${BASE}/t/${g.rsvpId}#s=${g.secret}`);
  await page.getByText(expect).first().waitFor({ timeout: 20_000 });
  await shoot(page, name);
  step(`${name}: ${expect.source}`);
  await page.close();
  return page;
}

function eventInput(title: string, extra: Record<string, unknown>): Record<string, unknown> {
  const start = Date.now() + 20 * HOUR;
  return {
    title,
    startsAt: start,
    endsAt: start + 2 * HOUR,
    timezone: "Europe/Istanbul",
    kind: "in_person",
    place: "iHub, Nairobi",
    capacity: 3,
    bondCkb: 10,
    releaseCutoffAt: start - 4 * HOUR,
    graceMinutes: 30,
    ...extra,
  };
}

async function approval(host: Host, hostCtx: BrowserContext, guestCtx: BrowserContext): Promise<void> {
  const ev = await createEvent(host, eventInput(`Approval night ${run}`, { approvalRequired: true, capacity: 2 }));
  const pending = await rsvp(ev.slug, "Ada Lovelace");
  await lock(pending);
  const noBond = await rsvp(ev.slug, "Grace Hopper");
  const approved = await rsvp(ev.slug, "Katherine Johnson");
  await lock(approved);
  await host.req("POST", `/api/host/rsvps/${approved.rsvpId}/approve`, {});
  const declined = await rsvp(ev.slug, "Hedy Lamarr");
  await lock(declined);
  await host.req("POST", `/api/host/rsvps/${declined.rsvpId}/decline`, {});

  const pub = await guestCtx.newPage();
  watch(pub, "approval-event");
  await pub.goto(`${BASE}/e/${ev.slug}`);
  await pub.getByRole("button", { name: /Request a seat with a 10 CKB hold/ }).waitFor();
  await pub.getByText(/The host approves each guest by/).waitFor();
  await shoot(pub, "approval-event-page");
  step("event page: request CTA and the approval rule");

  const dash = await hostCtx.newPage();
  watch(dash, "approval-dashboard");
  await dash.goto(`${BASE}/host/events/${ev.id}`);
  await dash.getByRole("heading", { name: /Requests \(2\)/ }).waitFor({ timeout: 20_000 });
  await shoot(dash, "approval-dashboard");
  await dash.getByRole("button", { name: "Approve" }).first().click();
  await dash.getByRole("dialog").waitFor();
  await shoot(dash, "approval-approve-dialog");
  await dash.getByRole("button", { name: "Approve" }).last().click();
  await dash.getByRole("heading", { name: /Requests \(1\)/ }).waitFor({ timeout: 20_000 });
  await shoot(dash, "approval-dashboard-after");
  step("dashboard: requests listed with bond status; approve from the browser");

  await ticketPage(guestCtx, noBond, "approval-ticket-needs-bond", /Hold your bond to send your request/);
  await ticketPage(guestCtx, approved, "approval-ticket-approved", /Your seat is held/);
  await ticketPage(guestCtx, declined, "approval-ticket-declined", /The host declined your request/);
  // Ada was approved from the browser above; a fresh request shows the pending state.
  const waiting = await rsvp(ev.slug, "Mary Jackson");
  await lock(waiting);
  await ticketPage(guestCtx, waiting, "approval-ticket-pending", /The host is reviewing your request/);
}

const DB = process.env.RULES_UI_DB ?? "data/e2e-rulesui-sim.db";

/** Puts a ticket into a state this script cannot wait for (the server clock decides those). */
function forceState(sql: string): void {
  execFileSync("sqlite3", [DB, sql]);
}

async function doorScanApi(host: Host, eventId: string, qr: string): Promise<{ result: string }> {
  const link = await host.req<{ url: string }>("POST", `/api/host/events/${eventId}/door-links`, { label: "Door 1" });
  const token = link.url.split("/door/")[1]!;
  return call(`/api/door/${token}/scan`, { body: { qr } });
}

async function trusted(host: Host, hostCtx: BrowserContext, guestCtx: BrowserContext): Promise<void> {
  // A wallet with a clean record of two check-ins.
  const email = `ana.${run}@example.org`;
  let payer: string | undefined;
  let prior: Guest | undefined;
  for (let i = 1; i <= 2; i++) {
    const ev = await createEvent(host, eventInput(`Record night ${i} ${run}`, {}));
    const g = await rsvp(ev.slug, "Ana Record", email);
    payer = await lock(g, payer);
    const t = await call<{ ticketQr: string }>(`/api/rsvps/${g.rsvpId}`, { secret: g.secret });
    const scan = await doorScanApi(host, ev.id, t.ticketQr);
    if (scan.result !== "checked_in") throw new Error(`record check-in: ${scan.result}`);
    prior ??= g;
  }
  const ev = await createEvent(host, eventInput(`Trusted night ${run}`, { trustedWaiver: true }));
  const g = await rsvp(ev.slug, "Ana Record", email);
  await call("/api/guest-nodes", { body: { rsvpId: g.rsvpId, nodePubkey: payer, ckbAddress: "sim-wallet-address" }, secret: g.secret });
  const t0 = await call<{ eventId: string }>(`/api/rsvps/${g.rsvpId}`, { secret: g.secret });
  const signature = await sign(prior!.keys, waiverProofMessage({ rsvpId: g.rsvpId, priorRsvpId: prior!.rsvpId }));
  const ticketSignature = await sign(g.keys, ticketTokenMessage({ eventId: t0.eventId, ticketId: g.ticketId, paymentHash: WAIVED_QR_HASH }));
  await call(`/api/rsvps/${g.rsvpId}/waive-bond`, { body: { proof: { rsvpId: prior!.rsvpId, signature }, ticketSignature }, secret: g.secret });
  const other = await rsvp(ev.slug, "Bea Bonded");
  await lock(other);

  const pub = await guestCtx.newPage();
  watch(pub, "trusted-event");
  await pub.goto(`${BASE}/e/${ev.slug}`);
  await pub.getByText(/No bond for guests whose wallet has checked in to 2 or more/).waitFor();
  await shoot(pub, "trusted-event-page");
  step("event page: the good-record rule");

  await ticketPage(guestCtx, g, "trusted-ticket-waived", /Your seat is confirmed/);
  const dash = await hostCtx.newPage();
  watch(dash, "trusted-dashboard");
  await dash.goto(`${BASE}/host/events/${ev.id}`);
  await dash.getByText("Bond waived (trusted)").first().waitFor({ timeout: 20_000 });
  await shoot(dash, "trusted-dashboard");
  step("dashboard: the waived guest shows only Bond waived (trusted)");

  forceState(`UPDATE rsvps SET state = 'no_show' WHERE id = '${g.rsvpId}'`);
  await ticketPage(guestCtx, g, "trusted-ticket-no-show", /No check-in was recorded/);
}

async function partial(host: Host, hostCtx: BrowserContext, guestCtx: BrowserContext): Promise<void> {
  const start = Date.now() + 20 * HOUR;
  const ev = await createEvent(host, eventInput(`Late share night ${run}`, { startsAt: start, endsAt: start + 2 * HOUR, releaseCutoffAt: start - 4 * HOUR, doorsCloseAt: start + 30 * 60_000, lateSharePct: 50 }));
  const g = await rsvp(ev.slug, "Lin Partial");
  await lock(g);
  const late = await rsvp(ev.slug, "Lou Late");
  await lock(late);

  const pub = await guestCtx.newPage();
  watch(pub, "partial-event");
  await pub.goto(`${BASE}/e/${ev.slug}`);
  await pub.getByText(/the host keeps 5 CKB \(50%\)/).waitFor();
  await shoot(pub, "partial-event-page");
  step("event page: the late share rule with both amounts");

  await ticketPage(guestCtx, g, "partial-ticket-held", /Late share \(50%\)/);
  const dash = await hostCtx.newPage();
  watch(dash, "partial-dashboard");
  await dash.goto(`${BASE}/host/events/${ev.id}`);
  await dash.getByText("Share").first().waitFor({ timeout: 20_000 });
  await shoot(dash, "partial-dashboard");
  step("dashboard: both payment hashes, share and rest");

  // After the doors: admitted late, rest released, share kept at the end (forced: server time decides).
  forceState(
    `UPDATE rsvps SET state = 'admitted_late' WHERE id = '${late.rsvpId}'; UPDATE holds SET state = 'cancelled', cancel_reason = 'late_rest' WHERE rsvp_id = '${late.rsvpId}' AND part = 'rest';`,
  );
  await ticketPage(guestCtx, late, "partial-ticket-late", /Admitted late. Part of your hold is kept/);
}

/** The real guest pages in one browser profile: RSVP on the event page, the hold page runs the flow. */
async function reserveInBrowser(page: Page, slug: string, email: string, cta: RegExp): Promise<string> {
  await page.goto(`${BASE}/e/${slug}`);
  await page.locator("#rsvp-name").fill("Gus Browser");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Yes, I will" }).click();
  await page.getByRole("button", { name: cta }).click();
  await page.waitForURL(/\/hold\/|\/t\//, { timeout: 30_000 });
  const id = /\/(?:hold|t)\/([A-Za-z0-9_-]+)/.exec(page.url())?.[1];
  if (!id) throw new Error(`no rsvp id in ${page.url()}`);
  return id;
}

async function guestFlow(host: Host, guestCtx: BrowserContext): Promise<void> {
  const page = await guestCtx.newPage();
  watch(page, "guest-flow");
  const email = `gus.${run}@example.org`;
  // Two-part bond through the real hold page: share then rest, then the ticket.
  const split = await createEvent(host, eventInput(`Browser late share ${run}`, { doorsCloseAt: Date.now() + 20 * HOUR + 30 * 60_000, lateSharePct: 50 }));
  const splitId = await reserveInBrowser(page, split.slug, email, /Reserve with a 10 CKB hold/);
  await page.waitForURL(new RegExp(`/t/${splitId}`), { timeout: 60_000 });
  await page.getByText("Late share (50%)").waitFor({ timeout: 30_000 });
  await shoot(page, "flow-partial-ticket");
  const st = await call<{ status: string; holdParts: { part: string; state: string }[] }>(`/api/rsvps/${splitId}`, {
    secret: await page.evaluate(() => new Promise<string>((res) => {
      const req = indexedDB.open("vowd");
      req.onsuccess = () => {
        const tx = req.result.transaction("tickets", "readonly").objectStore("tickets").getAll();
        tx.onsuccess = () => res((tx.result as { rsvpSecret: string; createdAt: number }[]).sort((a, b) => b.createdAt - a.createdAt)[0]!.rsvpSecret);
      };
    })),
  });
  if (st.status !== "held" || st.holdParts.map((h) => `${h.part}:${h.state}`).join() !== "share:held,rest:held") throw new Error(`two-part lock in the browser: ${JSON.stringify(st)}`);
  step("hold page paid the share then the rest; ticket held with both parts");

  // A record of two check-ins from this browser's wallet, then a waiver event.
  for (let i = 1; i <= 2; i++) {
    const ev = await createEvent(host, eventInput(`Browser record ${i} ${run}`, {}));
    const id = await reserveInBrowser(page, ev.slug, email, /Reserve with a 10 CKB hold/);
    await page.waitForURL(new RegExp(`/t/${id}`), { timeout: 60_000 });
    await page.getByText("Your seat is held").first().waitFor({ timeout: 30_000 });
    const link = await host.req<{ url: string }>("POST", `/api/host/events/${ev.id}/door-links`, { label: "Door 1" });
    const token = link.url.split("/door/")[1]!;
    const res = await call<{ result: string }>(`/api/door/${token}/checkin-by-name`, { body: { rsvpId: id } });
    if (res.result !== "checked_in") throw new Error(`check-in ${i}: ${res.result}`);
  }
  const trustedEv = await createEvent(host, eventInput(`Browser trusted ${run}`, { trustedWaiver: true }));
  const tid = await reserveInBrowser(page, trustedEv.slug, email, /Reserve with a 10 CKB hold/);
  if (page.url().includes("/hold/")) {
    await page.getByText(/No bond needed: your attendance record|Your seat is confirmed/).first().waitFor({ timeout: 30_000 });
    await shoot(page, "flow-trusted-hold");
  }
  await page.waitForURL(new RegExp(`/t/${tid}`), { timeout: 60_000 });
  await page.getByText("Your seat is confirmed").waitFor({ timeout: 30_000 });
  await shoot(page, "flow-trusted-ticket");
  step("hold page skipped the bond for this browser's wallet record; ticket confirmed with no hold");
}

async function eventForm(hostCtx: BrowserContext): Promise<void> {
  const page = await hostCtx.newPage();
  watch(page, "event-form");
  await page.goto(`${BASE}/host/events/new`);
  await page.getByLabel("Close the doors at a set time").check();
  await page.getByLabel("Keep only part of the bond from late arrivals").check();
  await page.getByLabel("Approve each guest").check();
  await page.getByLabel("Skip the bond for guests with a good record").check();
  await page.getByLabel("Kept from a late arrival (%)").waitFor();
  await page.getByLabel("Answer requests by").waitFor();
  await page.getByLabel("Checked-in events needed").waitFor();
  await shoot(page, "event-form-rules");
  step("event form: the three rules with their settings");
}

async function main(): Promise<void> {
  mkdirSync(OUT, { recursive: true });
  const host = new Host();
  await host.login(`rules-ui-${run}@example.org`);
  await host.req("POST", "/api/host/demo-node", {});
  const browser = await chromium.launch({ channel: "chrome" });
  const hostCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await hostCtx.addCookies([{ name: "vowd_session", value: host.cookie.split("=").slice(1).join("="), url: BASE }]);
  const guestCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    // Open pages keep live streams (SSE); close them between sections so the browser's
    // per-host connection limit never stalls the next page.
    const closeAll = async () => {
      for (const p of [...hostCtx.pages(), ...guestCtx.pages()]) await p.close();
    };
    const sections: [string, () => Promise<void>][] = [
      ["approval", () => approval(host, hostCtx, guestCtx)],
      ["trusted", () => trusted(host, hostCtx, guestCtx)],
      ["partial", () => partial(host, hostCtx, guestCtx)],
      ["form", () => eventForm(hostCtx)],
      ["flow", () => guestFlow(host, guestCtx)],
    ];
    for (const [name, run] of sections) {
      if (WHICH !== name && WHICH !== "all") continue;
      await run();
      await closeAll();
    }
  } finally {
    await browser.close();
  }
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    process.exit(1);
  }
  console.log("RULES UI PASS");
}

main().catch((err: unknown) => {
  console.error("RULES UI FAIL", err instanceof Error ? err.message : err);
  process.exit(1);
});
