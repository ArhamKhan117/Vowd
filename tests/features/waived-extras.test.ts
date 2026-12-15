// A seat whose bond was waived (a trusted guest) is a confirmed seat everywhere a held seat shows:
// the public first-name preview, the reminder emails and Luma's committed set.
import { describe, expect, it } from "vitest";
import { runReminders } from "@/lib/server/jobs/reminders";
import { guestsPreview } from "@/lib/server/services/guest-names";
import { HOUR, makeTestEnv, seedEvent, seedHost, seedRsvp } from "../helpers/ctx";

describe("waived seats", () => {
  it("show in the guests preview", () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    seedRsvp(env, ev, { state: "waived", public_first_name: "Ada" });
    seedRsvp(env, ev, { state: "held", public_first_name: "Grace" });
    const p = guestsPreview(env.ctx, ev.id);
    expect(p.names.sort()).toEqual(["Ada", "Grace"]);
  });

  it("get the reminder as a confirmed seat, not a call to hold one", async () => {
    const env = makeTestEnv();
    const ev = seedEvent(env, seedHost(env));
    seedRsvp(env, ev, { state: "waived", created_at: env.clock.now() - 2 * HOUR });
    env.clock.advance(ev.starts_at - env.clock.now() - 2 * HOUR + 60_000);
    await runReminders(env.ctx);
    const mail = env.ctx.db.prepare("SELECT subject, text_body FROM emails WHERE kind LIKE 'reminder_%'").get() as { subject: string; text_body: string };
    expect(mail.subject).toMatch(/^Reminder:/);
    expect(mail.text_body).toMatch(/confirmed, with no bond/);
  });
});
