import { describe, expect, it, vi } from "vitest";
import type { Ctx } from "@/lib/server/context";
import { LUMA_NOTE, lumaPrefill, parseLumaHtml } from "@/lib/server/services/luma";
import { body, hostEnv, hostRequest } from "./helpers";

const holder = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/server/context", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/server/context")>();
  return { ...mod, getContext: () => holder.ctx as Ctx };
});

const prefillRoute = await import("@/app/api/host/luma-prefill/route");

const PAGE = `<!doctype html><html><head>
<meta property="og:title" content="CKB Builders Meetup &amp; Fiber Workshop · Luma">
<meta name="description" content="ignored">
<script type="application/ld+json">{"@context":"https://schema.org","@graph":[{"@type":"Organization","name":"Builders"},
 {"@type":"Event","name":"CKB Builders Meetup","startDate":"2026-12-16T16:00:00.000+03:00","endDate":"2026-12-16T18:00:00.000+03:00",
  "location":{"@type":"Place","name":"iHub","address":{"@type":"PostalAddress","streetAddress":"Senteu Plaza","addressLocality":"Nairobi","addressCountry":{"@type":"Country","name":"Kenya"}}}}]}</script>
</head><body><script id="__NEXT_DATA__" type="application/json">{"props":{"calendar":{"location":{"city":"Dubai"},"timezone":"Asia/Dubai"},
 "event":{"api_id":"evt-1","name":"CKB Builders Meetup","start_at":"2026-12-16T13:00:00.000Z","timezone":"Africa/Nairobi"},
 "hosts":[{"name":"Someone","timezone":"Europe/Rome"}]}}</script></body></html>`;

describe("Luma prefill", () => {
  it("reads og:title, JSON-LD times and place, and the page's time zone", () => {
    expect(parseLumaHtml(PAGE)).toEqual({
      title: "CKB Builders Meetup & Fiber Workshop",
      startsAt: Date.parse("2026-12-16T13:00:00Z"),
      endsAt: Date.parse("2026-12-16T15:00:00Z"),
      place: "iHub, Senteu Plaza, Nairobi, Kenya",
      timezone: "Africa/Nairobi",
    });
    const online = `<script type="application/ld+json">{"@type":"Event","name":"Online call","startDate":"2026-12-17T10:00:00Z","location":{"@type":"VirtualLocation","url":"https://meet.example"}}</script>`;
    expect(parseLumaHtml(online)).toEqual({ title: "Online call", startsAt: Date.parse("2026-12-17T10:00:00Z") });
    expect(parseLumaHtml("<html>nothing here</html>")).toEqual({});
    // A listing page full of city zones but no event start gives no time zone at all.
    expect(parseLumaHtml(`<meta property="og:title" content="Discover Events">{"slug":"dubai","timezone":"Asia/Dubai"}`)).toEqual({ title: "Discover Events" });
    expect(parseLumaHtml(`<script type="application/ld+json">{not json</script><meta property="og:title" content="X">`)).toEqual({ title: "X" });
  });

  it("only fetches https lu.ma and luma.com pages and refuses redirects that leave them", async () => {
    const seen: string[] = [];
    const fake = (responses: Record<string, Response>) =>
      (async (url: string | URL | Request) => {
        const u = String(url);
        seen.push(u);
        return responses[u] ?? new Response("missing", { status: 404 });
      }) as typeof fetch;

    for (const bad of ["http://lu.ma/x", "https://lu.ma.evil.example/x", "https://evil.example/lu.ma", "https://lu.ma:8443/x", "file:///etc/passwd"]) {
      await expect(lumaPrefill(bad, { fetchImpl: fake({}) }), bad).rejects.toMatchObject({ status: 400 });
    }
    expect(seen).toEqual([]);

    const away = fake({ "https://lu.ma/abc": new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest" } }) });
    await expect(lumaPrefill("https://lu.ma/abc", { fetchImpl: away })).rejects.toMatchObject({ status: 422, code: "luma_redirect" });

    const within = fake({
      "https://lu.ma/abc": new Response(null, { status: 301, headers: { location: "https://luma.com/abc" } }),
      "https://luma.com/abc": new Response(PAGE, { status: 200, headers: { "content-type": "text/html" } }),
    });
    const out = await lumaPrefill("https://lu.ma/abc", { fetchImpl: within });
    expect(out).toMatchObject({ title: "CKB Builders Meetup & Fiber Workshop", timezone: "Africa/Nairobi", note: LUMA_NOTE });
  });

  it("the route needs a signed-in host and rejects other sites", async () => {
    const env = hostEnv();
    holder.ctx = env.ctx;
    const res = await prefillRoute.POST(hostRequest(env, "/api/host/luma-prefill", { body: { url: "https://eventbrite.example/e/1" } }));
    expect(res.status).toBe(400);
    expect((await body<{ error: { code: string } }>(res)).error.code).toBe("bad_luma_url");
    expect((await prefillRoute.POST(hostRequest(env, "/api/host/luma-prefill", { body: { url: "https://lu.ma/x" }, csrf: null }))).status).toBe(403);
  });
});
