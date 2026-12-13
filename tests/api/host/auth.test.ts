import { describe, expect, it, vi } from "vitest";
import type { Ctx } from "@/lib/server/context";
import { ADMIN_HEADER_FAILURES, adminCookieValue } from "@/lib/server/auth/admin";
import { consumeMagicLink, requestMagicLink, SESSION_COOKIE } from "@/lib/server/auth/session";
import { loadConfig } from "@/lib/server/config";
import { deliverPendingEmails, listMailbox, mockedMailWarning, queueEmail, resetMailWarningForTests } from "@/lib/server/services/mail";
import { testConfigEnv } from "../../helpers/ctx";
import { body, hostEnv, hostRequest, ORIGIN, plainRequest } from "./helpers";

const holder = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/server/context", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/server/context")>();
  return { ...mod, getContext: () => holder.ctx as Ctx };
});

const login = await import("@/app/api/host/login/route");
const callback = await import("@/app/auth/callback/route");
const me = await import("@/app/api/host/me/route");
const logout = await import("@/app/api/host/logout/route");
const events = await import("@/app/api/host/events/route");
const adminLogin = await import("@/app/api/admin/login/route");
const adminOverview = await import("@/app/api/admin/overview/route");
const adminSession = await import("@/app/api/admin/session/route");
const mailbox = await import("@/app/api/dev/mailbox/route");

function linkToken(ctx: Ctx): string {
  const mail = listMailbox(ctx).find((m) => m.kind === "magic_link");
  const m = /\/auth\/callback\?token=([A-Za-z0-9_-]+)/.exec(mail?.text ?? "");
  if (!m) throw new Error("no sign-in link in the mailbox");
  return m[1]!;
}

const validEvent = (now: number) => ({
  title: "Fiber onboarding",
  startsAt: now + 24 * 3_600_000,
  endsAt: now + 25 * 3_600_000,
  timezone: "Africa/Nairobi",
  kind: "in_person",
  place: "iHub, Nairobi",
  capacity: 12,
  bondCkb: 100,
  releaseCutoffAt: now + 22 * 3_600_000,
  graceMinutes: 60,
});

describe("email sign-in", () => {
  it("emails a single-use link, creates the host on use and signs them in with a cookie", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const res = await login.POST(plainRequest("/api/host/login", { body: { email: "  New.Host@Example.org " }, origin: ORIGIN }));
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ sent: true, devMailbox: "/dev/mailbox" });
    // Mocked mail is delivered at once and stays readable in the dev mailbox.
    const mail = listMailbox(env.ctx)[0]!;
    expect(mail).toMatchObject({ to: "new.host@example.org", kind: "magic_link", state: "sent" });
    expect(env.ctx.db.prepare("SELECT COUNT(*) AS n FROM hosts WHERE email = ?").get("new.host@example.org")).toEqual({ n: 0 });

    const token = linkToken(env.ctx);
    const stored = env.ctx.db.prepare("SELECT token_hash FROM magic_links").all() as { token_hash: string }[];
    expect(stored.some((r) => r.token_hash.includes(token))).toBe(false); // only the hash is stored

    const cb = await callback.GET(plainRequest(`/auth/callback?token=${token}`));
    expect(cb.status).toBe(303);
    expect(cb.headers.get("location")).toBe(`${ORIGIN}/host`);
    const setCookie = cb.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${SESSION_COOKIE}=`);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=lax/i);
    expect(setCookie).toMatch(/Path=\//);
    expect(setCookie).toMatch(/Max-Age=2592000/);
    expect(setCookie).not.toMatch(/Secure/); // http public URL in tests

    const cookie = setCookie.split(";")[0]!;
    const meRes = await me.GET(plainRequest("/api/host/me", { cookie }));
    expect(meRes.status).toBe(200);
    const dto = await body<{ email: string; csrfToken: string; mode: string | null }>(meRes);
    expect(dto.email).toBe("new.host@example.org");
    expect(dto.csrfToken.length).toBeGreaterThan(20);
    expect(dto.mode).toBeNull();

    // Single use: the same link cannot sign in twice.
    const again = await callback.GET(plainRequest(`/auth/callback?token=${token}`));
    expect(again.headers.get("location")).toBe(`${ORIGIN}/host/login?error=expired`);
    expect(again.headers.get("set-cookie")).toBeNull();
  });

  it("expires links after 15 minutes and refuses made-up ones", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    await requestMagicLink(env.ctx, "late@example.org", "1.2.3.4");
    const token = linkToken(env.ctx);
    env.clock.advance(15 * 60_000 + 1);
    expect(consumeMagicLink(env.ctx, token)).toBeNull();
    expect(consumeMagicLink(env.ctx, "x".repeat(43))).toBeNull();
    const res = await callback.GET(plainRequest("/auth/callback?token=nope"));
    expect(res.headers.get("location")).toBe(`${ORIGIN}/host/login?error=expired`);
  });

  it("gives the same answer for known and unknown emails and rate-limits per email", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const known = await requestMagicLink(env.ctx, env.host.email, "1.1.1.1");
    const unknown = await requestMagicLink(env.ctx, "nobody@example.org", "1.1.1.2");
    expect(known).toEqual(unknown);
    for (let i = 0; i < 4; i++) await requestMagicLink(env.ctx, "nobody@example.org", `9.9.9.${i}`);
    await expect(requestMagicLink(env.ctx, "nobody@example.org", "9.9.9.99")).rejects.toMatchObject({ status: 429 });
    // Rate-limit buckets never hold the address itself.
    const buckets = env.ctx.db.prepare("SELECT bucket FROM rate_limits").all() as { bucket: string }[];
    expect(buckets.some((b) => b.bucket.includes("nobody"))).toBe(false);
  });

  it("refuses a cross-site login post", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const res = await login.POST(plainRequest("/api/host/login", { body: { email: "a@example.org" }, origin: "https://evil.example" }));
    expect(res.status).toBe(403);
  });
});

describe("session and CSRF", () => {
  it("requires a session, and for mutations the CSRF header and a same-origin request", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const input = validEvent(env.clock.now());

    expect((await events.GET(hostRequest(env, "/api/host/events", { cookie: null }))).status).toBe(401);
    expect((await events.GET(hostRequest(env, "/api/host/events"))).status).toBe(200); // reads need no CSRF

    const missing = await events.POST(hostRequest(env, "/api/host/events", { body: input, csrf: null }));
    expect(missing.status).toBe(403);
    expect((await body<{ error: { code: string } }>(missing)).error.code).toBe("bad_csrf");

    const wrong = await events.POST(hostRequest(env, "/api/host/events", { body: input, csrf: "x".repeat(32) }));
    expect(wrong.status).toBe(403);

    const crossSite = await events.POST(hostRequest(env, "/api/host/events", { body: input, origin: "https://evil.example" }));
    expect(crossSite.status).toBe(403);
    expect((await body<{ error: { code: string } }>(crossSite)).error.code).toBe("bad_origin");

    const noOrigin = await events.POST(hostRequest(env, "/api/host/events", { body: input, origin: null }));
    expect(noOrigin.status).toBe(403);

    const ok = await events.POST(hostRequest(env, "/api/host/events", { body: input }));
    expect(ok.status).toBe(201);
  });

  it("expires sessions after 30 days and logs out", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const out = await logout.POST(hostRequest(env, "/api/host/logout", { body: {} }));
    expect(out.status).toBe(200);
    expect(out.headers.get("set-cookie")).toMatch(new RegExp(`${SESSION_COOKIE}=;`));
    expect((await me.GET(hostRequest(env, "/api/host/me"))).status).toBe(401);

    const env2 = hostEnv();
    holder.ctx = env2.ctx;
    expect((await me.GET(hostRequest(env2, "/api/host/me"))).status).toBe(200);
    env2.clock.advance(30 * 24 * 3_600_000 + 1);
    expect((await me.GET(hostRequest(env2, "/api/host/me"))).status).toBe(401);
  });

  it("lets a host set the name shown on event pages", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const res = await me.PATCH(hostRequest(env, "/api/host/me", { method: "PATCH", body: { name: "Kisumu Builders" } }));
    expect(res.status).toBe(200);
    expect((await body<{ name: string }>(res)).name).toBe("Kisumu Builders");
  });
});

describe("admin", () => {
  it("signs in with the secret (cookie) or the header, and refuses otherwise", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    expect((await adminOverview.GET(plainRequest("/api/admin/overview"))).status).toBe(401);
    const bad = await adminLogin.POST(plainRequest("/api/admin/login", { body: { secret: "wrong-secret-value" }, origin: ORIGIN }));
    expect(bad.status).toBe(401);
    const ok = await adminLogin.POST(plainRequest("/api/admin/login", { body: { secret: env.ctx.config.VOWD_ADMIN_SECRET }, origin: ORIGIN }));
    expect(ok.status).toBe(200);
    const cookie = (ok.headers.get("set-cookie") ?? "").split(";")[0]!;
    expect(cookie.startsWith("vowd_admin=")).toBe(true);
    expect(cookie).not.toContain(env.ctx.config.VOWD_ADMIN_SECRET);
    expect((await adminOverview.GET(plainRequest("/api/admin/overview", { cookie }))).status).toBe(200);
    const viaHeader = await adminOverview.GET(plainRequest("/api/admin/overview", { headers: { "x-admin-secret": env.ctx.config.VOWD_ADMIN_SECRET } }));
    expect(viaHeader.status).toBe(200);
    expect((await adminOverview.GET(plainRequest("/api/admin/overview", { cookie: "vowd_admin=forged" }))).status).toBe(401);
  });

  it("locks an address out of the header path after 10 wrong secrets, even for the right one", async () => {
    const env = hostEnv();
    const ctx: Ctx = { ...env.ctx, config: { ...env.ctx.config, VOWD_TRUSTED_PROXY_HEADER: "x-forwarded-for" } };
    holder.ctx = ctx;
    const from = (ip: string, secret: string) => plainRequest("/api/admin/overview", { headers: { "x-admin-secret": secret, "x-forwarded-for": ip } });
    // Right answers never count towards the lockout.
    for (let i = 0; i < 12; i++) expect((await adminOverview.GET(from("203.0.113.1", ctx.config.VOWD_ADMIN_SECRET))).status).toBe(200);
    for (let i = 0; i < ADMIN_HEADER_FAILURES; i++) expect((await adminOverview.GET(from("203.0.113.1", `wrong-guess-${i}`))).status).toBe(401);
    const locked = await adminOverview.GET(from("203.0.113.1", ctx.config.VOWD_ADMIN_SECRET));
    expect(locked.status).toBe(429);
    expect((await adminSession.GET(from("203.0.113.1", ctx.config.VOWD_ADMIN_SECRET))).status).toBe(429);
    // Another address, and the signed-in cookie, are unaffected.
    expect((await adminOverview.GET(from("203.0.113.2", ctx.config.VOWD_ADMIN_SECRET))).status).toBe(200);
    const cookie = `vowd_admin=${adminCookieValue(ctx.config)}`;
    expect((await adminOverview.GET(plainRequest("/api/admin/overview", { cookie, headers: { "x-forwarded-for": "203.0.113.1" } }))).status).toBe(200);
    env.clock.advance(15 * 60_000);
    expect((await adminOverview.GET(from("203.0.113.1", ctx.config.VOWD_ADMIN_SECRET))).status).toBe(200);
  });
});

describe("mail", () => {
  it("dev mode marks mail sent and shows it in the mailbox; the mailbox hides on public hosts", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    queueEmail(env.ctx, { to: "g@example.org", subject: "Hello", text: "Hi", kind: "rsvp_confirmation" });
    expect(await deliverPendingEmails(env.ctx)).toBe(1);
    const row = env.ctx.db.prepare("SELECT state, provider_id FROM emails").get() as { state: string; provider_id: string };
    expect(row).toEqual({ state: "sent", provider_id: "dev-mailbox" });
    const list = await body<{ subject: string }[]>(await mailbox.GET());
    expect(list[0]!.subject).toBe("Hello");

    holder.ctx = { ...env.ctx, config: { ...env.ctx.config, VOWD_PUBLIC_URL: "https://vowd.example" } };
    expect((await mailbox.GET()).status).toBe(404);
    holder.ctx = { ...env.ctx, config: { ...env.ctx.config, VOWD_PUBLIC_URL: "https://vowd.example", VOWD_DEV_MAILBOX: "1" } };
    expect((await mailbox.GET()).status).toBe(200);
    holder.ctx = { ...env.ctx, config: { ...env.ctx.config, MAIL_PROVIDER: "resend" } };
    expect((await mailbox.GET()).status).toBe(404);
  });

  it("a public mailbox (VOWD_DEV_MAILBOX=1) never lists sign-in links and strips ticket secrets", async () => {
    const env = hostEnv();
    const local = env.ctx;
    const hosted: Ctx = { ...env.ctx, config: { ...env.ctx.config, VOWD_PUBLIC_URL: "https://vowd.example", VOWD_DEV_MAILBOX: "1" } };
    holder.ctx = hosted;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined); // mocked email on a public URL
    // The sign-in page no longer points at a mailbox that would not show the link, and says no email is coming.
    const res = await login.POST(plainRequest("/api/host/login", { body: { email: "victim@example.org" }, origin: "https://vowd.example" }));
    expect(await body(res)).toEqual({ sent: true, emailOff: true });
    queueEmail(hosted, {
      to: "ada@example.org",
      subject: "Your seat",
      text: "Your ticket: https://vowd.example/t/r123#s=SECRETSECRETSECRET\nRelease: https://vowd.example/t/r123?release=1",
      kind: "rsvp_reserved",
    });
    queueEmail(hosted, { to: "x@example.org", subject: "Link", text: "Go: https://vowd.example/auth/callback?token=TOKENTOKEN&x=1", kind: "other" });
    await deliverPendingEmails(hosted);
    warn.mockRestore();

    const list = await body<{ kind: string; to: string; text: string; redacted: boolean }[]>(await mailbox.GET());
    expect(list.map((m) => m.kind).sort()).toEqual(["other", "rsvp_reserved"]);
    const all = JSON.stringify(list);
    for (const secret of ["SECRETSECRETSECRET", "TOKENTOKEN", "victim@", "ada@example.org"]) expect(all).not.toContain(secret);
    const seat = list.find((m) => m.kind === "rsvp_reserved")!;
    expect(seat.text).toContain("https://vowd.example/t/r123#s=[redacted]");
    expect(seat.text).toContain("?release=1");
    expect(seat.to).toBe("a***@example.org");
    expect(seat.redacted).toBe(true);
    expect(list.find((m) => m.kind === "other")!.text).toContain("callback?token=[redacted]&x=1");

    // Locally, with VOWD_DEV_MAILBOX unset, the developer sees everything, sign-in links included.
    holder.ctx = local;
    const full = listMailbox(local);
    expect(full.some((m) => m.kind === "magic_link" && m.text.includes("/auth/callback?token="))).toBe(true);
    expect(full.every((m) => !m.redacted)).toBe(true);
    // An empty VOWD_DEV_MAILBOX (as in .env.example) is unset.
    expect(listMailbox({ ...local, config: { ...local.config, VOWD_DEV_MAILBOX: "" } }).some((m) => m.kind === "magic_link")).toBe(true);
    // VOWD_DEV_MAILBOX=1 makes even a local mailbox display-only.
    expect(listMailbox({ ...local, config: { ...local.config, VOWD_DEV_MAILBOX: "1" } }).some((m) => m.kind === "magic_link")).toBe(false);
  });

  it("warns loudly and marks email unsent when a public server leaves MAIL_PROVIDER unset", async () => {
    const publicEnv = { VOWD_PUBLIC_URL: "https://vowd.example" };
    expect(loadConfig(testConfigEnv()).MAIL_PROVIDER).toBe("dev");
    expect(mockedMailWarning(loadConfig(testConfigEnv()))).toBeNull(); // local: dev is the norm
    expect(mockedMailWarning(loadConfig(testConfigEnv({ ...publicEnv, MAIL_PROVIDER: "dev" })))).toBeNull(); // chosen on purpose
    const unset = loadConfig(testConfigEnv(publicEnv));
    expect(unset).toMatchObject({ MAIL_PROVIDER: "dev", MAIL_PROVIDER_EXPLICIT: false });
    expect(mockedMailWarning(unset)).toMatch(/email is NOT being sent/);

    const env = hostEnv();
    const ctx: Ctx = { ...env.ctx, config: unset };
    resetMailWarningForTests();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    queueEmail(ctx, { to: "g@example.org", subject: "Hello", text: "Hi", kind: "rsvp_reserved" });
    await deliverPendingEmails(ctx);
    expect(warn.mock.calls.flat().join("\n")).toMatch(/email is NOT being sent/);
    expect(warn.mock.calls.flat().join("\n")).not.toContain("g@example.org");
    warn.mockRestore();
    expect(env.ctx.db.prepare("SELECT state, provider_id FROM emails").get()).toEqual({ state: "sent", provider_id: "dev-not-sent" });
  });

  it("resend: retries later on failure, never sends twice, gives up on a rejected address", async () => {
    const env = hostEnv();
    const ctx: Ctx = { ...env.ctx, config: { ...env.ctx.config, MAIL_PROVIDER: "resend", RESEND_API_KEY: "re_test_key" } };
    const sent: string[] = [];
    let mode: "fail" | "ok" | "reject" = "fail";
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(String(init?.body));
      if (mode === "fail") return new Response("busy", { status: 503 });
      if (mode === "reject") return new Response("{}", { status: 422 });
      return Response.json({ id: "re_123" });
    }) as typeof fetch;
    const id = queueEmail(ctx, { to: "g@example.org", subject: "Seat held", text: "Hi", kind: "lock_confirmation" });
    expect(await deliverPendingEmails(ctx, { fetchImpl })).toBe(0);
    expect(await deliverPendingEmails(ctx, { fetchImpl })).toBe(0); // backing off: not retried yet
    expect(sent).toHaveLength(1);
    env.clock.advance(31_000);
    mode = "ok";
    expect(await deliverPendingEmails(ctx, { fetchImpl })).toBe(1);
    expect(env.ctx.db.prepare("SELECT state, provider_id FROM emails WHERE id = ?").get(id)).toEqual({ state: "sent", provider_id: "re_123" });
    expect(await deliverPendingEmails(ctx, { fetchImpl })).toBe(0);
    expect(sent).toHaveLength(2);

    mode = "reject";
    const bad = queueEmail(ctx, { to: "bad@example.org", subject: "x", text: "x", kind: "offer" });
    await deliverPendingEmails(ctx, { fetchImpl });
    expect((env.ctx.db.prepare("SELECT state FROM emails WHERE id = ?").get(bad) as { state: string }).state).toBe("failed");
  });
});
