// Shared fixtures for the worker job tests: lock-and-pay through the simulator, and small readers.
import { getHold, markPaymentSent, observeHold, startLock, type SendPlan } from "@/lib/server/services/holds";
import type { HoldRow, RsvpRow } from "@/lib/server/db/rows";
import type { TestEnv } from "../helpers/ctx";

export interface Locked {
  plan: SendPlan;
  payer: string;
}

/** Issues the invoice for an RSVP; does not pay it. */
export async function lockOnly(env: TestEnv, rsvpId: string): Promise<SendPlan> {
  const res = await startLock(env.ctx, rsvpId, "system");
  if (!res.ok || !("plan" in res)) throw new Error(`lock failed: ${JSON.stringify(res)}`);
  return res.plan;
}

/** Locks, pays from a fresh simulated payer and (unless told not to) lets the backend observe it. */
export async function lockAndPay(env: TestEnv, rsvpId: string, opts: { observe?: boolean; online?: boolean } = {}): Promise<Locked> {
  const plan = await lockOnly(env, rsvpId);
  const payer = env.sim.addPayer({ online: true });
  env.sim.pay(payer, plan.invoice, plan.tlcExpiryLimitMs);
  markPaymentSent(env.ctx, rsvpId, plan.paymentHash, "system");
  if (opts.online === false) env.sim.setPayerOnline(payer, false);
  if (opts.observe !== false) await observeHold(env.ctx, plan.holdId);
  return { plan, payer };
}

export function hold(env: TestEnv, id: string): HoldRow {
  const h = getHold(env.ctx, id);
  if (!h) throw new Error(`hold ${id} missing`);
  return h;
}

export function rsvp(env: TestEnv, id: string): RsvpRow {
  return env.ctx.db.prepare("SELECT * FROM rsvps WHERE id = ?").get(id) as RsvpRow;
}

export function alarms(env: TestEnv, scope?: string): { scope: string; scope_id: string; level: string; message: string; cleared_at: number | null }[] {
  return (
    scope
      ? env.ctx.db.prepare("SELECT * FROM alarms WHERE scope = ? ORDER BY raised_at").all(scope)
      : env.ctx.db.prepare("SELECT * FROM alarms ORDER BY raised_at").all()
  ) as { scope: string; scope_id: string; level: string; message: string; cleared_at: number | null }[];
}

export function systemState(env: TestEnv, key: string): string | null {
  const row = env.ctx.db.prepare("SELECT value FROM system_state WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function emails(env: TestEnv, kind?: string): { to_email: string; subject: string; text_body: string; kind: string }[] {
  return (
    kind
      ? env.ctx.db.prepare("SELECT * FROM emails WHERE kind = ? ORDER BY created_at").all(kind)
      : env.ctx.db.prepare("SELECT * FROM emails ORDER BY created_at").all()
  ) as { to_email: string; subject: string; text_body: string; kind: string }[];
}

/** Moves the fake clock to `t` and lets the simulator apply anything due (receiver fail-back). */
export function advanceTo(env: TestEnv, t: number): void {
  if (t > env.clock.now()) env.clock.advance(t - env.clock.now());
  env.sim.tick();
}
