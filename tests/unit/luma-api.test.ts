// The Luma API client against the fake Luma server (documented shapes): auth, pagination,
// registrant filtering, rate-limit and error mapping, size caps and the fixed base URL.
import { describe, expect, it } from "vitest";
import { loadConfig } from "@/lib/server/config";
import { LUMA_PAGE_LIMIT, LumaApiError, LumaClient, lumaSlug } from "@/lib/server/services/luma-api";
import { FakeLuma } from "../helpers/luma-fake";
import { testConfigEnv } from "../helpers/ctx";

const BASE = "https://public-api.luma.com";
const T = Date.parse("2026-12-20T18:00:00Z");

function setup(opts: { maxPageSize?: number; plus?: boolean } = {}) {
  const fake = new FakeLuma({ maxPageSize: opts.maxPageSize, now: () => T });
  const cal = fake.addCalendar("Nairobi Builders", opts.plus ?? true);
  const key = fake.addKey(cal.id);
  const client = (k = key) => new LumaClient({ apiKey: k, baseUrl: BASE, fetchImpl: fake.fetch, now: () => T });
  return { fake, cal, key, client };
}

describe("Luma API client", () => {
  it("validates a calendar key and reports its calendar", async () => {
    const { fake, cal, client } = setup();
    const self = await client().getSelf();
    expect(self).toMatchObject({ scope: "calendar", calendar: { id: cal.id, name: "Nairobi Builders" } });
    expect(self.id).toMatch(/^apik-/);
    expect(fake.log[0]).toMatchObject({ method: "GET", path: "/v1/api-keys/get-self" });
    const org = fake.addKey(null, { orgId: "org-9" });
    expect(await client(org).getSelf()).toMatchObject({ scope: "organization", calendar: null });
  });

  it("sends the key only in x-luma-api-key, refuses redirects and never puts the key in errors", async () => {
    const seen: RequestInit[] = [];
    const { fake, key } = setup();
    const spy = (async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(init ?? {});
      return fake.fetch(input, init);
    }) as typeof fetch;
    await new LumaClient({ apiKey: key, baseUrl: BASE, fetchImpl: spy }).getSelf();
    expect(seen[0]!.redirect).toBe("error");
    expect((seen[0]!.headers as Record<string, string>)["x-luma-api-key"]).toBe(key);
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);

    fake.inject("/v1/api-keys/get-self", 302, { headers: { location: "https://evil.example/" } });
    const err = await new LumaClient({ apiKey: key, baseUrl: BASE, fetchImpl: spy }).getSelf().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LumaApiError);
    expect(seen).toHaveLength(2);
    expect(String((err as Error).message)).not.toContain(key);
  });

  it("maps 401, 403 (no Luma Plus), 404, 429 and 5xx", async () => {
    const { fake, key, client } = setup();
    fake.revokeKey(key);
    await expect(client().getSelf()).rejects.toMatchObject({ kind: "auth", status: 401 });

    const noPlus = setup({ plus: false });
    await expect(noPlus.client().getSelf()).rejects.toMatchObject({ kind: "auth", status: 403 });

    const s = setup();
    await expect(s.client().getEvent("evt-missing")).rejects.toMatchObject({ kind: "not_found" });
    s.fake.inject("/v1/events/get", 429, { headers: { "retry-after": "37" } });
    await expect(s.client().getEvent("evt-x")).rejects.toMatchObject({ kind: "rate_limited", retryAfterMs: 37_000 });
    s.fake.inject("/v1/events/get", 429);
    await expect(s.client().getEvent("evt-x")).rejects.toMatchObject({ kind: "rate_limited", retryAfterMs: 60_000 });
    s.fake.inject("/v1/events/get", 503);
    await expect(s.client().getEvent("evt-x")).rejects.toMatchObject({ kind: "unavailable" });
    s.fake.inject("/v1/events/get", 400, { body: { message: "event_id is invalid" } });
    await expect(s.client().getEvent("evt-x")).rejects.toMatchObject({ kind: "bad_request", message: "Luma answered with HTTP 400: event_id is invalid." });
    const down = new LumaClient({ apiKey: key, baseUrl: BASE, fetchImpl: (async () => Promise.reject(new TypeError("fetch failed"))) as typeof fetch });
    await expect(down.getSelf()).rejects.toMatchObject({ kind: "unavailable", status: 0 });
  });

  it("blocks the key for a minute after going over the per-minute limit, like Luma", async () => {
    const fake = new FakeLuma({ rateLimitPerMinute: 3, now: () => T });
    const cal = fake.addCalendar("Small");
    const c = new LumaClient({ apiKey: fake.addKey(cal.id), baseUrl: BASE, fetchImpl: fake.fetch, now: () => T });
    await c.getSelf();
    expect(c.rate).toEqual({ remaining: 2, resetAt: T + 60_000 });
    await c.getSelf();
    await c.getSelf();
    expect(c.rate.remaining).toBe(0);
    await expect(c.getSelf()).rejects.toMatchObject({ kind: "rate_limited", retryAfterMs: 60_000 });
  });

  it("reads every guest page, keeps registrants only and the earliest ticket check-in", async () => {
    const { fake, cal, client } = setup({ maxPageSize: 50 });
    const ev = fake.addEvent(cal.id, "Fiber night", T + 3_600_000, T + 7_200_000);
    for (let i = 0; i < 120; i++) fake.addGuest(ev.id, { email: `Guest${i}@Example.org`, name: `Guest ${i}` });
    fake.addGuest(ev.id, { email: "pending@example.org", status: "pending_approval" });
    fake.addGuest(ev.id, { email: "wait@example.org", status: "waitlist", name: "Wai Ting" });
    fake.addGuest(ev.id, { email: "invited@example.org", status: "invited" });
    fake.addGuest(ev.id, { email: "declined@example.org", status: "declined" });
    fake.addGuest(ev.id, { email: "in@example.org", name: "Ina Door", checkedInAt: T - 60_000 });
    const c = client();
    const guests = await c.listGuests(ev.id);
    // 125 guests at a server cap of 50 per page: 3 pages even though we asked for 100.
    expect(fake.requests("/v1/events/guests/list")).toBe(3);
    expect(fake.log.find((l) => l.path === "/v1/events/guests/list")!.query.pagination_limit).toBe(String(LUMA_PAGE_LIMIT));
    expect(guests).toHaveLength(123);
    expect(guests.find((g) => g.email === "guest7@example.org")).toEqual({ email: "guest7@example.org", name: "Guest 7", approvalStatus: "approved", checkedInAt: null });
    expect(guests.find((g) => g.email === "in@example.org")!.checkedInAt).toBe(T - 60_000);
    expect(guests.map((g) => g.email)).not.toContain("invited@example.org");
    expect(guests.map((g) => g.email)).not.toContain("declined@example.org");
    // Only these four fields leave the client: no QR codes, phone numbers or answers.
    expect(Object.keys(guests[0]!).sort()).toEqual(["approvalStatus", "checkedInAt", "email", "name"]);
  });

  it("refuses a repeated cursor and a page that is not a list", async () => {
    const { fake, cal, client } = setup();
    const ev = fake.addEvent(cal.id, "Loop", T, T + 1);
    fake.inject("/v1/events/guests/list", 200, { body: { entries: [], has_more: true, next_cursor: "same" }, times: 2 });
    await expect(client().listGuests(ev.id)).rejects.toMatchObject({ kind: "bad_response", message: "Luma repeated a page cursor." });
    fake.inject("/v1/events/guests/list", 200, { body: { guests: [] } });
    await expect(client().listGuests(ev.id)).rejects.toMatchObject({ kind: "bad_response" });
  });

  it("caps the response size", async () => {
    const { key } = setup();
    const huge = (async () => new Response("x".repeat(3 * 1024 * 1024), { status: 200 })) as typeof fetch;
    await expect(new LumaClient({ apiKey: key, baseUrl: BASE, fetchImpl: huge }).getSelf()).rejects.toMatchObject({ kind: "bad_response", message: "Luma's answer was too large." });
  });

  it("lists managed events and resolves a saved Luma link", async () => {
    const { fake, cal, client } = setup();
    const later = fake.addEvent(cal.id, "Later", T + 10 * 86_400_000, T + 10 * 86_400_000 + 3_600_000);
    const soon = fake.addEvent(cal.id, "Soon", T + 86_400_000, T + 86_400_000 + 3_600_000);
    fake.addEvent(cal.id, "Old", T - 10 * 86_400_000, T - 10 * 86_400_000 + 3_600_000);
    const events = await client().listEvents(T - 86_400_000);
    expect(events.map((e) => e.name)).toEqual(["Soon", "Later"]);
    expect(events[0]).toMatchObject({ id: soon.id, access: "manage", platform: "luma", url: soon.slug, startsAt: T + 86_400_000 });
    expect(await client().lookupEventId(`https://luma.com/${later.slug}`)).toBe(later.id);
    expect(await client().lookupEventId("https://luma.com/nothing")).toBeNull();
  });

  it("compares Luma links by their last path segment", () => {
    expect(lumaSlug("https://lu.ma/AbC123?utm=x")).toBe("abc123");
    expect(lumaSlug("https://luma.com/abc123/")).toBe("abc123");
    expect(lumaSlug("abc123")).toBe("abc123");
    expect(lumaSlug("")).toBe("");
  });

  it("only lets a loopback address replace Luma's base URL", () => {
    const ok = (v?: string) => () => loadConfig(testConfigEnv(v === undefined ? {} : { LUMA_API_URL: v }));
    expect(ok()().LUMA_API_URL).toBe(BASE);
    expect(ok("http://127.0.0.1:41072")().LUMA_API_URL).toBe("http://127.0.0.1:41072");
    for (const bad of ["https://evil.example", "http://169.254.169.254:80", "http://127.0.0.1.evil.example:80", "https://public-api.luma.com.evil.example"]) {
      expect(ok(bad), bad).toThrow(/LUMA_API_URL/);
    }
  });
});
