// Connecting a host's own Fiber node (custody-free receiving), Vowd's demo host node, or the
// labelled fallback mode where Vowd's hub receives (custodial for forfeits).
//
// The connection test only uses what the host's invoice-only access token allows: node_info, then
// a probe hold invoice (1 CKB, 60 s, random hash) that is cancelled at once and read back as
// Cancelled. Untrusted node addresses go through the egress guard (public https only, checked
// again at connect time, no redirects).
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { NodeTestResult } from "@/lib/shared/api";
import { isInvoiceOn, networkInfo } from "@/lib/shared/network";
import { audit } from "../audit";
import { EgressError, assertPublicUrl, guardedFetch } from "../auth/ssrf";
import type { Ctx } from "../context";
import { tx } from "../db";
import type { HostRow } from "../db/rows";
import { FiberNode, channelAsset, outpointString } from "../fiber/node";
import { FiberRpcError, HttpFiberTransport, type FiberTransport } from "../fiber/rpc";
import { channelStateName, type Channel } from "../fiber/types";
import { HttpError, rateLimit } from "../http";

export const connectNodeSchema = z.object({
  rpcUrl: z.string().trim().min(1).max(500),
  token: z.string().trim().min(1).max(8192),
});
export type ConnectNodeInput = z.infer<typeof connectNodeSchema>;

const PROBE_AMOUNT = 100_000_000n; // 1 CKB
const PROBE_EXPIRY_S = 60;
const PROBE_FINAL_DELTA_MS = 160 * 60_000; // the minimum fnn accepts

export { demoNodeRpcUrl, trustedNodeUrls } from "../fiber/trusted-nodes";
import { demoNodeRpcUrl, trustedNodeUrls } from "../fiber/trusted-nodes";

export interface ProbeOptions {
  /** Replaces the HTTP transport (tests drive the Fiber simulator through this). */
  transport?: FiberTransport;
}

export interface NodeTestOutcome {
  result: NodeTestResult;
  pubkey: string | null;
}

/** Runs the connection test without saving anything. */
export async function testNodeConnection(ctx: Ctx, host: HostRow, input: ConnectNodeInput, opts: ProbeOptions = {}): Promise<NodeTestOutcome> {
  let trusted: boolean;
  try {
    trusted = (await assertPublicUrl(input.rpcUrl, { trustedUrls: trustedNodeUrls(ctx.config) })).trusted;
  } catch (err) {
    if (err instanceof EgressError) throw new HttpError(400, "bad_node_url", err.message);
    throw err;
  }
  const transport =
    opts.transport ??
    new HttpFiberTransport({
      name: `probe:${host.id}`,
      url: input.rpcUrl.trim(),
      token: input.token,
      timeoutMs: 10_000,
      maxRetries429: 1,
      maxConcurrent: 2,
      ...(trusted ? {} : { fetchImpl: guardedFetch({ maxBytes: 256 * 1024 }) }),
    });
  return probeNode(ctx, new FiberNode(transport));
}

async function probeNode(ctx: Ctx, node: FiberNode): Promise<NodeTestOutcome> {
  let info: Awaited<ReturnType<FiberNode["nodeInfo"]>>;
  try {
    info = await node.nodeInfo();
  } catch (err) {
    return fail(describeRpcError(err, "node_info"));
  }
  if (typeof info?.pubkey !== "string" || !/^0[23][0-9a-f]{64}$/i.test(info.pubkey)) {
    return fail("That address answered, but not like a Fiber node.");
  }
  const base = { pubkey: info.pubkey, version: String(info.version ?? "").slice(0, 40) };

  // A node on another chain cannot route our guests' payments.
  try {
    const hub = await ctx.fiber.hub.nodeInfo();
    if (hub.chain_hash && info.chain_hash && hub.chain_hash.toLowerCase() !== info.chain_hash.toLowerCase()) {
      return fail(`This node is on a different network from Vowd. This Vowd runs on the CKB ${networkInfo(ctx.config.FIBER_MODE).label.toLowerCase()}.`, base);
    }
  } catch {
    // Hub unreachable: the invoice prefix check below still catches the wrong network.
  }

  const paymentHash = `0x${randomBytes(32).toString("hex")}`;
  let invoiceAddress: string;
  try {
    ({ invoiceAddress } = await node.newHoldInvoice({
      amount: PROBE_AMOUNT,
      paymentHash,
      description: "vowd:connection-test",
      expirySeconds: PROBE_EXPIRY_S,
      finalExpiryDeltaMs: PROBE_FINAL_DELTA_MS,
      currency: networkInfo(ctx.config.FIBER_MODE).invoiceCurrency,
    }));
  } catch (err) {
    return fail(`Your node did not create a test invoice. ${describeRpcError(err, "new_invoice")}`, { ...base, probeInvoice: "failed" });
  }
  let cancelled = false;
  try {
    await node.cancelInvoice(paymentHash, "high");
    cancelled = (await node.getInvoiceStatus(paymentHash)) === "Cancelled";
  } catch {
    cancelled = false;
  }
  const here = networkInfo(ctx.config.FIBER_MODE);
  if (!isInvoiceOn(ctx.config.FIBER_MODE, invoiceAddress)) {
    return fail(`This node is not on ${here.label.toLowerCase()}. This Vowd runs on the CKB ${here.label.toLowerCase()} only.`, { ...base, network: networkOf(invoiceAddress), probeInvoice: "failed" });
  }
  if (!cancelled) {
    return fail("Your node created the test invoice but did not cancel it. Check that the access token can write invoices.", {
      ...base,
      network: here.network,
      probeInvoice: "failed",
    });
  }
  return { result: { ok: true, ...base, network: here.network, probeInvoice: "created_and_cancelled" }, pubkey: info.pubkey };
}

function fail(error: string, extra: Partial<NodeTestResult> = {}): NodeTestOutcome {
  return { result: { ok: false, ...extra, error }, pubkey: null };
}

function networkOf(invoice: string): string {
  if (invoice.startsWith("fibb")) return "mainnet";
  if (invoice.startsWith("fibt")) return "testnet";
  if (invoice.startsWith("fibd")) return "devnet";
  return "unknown";
}

function describeRpcError(err: unknown, method: string): string {
  if (err instanceof EgressError) return "That address is not allowed.";
  if (err instanceof FiberRpcError) {
    // A Biscuit refusal arrives as HTTP 401/403 or as a JSON-RPC error saying "Unauthorized".
    if (err.httpStatus === 401 || err.httpStatus === 403 || /unauthori[sz]ed/i.test(err.message)) {
      return "Your node refused the access token. It needs read and write on invoices and read on node info.";
    }
    if (err.unreachable) return "Could not reach your node at that address.";
    if (err.httpStatus !== undefined && err.code === undefined) return `Your node answered with HTTP ${err.httpStatus}.`;
    // The node's own message, trimmed; it never contains our secrets.
    const detail = err.message.replace(`${method}: `, "").replace(/[^\x20-\x7e]/g, "").slice(0, 160);
    return `Your node answered with an error: ${detail}`;
  }
  return "Could not reach your node at that address.";
}

// ---------- hub channel to the host node ----------

/** The hub's ready channel to a node, preferring the one with the most hub-side balance. */
export function pickReadyChannel(channels: Channel[]): Channel | null {
  // The stored channel is the CKB route; a stablecoin channel to the same node is chosen per hold.
  const ready = channels.filter((c) => channelStateName(c.state) === "ChannelReady" && c.channel_outpoint && channelAsset(c) === "ckb");
  ready.sort((a, b) => (BigInt(b.local_balance || "0x0") > BigInt(a.local_balance || "0x0") ? 1 : -1));
  return ready[0] ?? null;
}

const lastChannelCheck = new Map<string, number>();

/**
 * Looks for the hub's channel to the host's node and stores it once ready. Throttled per host so
 * pages that poll /me do not turn into a stream of hub RPCs.
 */
export async function refreshHubChannel(ctx: Ctx, host: HostRow, opts: { force?: boolean } = {}): Promise<HostRow> {
  if (host.mode !== "host_node" || !host.node_pubkey || host.hub_channel_outpoint) return host;
  const now = ctx.clock.now();
  if (!opts.force && now - (lastChannelCheck.get(host.id) ?? 0) < 5_000) return host;
  lastChannelCheck.set(host.id, now);
  let channel: Channel | null = null;
  try {
    channel = pickReadyChannel(await ctx.fiber.hub.listChannels(host.node_pubkey));
  } catch {
    return host;
  }
  if (!channel) return host;
  ctx.db
    .prepare("UPDATE hosts SET hub_channel_id = ?, hub_channel_outpoint = ? WHERE id = ? AND node_pubkey = ?")
    .run(channel.channel_id, outpointString(channel.channel_outpoint), host.id, host.node_pubkey);
  audit(ctx, "system", "host", host.id, "hub_channel_ready", { channel_id: channel.channel_id });
  return getHostRow(ctx, host.id);
}

// ---------- connect, demo node, fallback ----------

export function getHostRow(ctx: Pick<Ctx, "db">, id: string): HostRow {
  return ctx.db.prepare("SELECT * FROM hosts WHERE id = ?").get(id) as HostRow;
}

/** Holds still live on the host's own node (not on a destination); switching receivers now would orphan them. */
export function liveHostNodeHolds(ctx: Pick<Ctx, "db">, hostId: string): number {
  return (
    ctx.db
      .prepare(
        `SELECT COUNT(*) AS n FROM holds h JOIN rsvps r ON r.id = h.rsvp_id JOIN events e ON e.id = r.event_id
         WHERE e.host_id = ? AND h.receiver = 'host' AND h.destination_id IS NULL
           AND h.state IN ('invoice_pending','invoice_open','held','cancel_requested','settle_requested','unknown')`,
      )
      .get(hostId) as { n: number }
  ).n;
}

function assertCanSwitch(ctx: Ctx, host: HostRow, nextPubkey: string | null, nextUrl: string | null): void {
  if (host.mode !== "host_node") return;
  if (host.node_pubkey === nextPubkey && host.node_rpc_url === nextUrl) return;
  if (liveHostNodeHolds(ctx, host.id) > 0) {
    throw new HttpError(
      409,
      "live_holds",
      "Guests' holds are still live on your current node. You can switch once they are released or settled.",
    );
  }
}

export interface ConnectResult extends NodeTestResult {
  hubChannelReady?: boolean;
}

/** Tests the node and, if the test passes, saves it as the host's receiving node. */
export async function connectNode(
  ctx: Ctx,
  host: HostRow,
  input: ConnectNodeInput,
  opts: ProbeOptions & { demo?: boolean } = {},
): Promise<{ result: ConnectResult; host: HostRow }> {
  rateLimitNodeTests(ctx, host);
  const outcome = await testNodeConnection(ctx, host, input, opts);
  if (!outcome.result.ok || !outcome.pubkey) return { result: outcome.result, host };
  const url = input.rpcUrl.trim();
  const pubkey = outcome.pubkey;
  // The test above awaited the node: re-read the host and check for live holds in the same
  // transaction as the switch, so a hold created meanwhile is never left on a node the host left.
  tx(ctx.db, () => {
    const cur = getHostRow(ctx, host.id);
    assertCanSwitch(ctx, cur, pubkey, url);
    const changedNode = cur.node_pubkey !== pubkey;
    ctx.db
      .prepare(
        `UPDATE hosts SET mode = 'host_node', node_rpc_url = ?, node_pubkey = ?, node_token_enc = ?, is_demo_node = ?,
           hub_channel_id = CASE WHEN ? THEN NULL ELSE hub_channel_id END,
           hub_channel_outpoint = CASE WHEN ? THEN NULL ELSE hub_channel_outpoint END
         WHERE id = ?`,
      )
      .run(
        url,
        pubkey,
        // context.ts opens this with exactly this associated data.
        input.token ? ctx.box.seal(input.token, `host-token:${host.id}`) : null,
        opts.demo ? 1 : 0,
        changedNode ? 1 : 0,
        changedNode ? 1 : 0,
        host.id,
      );
    audit(ctx, `host:${host.id}`, "host", host.id, opts.demo ? "demo_node_connected" : "node_connected", {
      pubkey,
      demo: !!opts.demo,
    });
  });
  const saved = await refreshHubChannel(ctx, getHostRow(ctx, host.id), { force: true });
  return { result: { ...outcome.result, hubChannelReady: !!saved.hub_channel_outpoint }, host: saved };
}

/**
 * On mainnet every host receives on a node they connect: Vowd never holds real CKB for a host,
 * neither on its demo node nor through the hub (fallback). Vowd's own receiving node, for its own
 * events, is connected like any host's node.
 */
function refuseCustodyOnMainnet(ctx: Pick<Ctx, "config">, what: string): void {
  if (ctx.config.FIBER_MODE !== "mainnet") return;
  throw new HttpError(
    409,
    "connect_node_required",
    `${what} is not available on mainnet, where Vowd never holds a host's CKB. Connect your own receiving node instead.`,
  );
}

/** Uses Vowd's demo host node (labelled "host's node runs on Vowd's server"). Testnet only. */
export async function useDemoNode(ctx: Ctx, host: HostRow, opts: ProbeOptions = {}): Promise<{ result: ConnectResult; host: HostRow }> {
  refuseCustodyOnMainnet(ctx, "Vowd's demo node");
  const token = ctx.config.HOST_NODE_TOKEN ?? "";
  if (!token && ctx.config.FIBER_MODE !== "sim" && !opts.transport) {
    throw new HttpError(503, "demo_node_unavailable", "The demo node is not set up on this server. Connect your own node or use fallback mode.");
  }
  return connectNode(ctx, host, { rpcUrl: demoNodeRpcUrl(ctx.config), token }, { ...opts, demo: true });
}

/** Fallback mode: Vowd's hub receives every hold; forfeits pass through Vowd (custodial). Testnet only. */
export function useFallback(ctx: Ctx, host: HostRow): HostRow {
  refuseCustodyOnMainnet(ctx, "Fallback mode");
  tx(ctx.db, () => {
    assertCanSwitch(ctx, getHostRow(ctx, host.id), null, null);
    ctx.db
      .prepare(
        `UPDATE hosts SET mode = 'fallback', node_rpc_url = NULL, node_pubkey = NULL, node_token_enc = NULL, is_demo_node = 0,
           hub_channel_id = NULL, hub_channel_outpoint = NULL WHERE id = ?`,
      )
      .run(host.id);
    audit(ctx, `host:${host.id}`, "host", host.id, "fallback_mode", {});
  });
  return getHostRow(ctx, host.id);
}

export function rateLimitNodeTests(ctx: Ctx, host: HostRow): void {
  // Each test makes a few RPCs to an outside address; keep it to a human pace.
  rateLimit(ctx, `node-test:${host.id}`, 20, 10 * 60_000);
}
