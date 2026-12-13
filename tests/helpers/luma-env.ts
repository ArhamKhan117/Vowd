// A signed-in host with a published event, a fake Luma calendar with a key and a matching Luma
// event, and helpers to seed Vowd tickets by email.
import type { EventRow, RsvpRow } from "@/lib/server/db/rows";
import type { RsvpState } from "@/lib/shared/domain";
import { hostEnv, type HostEnv } from "../api/host/helpers";
import { seedEvent, seedRsvp, type TestEnv } from "./ctx";
import { FakeLuma, type FakeCalendar, type FakeEvent } from "./luma-fake";

export interface LumaEnv extends HostEnv {
  fake: FakeLuma;
  cal: FakeCalendar;
  key: string;
  ev: EventRow;
  lumaEv: FakeEvent;
  opts: { fetchImpl: typeof fetch };
}

export function lumaEnv(o: { maxPageSize?: number; rateLimitPerMinute?: number; publicUrl?: string } = {}): LumaEnv {
  const env = hostEnv();
  if (o.publicUrl) env.ctx.config = { ...env.ctx.config, VOWD_PUBLIC_URL: o.publicUrl };
  const fake = new FakeLuma({ maxPageSize: o.maxPageSize, rateLimitPerMinute: o.rateLimitPerMinute, now: () => env.clock.now() });
  const cal = fake.addCalendar("Nairobi Builders");
  const key = fake.addKey(cal.id);
  const ev = seedEvent(env, env.host, { title: "Fiber night" });
  const lumaEv = fake.addEvent(cal.id, "Fiber night on Luma", ev.starts_at, ev.ends_at);
  return { ...env, fake, cal, key, ev, lumaEv, opts: { fetchImpl: fake.fetch } };
}

/** A Vowd ticket for this email and name, in the given RSVP state. */
export function ticketFor(env: TestEnv, ev: EventRow, email: string, name: string, state: RsvpState = "held"): RsvpRow {
  const r = seedRsvp(env, ev, { state });
  env.ctx.db.prepare("UPDATE guests SET email = ?, name = ? WHERE id = ?").run(email, name, r.guest_id);
  return r;
}

export function lumaRows(env: TestEnv, eventId: string): { email: string; name: string; approval_status: string; checked_in_at: number | null }[] {
  return env.ctx.db.prepare("SELECT email, name, approval_status, checked_in_at FROM luma_guests WHERE event_id = ? ORDER BY email").all(eventId) as never;
}
