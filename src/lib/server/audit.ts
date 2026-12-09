// Append-only audit trail of every state change, actor and RPC result. Callers must never pass
// preimages, tokens or keys in `detail`.
import type { Ctx } from "./context";

export type Actor = `guest:${string}` | `host:${string}` | `door:${string}` | "worker" | "system" | "admin";

export function audit(
  ctx: Pick<Ctx, "db" | "clock">,
  actor: Actor,
  entity: string,
  entityId: string,
  action: string,
  detail: Record<string, unknown> = {},
): void {
  ctx.db
    .prepare("INSERT INTO audit_log (at, actor, entity, entity_id, action, detail) VALUES (?, ?, ?, ?, ?, ?)")
    .run(ctx.clock.now(), actor, entity, entityId, action, JSON.stringify(detail));
}

export function raiseAlarm(
  ctx: Pick<Ctx, "db" | "clock">,
  scope: "hold" | "event" | "node" | "treasury" | "system",
  scopeId: string | null,
  level: "info" | "warn" | "critical",
  message: string,
): void {
  ctx.db
    .prepare(
      `INSERT INTO alarms (id, scope, scope_id, level, message, raised_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope, scope_id, message) DO UPDATE SET cleared_at = NULL, level = excluded.level`,
    )
    .run(`${scope}:${scopeId ?? "-"}:${Buffer.from(message).toString("base64url").slice(0, 24)}:${ctx.clock.now()}`, scope, scopeId ?? "", level, message, ctx.clock.now());
}

export function clearAlarm(ctx: Pick<Ctx, "db" | "clock">, scope: string, scopeId: string | null, message: string): void {
  ctx.db
    .prepare("UPDATE alarms SET cleared_at = ? WHERE scope = ? AND scope_id = ? AND message = ? AND cleared_at IS NULL")
    .run(ctx.clock.now(), scope, scopeId ?? "", message);
}
