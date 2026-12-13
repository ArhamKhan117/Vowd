// Luma webhooks: signature verification (valid, tampered, wrong secret, stale, malformed,
// rotation), the route (410 for unknown hooks, duplicates ignored, size cap) and the effect (the
// linked event is queued for the worker's next sync, nothing else changes).
import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Ctx } from "@/lib/server/context";
import { connectLuma, disconnectLuma, getLink, getLumaConnection, linkLumaEvent } from "@/lib/server/services/luma-sync";
import { lumaEventIdOf, signLumaPayload, verifyLumaSignature } from "@/lib/server/services/luma-webhook";
import { lumaEnv, type LumaEnv } from "../helpers/luma-env";

const holder = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/server/context", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/server/context")>();
  return { ...mod, getContext: () => holder.ctx as Ctx };
});

const route = await import("@/app/api/luma/webhook/[hook]/route");

const SECRET = "whsec_test_secret";
const NOW = Date.parse("2026-12-20T18:00:00Z");

describe("Luma webhook signature", () => {
  const body = Buffer.from('{"type":"guest.updated","data":{"id":"gst-1"}}');
  const t = Math.floor(NOW / 1000);
  const good = `t=${t},v1=${signLumaPayload(SECRET, t, body)}`;

  it("accepts Luma's documented scheme over the raw body", () => {
    expect(verifyLumaSignature(SECRET, good, body, NOW)).toBe("ok");
    // Matches Luma's published Node example: HMAC-SHA256 hex of `${t}.${body}`.
    expect(signLumaPayload(SECRET, t, body)).toBe(createHmac("sha256", SECRET).update(`${t}.${body.toString()}`).digest("hex"));
    // Several v1 values (secret rotation): any match passes.
    expect(verifyLumaSignature(SECRET, `t=${t},v1=${"0".repeat(64)},v1=${signLumaPayload(SECRET, t, body)}`, body, NOW)).toBe("ok");
  });

  it("refuses tampering, other secrets, old timestamps and malformed headers", () => {
    expect(verifyLumaSignature(SECRET, good, Buffer.from(body.toString().replace("gst-1", "gst-2")), NOW)).toBe("bad_signature");
    expect(verifyLumaSignature("whsec_other", good, body, NOW)).toBe("bad_signature");
    expect(verifyLumaSignature(SECRET, good, body, NOW + 6 * 60_000)).toBe("stale");
    expect(verifyLumaSignature(SECRET, good, body, NOW - 6 * 60_000)).toBe("stale");
    for (const h of [null, "", "v1=abc", `t=${t}`, "t=abc,v1=00", `t=${t};v1=00`, "x".repeat(2000)]) {
      expect(verifyLumaSignature(SECRET, h, body, NOW), String(h)).toBe("malformed");
    }
  });

  it("finds the Luma event a delivery is about", () => {
    expect(lumaEventIdOf({ type: "guest.updated", data: { id: "gst-1", event: { id: "evt-1" } } })).toBe("evt-1");
    expect(lumaEventIdOf({ type: "event.updated", data: { id: "evt-2" } })).toBe("evt-2");
    expect(lumaEventIdOf({ type: "calendar.person.subscribed", data: { email: "x" } })).toBeNull();
    expect(lumaEventIdOf("nonsense")).toBeNull();
  });
});

describe("Luma webhook route", () => {
  async function setup(): Promise<LumaEnv & { hookUrl: string; post: (r: Request) => Promise<Response> }> {
    const env = lumaEnv({ publicUrl: "https://vowd.example.org" });
    holder.ctx = env.ctx;
    await connectLuma(env.ctx, env.host, env.key, env.opts);
    await linkLumaEvent(env.ctx, env.host, env.ev, env.lumaEv.id, env.opts);
    const conn = getLumaConnection(env.ctx, env.host.id)!;
    const post = (r: Request) => route.POST(r, { params: Promise.resolve({ hook: new URL(r.url).pathname.split("/").at(-1)! }) });
    return { ...env, hookUrl: `https://vowd.example.org/api/luma/webhook/${conn.hook_id}`, post };
  }
  afterEach(() => vi.unstubAllGlobals());

  it("queues a sync of the linked event for a valid delivery, once per Webhook-Id", async () => {
    const env = await setup();
    const hook = [...env.fake.webhooks.values()][0]!;
    expect(getLink(env.ctx, env.ev.id)!.next_sync_at).toBeGreaterThan(env.clock.now());
    const guest = env.fake.addGuest(env.lumaEv.id, { email: "late@example.org", name: "Late Comer" });
    const res = await env.post(env.fake.webhookRequest(hook, "guest.registered", env.fake.guestPayload(env.lumaEv.id, guest), { deliveryId: "msg_1" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, queued: 1 });
    expect(getLink(env.ctx, env.ev.id)!.next_sync_at).toBe(0);
    expect(getLumaConnection(env.ctx, env.host.id)!.last_webhook_at).toBe(env.clock.now());
    // The delivery itself writes no guest data: the worker reads Luma.
    expect((env.ctx.db.prepare("SELECT COUNT(*) AS n FROM luma_guests").get() as { n: number }).n).toBe(0);

    const again = await env.post(env.fake.webhookRequest(hook, "guest.registered", env.fake.guestPayload(env.lumaEv.id, guest), { deliveryId: "msg_1" }));
    expect(await again.json()).toEqual({ ok: true, duplicate: true });

    const eventUpdate = await env.post(env.fake.webhookRequest(hook, "event.updated", env.fake.eventJson(env.lumaEv, "manage")));
    expect(await eventUpdate.json()).toEqual({ ok: true, queued: 1 });
  });

  it("refuses bad signatures, stale and tampered deliveries without queuing anything", async () => {
    const env = await setup();
    const hook = [...env.fake.webhooks.values()][0]!;
    const data = { id: env.lumaEv.id };
    const before = getLink(env.ctx, env.ev.id)!.next_sync_at;
    for (const req of [
      env.fake.webhookRequest(hook, "event.updated", data, { secret: "whsec_forged" }),
      env.fake.webhookRequest(hook, "event.updated", data, { tamper: true }),
      env.fake.webhookRequest(hook, "event.updated", data, { timestampS: Math.floor(env.clock.now() / 1000) - 600 }),
      new Request(hook.url, { method: "POST", body: JSON.stringify({ type: "event.updated", data }) }),
    ]) {
      const res = await env.post(req);
      expect(res.status).toBe(401);
    }
    expect(getLink(env.ctx, env.ev.id)!.next_sync_at).toBe(before);
    expect((env.ctx.db.prepare("SELECT COUNT(*) AS n FROM luma_webhook_deliveries").get() as { n: number }).n).toBe(0);
  });

  it("answers 410 for unknown hooks (Luma then pauses them) and caps the body", async () => {
    const env = await setup();
    const hook = [...env.fake.webhooks.values()][0]!;
    const unknown = { ...hook, url: "https://vowd.example.org/api/luma/webhook/AAAAAAAAAAAAAAAAAAAAAAAA" };
    expect((await env.post(env.fake.webhookRequest(unknown, "event.updated", { id: "x" }))).status).toBe(410);
    expect((await env.post(env.fake.webhookRequest({ ...hook, url: "https://vowd.example.org/api/luma/webhook/..%2F" }, "event.updated", {}))).status).toBe(410);
    const big = new Request(hook.url, { method: "POST", headers: { "webhook-signature": "t=1,v1=00" }, body: "x".repeat(300 * 1024) });
    expect((await env.post(big)).status).toBe(413);

    // After a disconnect the old hook id is unknown too.
    await disconnectLuma(env.ctx, env.host, env.opts);
    expect((await env.post(env.fake.webhookRequest(hook, "event.updated", { id: env.lumaEv.id }))).status).toBe(410);
  });
});

describe("Luma webhook route, unknown hooks", () => {
  it("answers 410 without writing anything or reading the body", async () => {
    const env = lumaEnv({ publicUrl: "https://vowd.example.org" });
    holder.ctx = env.ctx;
    const rows = () => (env.ctx.db.prepare("SELECT COUNT(*) AS n FROM rate_limits").get() as { n: number }).n;
    const before = rows();
    for (let i = 0; i < 50; i++) {
      const hook = `unknownhook${String(i).padStart(4, "0")}`;
      const req = new Request(`https://vowd.example.org/api/luma/webhook/${hook}`, { method: "POST", body: "x".repeat(1000) });
      const res = await route.POST(req, { params: Promise.resolve({ hook }) });
      expect(res.status).toBe(410);
    }
    expect(rows()).toBe(before);
  });
});
