// Door links: per-event, revocable bearer links for the scanner page. Only a SHA-256 of the link
// secret is stored, so the full URL is shown once, when the host creates it. A door link can scan
// tickets and look guests up by name for its own event; it can never read guest emails.
import { z } from "zod";
import type { DoorLinkDto } from "@/lib/shared/api";
import { audit } from "../audit";
import type { Ctx } from "../context";
import { randomId, sha256Hex } from "../crypto";
import type { EventRow, HostRow } from "../db/rows";
import { HttpError } from "../http";
import { publicBase } from "../services/mail";

interface DoorTokenRow {
  id: string;
  event_id: string;
  token_hash: string;
  label: string;
  revoked_at: number | null;
  created_at: number;
}

export const createDoorLinkSchema = z.object({ label: z.string().trim().min(1).max(40).optional() });

function toDto(row: DoorTokenRow, url: string): DoorLinkDto {
  return { id: row.id, label: row.label, url, createdAt: row.created_at, revokedAt: row.revoked_at };
}

/** Creates a door link. The returned url carries the secret and is not retrievable later. */
export function createDoorLink(ctx: Pick<Ctx, "db" | "clock" | "config">, host: HostRow, event: EventRow, label?: string): DoorLinkDto {
  const count = (ctx.db.prepare("SELECT COUNT(*) AS n FROM door_tokens WHERE event_id = ?").get(event.id) as { n: number }).n;
  if (count >= 50) throw new HttpError(409, "too_many_door_links", "This event already has 50 door links. Revoke some before adding more.");
  const token = randomId(24);
  const row: DoorTokenRow = {
    id: randomId(),
    event_id: event.id,
    token_hash: sha256Hex(token),
    label: label ?? `Door ${count + 1}`,
    revoked_at: null,
    created_at: ctx.clock.now(),
  };
  ctx.db
    .prepare("INSERT INTO door_tokens (id, event_id, token_hash, label, revoked_at, created_at) VALUES (@id, @event_id, @token_hash, @label, @revoked_at, @created_at)")
    .run(row);
  audit(ctx, `host:${host.id}`, "door_token", row.id, "created", { event_id: event.id });
  return toDto(row, doorUrl(ctx.config, token));
}

export function doorUrl(config: Ctx["config"], token: string): string {
  return `${publicBase(config)}/door/${token}`;
}

/** Lists an event's door links. `url` is empty: only a hash of each link is stored. */
export function listDoorLinks(ctx: Pick<Ctx, "db">, event: EventRow): DoorLinkDto[] {
  const rows = ctx.db.prepare("SELECT * FROM door_tokens WHERE event_id = ? ORDER BY created_at").all(event.id) as DoorTokenRow[];
  return rows.map((r) => toDto(r, ""));
}

export function revokeDoorLink(ctx: Pick<Ctx, "db" | "clock">, host: HostRow, event: EventRow, linkId: string): DoorLinkDto {
  const row = ctx.db.prepare("SELECT * FROM door_tokens WHERE id = ? AND event_id = ?").get(linkId, event.id) as DoorTokenRow | undefined;
  if (!row) throw new HttpError(404, "not_found", "Door link not found");
  if (row.revoked_at === null) {
    ctx.db.prepare("UPDATE door_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(ctx.clock.now(), row.id);
    audit(ctx, `host:${host.id}`, "door_token", row.id, "revoked", { event_id: event.id });
  }
  return toDto(ctx.db.prepare("SELECT * FROM door_tokens WHERE id = ?").get(row.id) as DoorTokenRow, "");
}

export interface DoorAuth {
  doorTokenId: string;
  label: string;
  event: EventRow;
}

/** Authenticates a door link secret from the URL path. */
export function requireDoor(ctx: Pick<Ctx, "db">, token: string): DoorAuth {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) throw new HttpError(404, "door_not_found", "This door link is not valid.");
  const row = ctx.db.prepare("SELECT * FROM door_tokens WHERE token_hash = ?").get(sha256Hex(token)) as DoorTokenRow | undefined;
  if (!row) throw new HttpError(404, "door_not_found", "This door link is not valid.");
  if (row.revoked_at !== null) throw new HttpError(403, "door_revoked", "This door link was turned off by the host. Ask them for a new one.");
  const event = ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(row.event_id) as EventRow | undefined;
  if (!event) throw new HttpError(404, "door_not_found", "This door link is not valid.");
  return { doorTokenId: row.id, label: row.label, event };
}

export function doorLabel(ctx: Pick<Ctx, "db">, doorTokenId: string | null): string | null {
  if (!doorTokenId) return null;
  const row = ctx.db.prepare("SELECT label FROM door_tokens WHERE id = ?").get(doorTokenId) as { label: string } | undefined;
  return row?.label ?? null;
}
