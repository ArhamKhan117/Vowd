// Node health. Reads node_info on the hub and on every host node in use, watches the hub's
// channels (a channel leaving ChannelReady means holds will resolve on chain), counts pending
// TLCs on each hub-to-host channel against fnn's 125-per-direction cap, and pauses new locks
// while the hub is unreachable. When the hub answers again after any outage (a blip may have been
// a restart, and fnn's hold crash recovery is not hardened), holds are reconciled from node state
// before payments resume.
import { channelStateName, type Channel } from "../fiber/types";
import { audit, clearAlarm, raiseAlarm } from "../audit";
import type { Ctx } from "../context";
import type { HostRow } from "../db/rows";
import { LIVE_HOLD_STATES } from "../services/holds";
import { runReconcile, type ReconcileReport } from "./reconcile";
import { alarmOpen, errMsg, getSystemState, newReport, setSystemState, type JobReport } from "./util";

export const HEALTH_INTERVAL_MS = 15_000;
/** New locks pause once the hub has been unreachable this long. */
export const HUB_PAUSE_AFTER_MS = 60_000;
/** fnn caps pending TLCs per channel direction at 125; warn with margin. */
export const TLC_CAP = 125;
export const TLC_WARN_ABOVE = 100;

export const HUB_DOWN_ALARM = "Hub node is unreachable; new locks are paused";
export const HOST_DOWN_ALARM = "Host node is unreachable";
export const HOST_NETWORK_ALARM = "Host node is on a different network from the hub";
export const HOST_CHANNEL_ALARM = "Hub-to-host channel is not ready";
export const TLC_ALARM = "Hub-to-host channel is near its pending TLC cap";
export const CHANNEL_ALARM = "Channel left ChannelReady";

interface ChannelSeen {
  state: string;
  peer: string;
}

export interface HealthState {
  hubDownSince: number | null;
  channels: Map<string, ChannelSeen>;
}

const states = new WeakMap<Ctx, HealthState>();

export function healthState(ctx: Ctx): HealthState {
  let s = states.get(ctx);
  if (!s) {
    s = { hubDownSince: null, channels: new Map() };
    states.set(ctx, s);
  }
  return s;
}

export function writeHeartbeat(ctx: Pick<Ctx, "db" | "clock">): void {
  setSystemState(ctx, "worker_heartbeat", String(ctx.clock.now()));
}

export interface HealthOptions {
  state?: HealthState;
  reconcile?: (ctx: Ctx) => Promise<ReconcileReport>;
}

interface NodeHealth {
  ok: boolean;
  version?: string;
  error?: string;
  pendingTlcs?: number;
  channelReady?: boolean;
}

export async function runHealth(ctx: Ctx, opts: HealthOptions = {}): Promise<JobReport> {
  const report = newReport("health");
  const state = opts.state ?? healthState(ctx);
  writeHeartbeat(ctx);

  const hub: NodeHealth = { ok: false };
  let hubChain: string | null = null;
  report.examined++;
  try {
    const info = await ctx.fiber.hub.nodeInfo();
    hub.ok = true;
    hub.version = info.version;
    hubChain = info.chain_hash;
  } catch (err) {
    hub.error = errMsg(err);
  }

  if (hub.ok) {
    setSystemState(ctx, "hub_ok", "1");
    if (state.hubDownSince !== null || getSystemState(ctx, "payments_paused") === "1") {
      const rec = await (opts.reconcile ?? runReconcile)(ctx);
      if (rec.hubReachable) {
        const downFor = state.hubDownSince === null ? null : ctx.clock.now() - state.hubDownSince;
        state.hubDownSince = null;
        setSystemState(ctx, "hub_down_since", "");
        clearAlarm(ctx, "node", "hub", HUB_DOWN_ALARM);
        audit(ctx, "worker", "node", "hub", "hub_back", { down_ms: downFor, reconciliation: rec.summary?.message ?? null });
        report.changed++;
        report.notes.push(`hub back; ${rec.summary?.message ?? "reconciled"}`);
      } else {
        report.errors++;
      }
    }
  } else {
    report.errors++;
    setSystemState(ctx, "hub_ok", "0");
    const now = ctx.clock.now();
    if (state.hubDownSince === null) {
      state.hubDownSince = now;
      setSystemState(ctx, "hub_down_since", String(now));
      audit(ctx, "worker", "node", "hub", "hub_unreachable", { error: hub.error ?? null });
    }
    if (now - state.hubDownSince > HUB_PAUSE_AFTER_MS && getSystemState(ctx, "payments_paused") !== "1") {
      setSystemState(ctx, "payments_paused", "1");
      raiseAlarm(ctx, "node", "hub", "critical", HUB_DOWN_ALARM);
      audit(ctx, "worker", "system", "payments", "paused", { reason: "hub_unreachable", since: state.hubDownSince });
      report.changed++;
      report.notes.push("hub unreachable for over a minute: payments paused");
    }
  }

  const hosts = hostsInUse(ctx);
  const hostHealth: Record<string, NodeHealth> = {};
  for (const host of hosts) {
    report.examined++;
    const h: NodeHealth = { ok: false };
    hostHealth[host.id] = h;
    try {
      const info = await ctx.fiber.receiverFor(host, "host").nodeInfo();
      h.ok = true;
      h.version = info.version;
      clearAlarm(ctx, "node", host.id, HOST_DOWN_ALARM);
      if (hubChain !== null && info.chain_hash !== hubChain) {
        if (!alarmOpen(ctx, "node", host.id, HOST_NETWORK_ALARM)) raiseAlarm(ctx, "node", host.id, "critical", HOST_NETWORK_ALARM);
      } else if (hubChain !== null) {
        clearAlarm(ctx, "node", host.id, HOST_NETWORK_ALARM);
      }
    } catch (err) {
      report.errors++;
      h.error = errMsg(err);
      if (!alarmOpen(ctx, "node", host.id, HOST_DOWN_ALARM)) raiseAlarm(ctx, "node", host.id, "warn", HOST_DOWN_ALARM);
    }
  }

  if (hub.ok) {
    try {
      const channels = await ctx.fiber.hub.listChannels();
      checkHostChannels(ctx, hosts, channels, hostHealth, report);
      trackChannelStates(ctx, state, channels, new Set(hosts.map((h) => h.node_pubkey).filter((p): p is string => !!p)), report);
    } catch (err) {
      report.errors++;
      report.notes.push(`list_channels failed: ${errMsg(err)}`);
    }
  }

  setSystemState(ctx, "node_health", JSON.stringify({ at: ctx.clock.now(), hub, hosts: hostHealth }));
  return report;
}

/** Host nodes that matter right now: they receive holds for a published event or hold live ones. */
function hostsInUse(ctx: Ctx): HostRow[] {
  return ctx.db
    .prepare(
      `SELECT * FROM hosts ho WHERE ho.mode = 'host_node' AND ho.node_rpc_url IS NOT NULL AND (
         EXISTS (SELECT 1 FROM events e WHERE e.host_id = ho.id AND e.status = 'published' AND e.receiver = 'host')
         OR EXISTS (SELECT 1 FROM holds h JOIN rsvps r ON r.id = h.rsvp_id JOIN events e ON e.id = r.event_id
                    WHERE e.host_id = ho.id AND h.receiver = 'host' AND h.state IN (${LIVE_HOLD_STATES.map(() => "?").join(",")})))`,
    )
    .all(...LIVE_HOLD_STATES) as HostRow[];
}

function checkHostChannels(
  ctx: Ctx,
  hosts: HostRow[],
  channels: Channel[],
  hostHealth: Record<string, NodeHealth>,
  report: JobReport,
): void {
  const counts: Record<string, number> = {};
  for (const host of hosts) {
    if (!host.node_pubkey) continue;
    const toHost = channels.filter((c) => c.pubkey === host.node_pubkey);
    // Prefer the channel recorded at onboarding; fall back to any channel with the host.
    const recorded = toHost.filter((c) => host.hub_channel_id && c.channel_id.toLowerCase() === host.hub_channel_id.toLowerCase());
    const relevant = recorded.length > 0 ? recorded : toHost;
    const pending = relevant.reduce((n, c) => n + (c.pending_tlcs?.length ?? 0), 0);
    const ready = relevant.some((c) => channelStateName(c.state) === "ChannelReady");
    counts[host.id] = pending;
    const h = hostHealth[host.id];
    if (h) {
      h.pendingTlcs = pending;
      h.channelReady = ready;
    }
    if (pending > TLC_WARN_ABOVE) {
      if (!alarmOpen(ctx, "node", host.id, TLC_ALARM)) {
        raiseAlarm(ctx, "node", host.id, "warn", TLC_ALARM);
        report.notes.push(`host ${host.id}: ${pending} of ${TLC_CAP} pending TLCs`);
      }
    } else {
      clearAlarm(ctx, "node", host.id, TLC_ALARM);
    }
    if (!ready) {
      if (!alarmOpen(ctx, "node", host.id, HOST_CHANNEL_ALARM)) {
        raiseAlarm(ctx, "node", host.id, "critical", HOST_CHANNEL_ALARM);
        report.notes.push(`host ${host.id}: hub-to-host channel not ready`);
      }
    } else {
      clearAlarm(ctx, "node", host.id, HOST_CHANNEL_ALARM);
    }
  }
  setSystemState(ctx, "hub_pending_tlcs", JSON.stringify(counts));
}

/** Alarms on any hub channel that was ChannelReady and no longer is (or is gone: closed). */
function trackChannelStates(ctx: Ctx, state: HealthState, channels: Channel[], hostPubkeys: Set<string>, report: JobReport): void {
  const seen = new Set<string>();
  let ready = 0;
  for (const c of channels) {
    const name = channelStateName(c.state);
    seen.add(c.channel_id);
    if (name === "ChannelReady") ready++;
    const prev = state.channels.get(c.channel_id);
    if (prev?.state === "ChannelReady" && name !== "ChannelReady") {
      channelLeftReady(ctx, c.channel_id, c.pubkey, name, hostPubkeys, report);
    } else if (name === "ChannelReady" && prev && prev.state !== "ChannelReady") {
      clearAlarm(ctx, "node", c.channel_id, CHANNEL_ALARM);
    }
    state.channels.set(c.channel_id, { state: name, peer: c.pubkey });
  }
  for (const [id, prev] of state.channels) {
    if (seen.has(id)) continue;
    if (prev.state === "ChannelReady") channelLeftReady(ctx, id, prev.peer, "Closed", hostPubkeys, report);
    state.channels.delete(id);
  }
  setSystemState(ctx, "hub_channels", JSON.stringify({ total: channels.length, ready }));
}

function channelLeftReady(ctx: Ctx, channelId: string, peer: string, now: string, hostPubkeys: Set<string>, report: JobReport): void {
  // A hub-to-host channel carries every hold for that host; a guest channel only its own.
  const level = hostPubkeys.has(peer) ? "critical" : "warn";
  raiseAlarm(ctx, "node", channelId, level, CHANNEL_ALARM);
  audit(ctx, "worker", "channel", channelId, "left_channel_ready", { peer, state: now });
  report.changed++;
  report.notes.push(`channel ${channelId.slice(0, 12)} left ChannelReady (${now})`);
}
