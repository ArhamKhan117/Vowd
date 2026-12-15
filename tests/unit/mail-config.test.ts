// Resend is switched on by configuration alone. A half-configured provider must fail at start,
// and every send must be safe to retry.
import { describe, expect, it } from "vitest";
import { loadConfig } from "@/lib/server/config";
import type { Ctx } from "@/lib/server/context";
import { deliverPendingEmails, queueEmail } from "@/lib/server/services/mail";
import { makeTestEnv, testConfigEnv } from "../helpers/ctx";

describe("Resend configuration", () => {
  it("needs an API key and a sender on a real domain", () => {
    expect(() => loadConfig(testConfigEnv({ MAIL_PROVIDER: "resend" }))).toThrow(/RESEND_API_KEY/);
    expect(() => loadConfig(testConfigEnv({ MAIL_PROVIDER: "resend", RESEND_API_KEY: "re_x" }))).toThrow(/MAIL_FROM/);
    expect(() => loadConfig(testConfigEnv({ MAIL_PROVIDER: "resend", RESEND_API_KEY: "re_x", MAIL_FROM: "Vowd <tickets@vowd.local>" }))).toThrow(/MAIL_FROM/);
    const c = loadConfig(testConfigEnv({ MAIL_PROVIDER: "resend", RESEND_API_KEY: "re_x", MAIL_FROM: "Vowd <tickets@example.org>", MAIL_REPLY_TO: "team@example.org" }));
    expect(c.MAIL_PROVIDER).toBe("resend");
    expect(c.MAIL_REPLY_TO).toBe("team@example.org");
  });

  it("sends with an idempotency key per email, the reply-to address, and spaced requests", async () => {
    const env = makeTestEnv();
    const ctx: Ctx = {
      ...env.ctx,
      config: { ...env.ctx.config, MAIL_PROVIDER: "resend", RESEND_API_KEY: "re_test", MAIL_FROM: "Vowd <tickets@example.org>", MAIL_REPLY_TO: "team@example.org" },
    };
    const ids = [1, 2].map((i) => queueEmail(ctx, { to: `g${i}@example.org`, kind: "test", subject: "Hi", text: "Hello" }));
    const calls: { at: number; key: string | null; body: { reply_to?: string } }[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      calls.push({ at: Date.now(), key: new Headers(init?.headers).get("idempotency-key"), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({ id: `re_${calls.length}` }), { status: 200 });
    }) as typeof fetch;
    expect(await deliverPendingEmails(ctx, { fetchImpl, spacingMs: 60 })).toBe(2);
    expect(calls.map((c) => c.key)).toEqual(ids.map((id) => `vowd-email-${id}`));
    expect(calls[0]!.body.reply_to).toBe("team@example.org");
    expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(55);
  });
});
