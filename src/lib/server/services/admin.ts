// Operator overview: hub and demo host node health and channels, treasury, alarms, the last
// startup reconciliation, holds by state and recent audit entries (without their detail field).
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { AdminOverviewDto } from "@/lib/shared/api";
import { ckbToShannons, fromHex } from "@/lib/shared/units";
import type { Ctx, HostNodeRef } from "../context";
import type { FiberNode } from "../fiber/node";
import { channelStateName, type Channel } from "../fiber/types";
import { lastReconciliation, systemState } from "./dashboard";
import { demoNodeRpcUrl } from "./host-nodes";
import { channelAsset } from "../fiber/node";

type NodeEntry = AdminOverviewDto["nodes"][number];
type ChannelEntry = NodeEntry["channels"][number];

function dec(hex: string | undefined | null): string {
  try {
    return fromHex(hex ?? "0x0").toString();
  } catch {
    return "0";
  }
}

function channelEntry(c: Channel, perspective: "local" | "remote", peer: string): ChannelEntry {
  const local = dec(c.local_balance);
  const remote = dec(c.remote_balance);
  return {
    peer,
    state: channelStateName(c.state),
    localBalance: perspective === "local" ? local : remote,
    remoteBalance: perspective === "local" ? remote : local,
    pendingTlcs: c.pending_tlcs?.length ?? 0,
    // A stablecoin channel's balances are in its token's units.
    ...(channelAsset(c) !== "ckb" ? { asset: channelAsset(c) ?? undefined } : {}),
  };
}

function rpcError(err: unknown): string {
  return err instanceof Error ? err.message.slice(0, 200) : "unreachable";
}

// The demo node is reached through the same gateway path real holds use. The sealed token is made
// once per gateway so the gateway's node cache keeps a single entry for it.
const demoRefs = new WeakMap<Ctx["fiber"], HostNodeRef>();
function demoNode(ctx: Ctx): FiberNode {
  let ref = demoRefs.get(ctx.fiber);
  if (!ref) {
    const token = ctx.config.HOST_NODE_TOKEN;
    ref = {
      id: "vowd-demo-node",
      mode: "host_node",
      node_rpc_url: demoNodeRpcUrl(ctx.config),
      node_token_enc: token ? ctx.box.seal(token, "host-token:vowd-demo-node") : null,
    };
    demoRefs.set(ctx.fiber, ref);
  }
  return ctx.fiber.receiverFor(ref, "host");
}

async function hubEntry(ctx: Ctx): Promise<{ entry: NodeEntry; pubkey: string | null; channels: Channel[] }> {
  try {
    const [info, channels] = await Promise.all([ctx.fiber.hub.nodeInfo(), ctx.fiber.hub.listChannels()]);
    return {
      entry: { name: "Vowd hub", ok: true, pubkey: info.pubkey, version: info.version, channels: channels.map((c) => channelEntry(c, "local", c.pubkey)) },
      pubkey: info.pubkey,
      channels,
    };
  } catch (err) {
    return { entry: { name: "Vowd hub", ok: false, pubkey: null, version: null, channels: [], error: rpcError(err) }, pubkey: null, channels: [] };
  }
}

async function demoHostEntry(ctx: Ctx, hubPubkey: string | null, hubChannels: Channel[]): Promise<NodeEntry> {
  const name = "Demo host node (runs on Vowd's server)";
  try {
    const info = await demoNode(ctx).nodeInfo();
    // The host node's access token cannot list channels, so show the hub's channels to it, seen
    // from the host node's side.
    const channels = hubChannels.filter((c) => c.pubkey === info.pubkey).map((c) => channelEntry(c, "remote", hubPubkey ?? "hub"));
    return { name, ok: true, pubkey: info.pubkey, version: info.version, channels };
  } catch (err) {
    return { name, ok: false, pubkey: null, version: null, channels: [], error: rpcError(err) };
  }
}

function treasuryAddress(ctx: Ctx): string | null {
  const file = path.join(path.dirname(path.resolve(ctx.config.TREASURY_KEY_FILE)), "treasury.address");
  try {
    if (!existsSync(file)) return null;
    const addr = readFileSync(file, "utf8").trim().split(/\s+/)[0] ?? "";
    return /^ck[bt]1[0-9a-z]{20,}$/.test(addr) ? addr : null;
  } catch {
    return null;
  }
}

function treasuryBalance(ctx: Ctx): string | null {
  const s = systemState(ctx, "treasury_balance");
  if (!s) return null;
  const raw = s.value.trim();
  if (/^\d+$/.test(raw)) return raw;
  try {
    const o = JSON.parse(raw) as { shannons?: unknown; balanceShannons?: unknown; balance?: unknown };
    const v = o.shannons ?? o.balanceShannons ?? o.balance;
    if (typeof v === "string" && /^\d+$/.test(v)) return v;
    if (typeof v === "number" && Number.isSafeInteger(v)) return String(v);
  } catch {
    // not JSON
  }
  return null;
}

export async function adminOverview(ctx: Ctx): Promise<AdminOverviewDto> {
  const hub = await hubEntry(ctx);
  const demo = await demoHostEntry(ctx, hub.pubkey, hub.channels);
  const alarms = ctx.db
    .prepare("SELECT id, scope, level, message, raised_at, cleared_at FROM alarms ORDER BY (cleared_at IS NULL) DESC, raised_at DESC LIMIT 100")
    .all() as { id: string; scope: string; level: string; message: string; raised_at: number; cleared_at: number | null }[];
  const byState = ctx.db.prepare("SELECT state, COUNT(*) AS n FROM holds GROUP BY state").all() as { state: string; n: number }[];
  const audit = ctx.db
    .prepare("SELECT at, actor, entity, entity_id, action FROM audit_log ORDER BY id DESC LIMIT 50")
    .all() as { at: number; actor: string; entity: string; entity_id: string; action: string }[];
  return {
    nodes: [hub.entry, demo],
    treasury: {
      address: treasuryAddress(ctx),
      balanceShannons: treasuryBalance(ctx),
      floorShannons: ckbToShannons(String(ctx.config.TREASURY_FLOOR_CKB)).toString(),
    },
    alarms: alarms.map((a) => ({ id: a.id, scope: a.scope, level: a.level, message: a.message, raisedAt: a.raised_at, clearedAt: a.cleared_at })),
    reconciliation: lastReconciliation(ctx),
    holdsByState: Object.fromEntries(byState.map((r) => [r.state, r.n])),
    recentAudit: audit.map((a) => ({ at: a.at, actor: a.actor, entity: a.entity, entityId: a.entity_id, action: a.action })),
  };
}
