// The standing judge event: always "happening now", so a judge can reserve, lock a real hold,
// check themselves in with the venue code and watch the release, at any time. Its holds are
// returned automatically 2 hours after the lock and are never kept (hold profile judge_sandbox).
import type { Ctx } from "../context";
import { randomId } from "../crypto";
import { tx } from "../db";
import type { EventRow, HostRow } from "../db/rows";
import { channelAsset, outpointString } from "../fiber/node";
import { liveHostNodeHolds } from "./host-nodes";
import { channelStateName } from "../fiber/types";
import { audit } from "../audit";

export const JUDGE_SLUG = "judge-demo";
export const DEMO_HOST_EMAIL = "demo-host@vowd.local";
/** The judge event has no real venue: judges check themselves in with the venue code. */
export const JUDGE_PLACE = "Anywhere: self-serve demo (check yourself in with the venue code)";
const HOUR = 3_600_000;

/** Creates or refreshes Vowd's labelled demo host, whose node runs on Vowd's own server. */
export async function ensureDemoHost(ctx: Ctx): Promise<HostRow> {
  const sim = ctx.config.FIBER_MODE === "sim";
  const rpcUrl = sim ? `${ctx.config.SIM_FIBER_URL}/host` : ctx.config.HOST_NODE_RPC_URL;
  const token = sim ? undefined : ctx.config.HOST_NODE_TOKEN;
  let host = ctx.db.prepare("SELECT * FROM hosts WHERE email = ?").get(DEMO_HOST_EMAIL) as HostRow | undefined;
  if (!host) {
    const id = randomId();
    ctx.db
      .prepare("INSERT INTO hosts (id, email, name, mode, is_demo_node, created_at) VALUES (?, ?, ?, 'host_node', 1, ?)")
      .run(id, DEMO_HOST_EMAIL, "Vowd demo host", ctx.clock.now());
    host = ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(id) as HostRow;
  }
  // Each hold records the node it was created on, but the demo host still only moves to a newly
  // configured node once no hold is live on the old one; until then it keeps the old node and token.
  // The target node is read first and URL, token and pubkey change in one statement, so a lock
  // never sees the new address with the old node's identity.
  const moving = host.node_rpc_url !== null && host.node_rpc_url !== rpcUrl;
  const sealed = token ? ctx.box.seal(token, `host-token:${host.id}`) : null;
  const target: HostRow = { ...host, mode: "host_node", node_rpc_url: rpcUrl, node_token_enc: sealed };
  const tryTarget = !moving || liveHostNodeHolds(ctx, host.id) === 0;
  const node = ctx.fiber.receiverFor(tryTarget ? target : host, "host");
  const info = await node.nodeInfo();
  const channels = await ctx.fiber.hub.listChannels(info.pubkey);
  // Several channels may lead to the demo node; remember the one with the most free hub balance.
  const free = (c: (typeof channels)[number]) => BigInt(c.local_balance) - BigInt(c.offered_tlc_balance);
  const ready = channels
    .filter((c) => channelStateName(c.state) === "ChannelReady" && channelAsset(c) === "ckb")
    .sort((a, b) => (free(b) > free(a) ? 1 : free(b) < free(a) ? -1 : 0))[0];
  const channelId = ready?.channel_id ?? null;
  const outpoint = outpointString(ready?.channel_outpoint) ?? null;
  const id = host.id;
  tx(ctx.db, () => {
    const cur = ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(id) as HostRow;
    const switching = cur.node_rpc_url !== rpcUrl || cur.node_pubkey !== info.pubkey;
    if (tryTarget && (!switching || liveHostNodeHolds(ctx, id) === 0)) {
      ctx.db
        .prepare(
          `UPDATE hosts SET mode = 'host_node', is_demo_node = 1, node_rpc_url = ?, node_token_enc = ?, node_pubkey = ?,
             hub_channel_id = ?, hub_channel_outpoint = ? WHERE id = ?`,
        )
        .run(rpcUrl, sealed, info.pubkey, channelId, outpoint, id);
    } else if (!tryTarget && cur.node_rpc_url === host.node_rpc_url && cur.node_pubkey === info.pubkey) {
      // Staying on the old node: only its route channel is refreshed.
      ctx.db.prepare("UPDATE hosts SET hub_channel_id = ?, hub_channel_outpoint = ? WHERE id = ?").run(channelId, outpoint, id);
    }
  });
  return ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(id) as HostRow;
}

/**
 * Keeps the judge event inside a rolling 24-hour window that has already started, so the lock
 * window is open, self check-in works now and the release cutoff is still ahead.
 */
export function ensureJudgeEvent(ctx: Ctx, host: HostRow): EventRow {
  const now = ctx.clock.now();
  const startsAt = Math.floor(now / HOUR) * HOUR - HOUR; // started up to two hours ago
  const endsAt = startsAt + 23 * HOUR;
  return tx(ctx.db, () => {
    const existing = ctx.db.prepare("SELECT * FROM events WHERE slug = ?").get(JUDGE_SLUG) as EventRow | undefined;
    if (!existing) {
      const id = randomId();
      ctx.db
        .prepare(
          `INSERT INTO events (id, host_id, slug, title, description, starts_at, ends_at, timezone, kind, place, call_link,
             capacity, bond_shannons, usd_label, cost_basis, release_cutoff_at, grace_minutes, hold_profile, receiver,
             status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'UTC', 'in_person', ?, '', 50, ?, '', ?, ?, 60, 'judge_sandbox', 'host', 'published', ?, ?)`,
        )
        .run(
          id,
          host.id,
          JUDGE_SLUG,
          "Vowd judge session (always open)",
          "A standing session for trying Vowd end to end. Reserve a seat with a real refundable hold on Fiber testnet, then check yourself in with the venue code from the self check-in page (or have someone scan your ticket with a door link) and watch the hold release. Holds here are returned automatically 2 hours after you lock them and are never kept.",
          startsAt,
          endsAt,
          JUDGE_PLACE,
          String(100n * 100_000_000n),
          "Labelled demo: the bond is test CKB from Vowd's treasury",
          endsAt - 2 * HOUR,
          now,
          now,
        );
      audit(ctx, "system", "event", id, "judge_event_created", {});
      return ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(id) as EventRow;
    }
    if (existing.ends_at - now < 6 * HOUR || existing.status !== "published" || existing.host_id !== host.id || existing.kind !== "in_person") {
      ctx.db
        .prepare(
          `UPDATE events SET starts_at = ?, ends_at = ?, release_cutoff_at = ?, status = 'published', host_id = ?, settled_at = NULL,
             no_checkin_alerted_at = NULL, kind = 'in_person', place = ?, call_link = '', version = version + 1, updated_at = ? WHERE id = ?`,
        )
        .run(startsAt, endsAt, endsAt - 2 * HOUR, host.id, JUDGE_PLACE, now, existing.id);
      audit(ctx, "system", "event", existing.id, "judge_event_rolled", { startsAt, endsAt });
    }
    return ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(existing.id) as EventRow;
  });
}

/**
 * Standing showcase events on testnet, next to the judge event, so the site always lists a few
 * open events a visitor can try end to end. They work like the judge event (venue code self
 * check-in, holds returned 2 hours after the lock, never kept) and stay one to three days ahead:
 * once one is less than ROLL_LEAD_MS from its start it moves forward by ROLL_STEP_MS.
 */
export const SHOWCASE_EVENTS = [
  {
    slug: "demo-builders-meetup",
    title: "Demo: Fiber builders meetup",
    description:
      "A sample meetup to see how Vowd works before an event starts. Reserve a seat with a real refundable hold on Fiber testnet, then check yourself in with the venue code from the self check-in page and watch the hold release. Holds here are returned automatically 2 hours after you lock them and are never kept.",
    offsetMs: 30 * HOUR,
    durationMs: 2 * HOUR,
    capacity: 40,
    bondCkb: 50n,
  },
  {
    slug: "demo-payments-workshop",
    title: "Demo: Fiber payments workshop",
    description:
      "A sample workshop listing a few days ahead. Reserve, hold a refundable bond in your own Fiber channel, and check yourself in with the venue code from the self check-in page. Holds here are returned automatically 2 hours after you lock them and are never kept.",
    offsetMs: 54 * HOUR,
    durationMs: 3 * HOUR,
    capacity: 25,
    bondCkb: 80n,
  },
] as const;

const ROLL_LEAD_MS = 6 * HOUR;
const ROLL_STEP_MS = 24 * HOUR;
export const SHOWCASE_PLACE = "Self-serve demo: check yourself in with the venue code";

/** Creates or rolls forward the showcase events; returns how many changed. */
export function ensureShowcaseEvents(ctx: Ctx, host: HostRow): number {
  const now = ctx.clock.now();
  let changed = 0;
  for (const spec of SHOWCASE_EVENTS) {
    tx(ctx.db, () => {
      const existing = ctx.db.prepare("SELECT * FROM events WHERE slug = ?").get(spec.slug) as EventRow | undefined;
      if (!existing) {
        const startsAt = Math.floor((now + spec.offsetMs) / HOUR) * HOUR;
        const endsAt = startsAt + spec.durationMs;
        const id = randomId();
        ctx.db
          .prepare(
            `INSERT INTO events (id, host_id, slug, title, description, starts_at, ends_at, timezone, kind, place, call_link,
               capacity, bond_shannons, usd_label, cost_basis, release_cutoff_at, grace_minutes, hold_profile, receiver,
               status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'UTC', 'in_person', ?, '', ?, ?, '', ?, ?, 60, 'judge_sandbox', 'host', 'published', ?, ?)`,
          )
          .run(
            id,
            host.id,
            spec.slug,
            spec.title,
            spec.description,
            startsAt,
            endsAt,
            SHOWCASE_PLACE,
            spec.capacity,
            String(spec.bondCkb * 100_000_000n),
            "Labelled demo: the bond is test CKB from Vowd's treasury",
            startsAt - 2 * HOUR,
            now,
            now,
          );
        audit(ctx, "system", "event", id, "showcase_event_created", { slug: spec.slug });
        changed++;
        return;
      }
      if (existing.starts_at - now >= ROLL_LEAD_MS && existing.status === "published" && existing.host_id === host.id) return;
      let startsAt = existing.starts_at;
      while (startsAt - now < ROLL_LEAD_MS) startsAt += ROLL_STEP_MS;
      const endsAt = startsAt + spec.durationMs;
      ctx.db
        .prepare(
          `UPDATE events SET starts_at = ?, ends_at = ?, release_cutoff_at = ?, status = 'published', host_id = ?, settled_at = NULL,
             no_checkin_alerted_at = NULL, version = version + 1, updated_at = ? WHERE id = ?`,
        )
        .run(startsAt, endsAt, startsAt - 2 * HOUR, host.id, now, existing.id);
      audit(ctx, "system", "event", existing.id, "showcase_event_rolled", { startsAt, endsAt });
      changed++;
    });
  }
  return changed;
}
