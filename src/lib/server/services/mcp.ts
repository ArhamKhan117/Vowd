// Vowd's MCP server: a read-only Model Context Protocol endpoint (JSON-RPC 2.0 over streamable
// HTTP, stateless, JSON responses) so an AI agent can explore Vowd without a browser: what it is,
// the open events, an event's terms, a signed attendance log and whether it verifies, the live
// network status, the on-chain proofs and the end-to-end walkthrough. No tool changes any state.
import type { NodeInfoResult } from "../fiber/types";
import { networkOf } from "@/lib/shared/network";
import {
  JUDGE_STEPS,
  MCP_PATH,
  ONCHAIN_PROOFS,
  PROJECT_NAME,
  PUBLIC_API,
  REPO_URL,
  SITE_URLS,
  SUMMARY,
  TAGLINE,
  proofUrl,
} from "@/lib/shared/project-facts";
import type { Ctx } from "../context";
import { HttpError, clientIp, rateLimit } from "../http";
import { attendanceLog } from "./attendance-log";
import { publicEventDto } from "./events-public";
import { publicFeed } from "./public-feed";

export const MCP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
const SERVER_VERSION = "0.1.0";
const MAX_BODY_BYTES = 64 * 1024;
const HUB_TIMEOUT_MS = 3_000;
const LOG_ENTRIES_DEFAULT = 20;
const LOG_ENTRIES_MAX = 200;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: string | number | null; result: unknown }
  | { jsonrpc: "2.0"; id: string | number | null; error: { code: number; message: string } };

interface Tool {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, unknown>; required?: string[]; additionalProperties: false };
  run: (ctx: Ctx, args: Record<string, unknown>) => Promise<unknown> | unknown;
}

const slugArg = { slug: { type: "string", description: "The event's slug, as in /e/<slug> (for example judge-demo).", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$" } };

function siteUrl(ctx: Ctx): string {
  return ctx.config.VOWD_PUBLIC_URL.replace(/\/$/, "");
}

const TOOLS: Tool[] = [
  {
    name: "vowd_overview",
    title: "What Vowd is",
    description: "What Vowd is, how a hold works from RSVP to check-in or no-show, who can do what with the money, and the links to both sites, the repository and the docs.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: (ctx) => ({
      name: PROJECT_NAME,
      tagline: TAGLINE,
      summary: SUMMARY,
      thisSite: { network: networkOf(ctx.config.FIBER_MODE), mode: ctx.config.FIBER_MODE, url: siteUrl(ctx) },
      sites: SITE_URLS,
      repository: REPO_URL,
      licence: "MIT",
      howItWorks: [
        "RSVP: the guest reserves a seat with a name and an email; one passkey prompt creates a Fiber wallet inside the page.",
        "Bond locked: the guest's browser node pays a Fiber hold invoice for the bond. The money stays in the guest's own channel; nothing is charged.",
        "Scanned in and released: at the door the host scans the ticket (or the guest enters a code online); Vowd cancels the hold. Nothing moves and there is no fee.",
        "No-show settled: after the end plus the grace period a no-show's hold is settled to the host; a seat released before the cutoff goes to the waitlist.",
        "Every hold resolves before Fiber's own fail-back point: a deadline guard returns any hold still open 30 minutes before it.",
      ],
      trustModel: [
        "The guest's keys come from a passkey inside the browser; Vowd never sees them.",
        "The host's node receives only kept bonds (no-shows, late arrivals where the host closes the doors) and its token cannot open channels or send payments.",
        "Vowd keeps each hold's preimage sealed and never settles a payment hash that has a recorded check-in.",
        "Vowd runs the hub and a watchtower that guards each guest's channel after the page closes.",
      ],
      docs: {
        readme: `${REPO_URL}#readme`,
        security: `${REPO_URL}/blob/main/SECURITY.md`,
        hosts: `${REPO_URL}/blob/main/docs/hosts.md`,
        llms: `${siteUrl(ctx)}/llms.txt`,
        llmsFull: `${siteUrl(ctx)}/llms-full.txt`,
      },
      publicApi: PUBLIC_API.map((e) => ({ ...e, url: `${siteUrl(ctx)}${e.path}` })),
    }),
  },
  {
    name: "list_open_events",
    title: "Open events and totals",
    description: "Totals across this Vowd site (events, RSVPs, live holds, check-ins, kept bonds) and the next events anyone may join. On mainnet the list is always empty: mainnet events are invite only.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: (ctx) => {
      const feed = publicFeed(ctx);
      return { ...feed, upcoming: feed.upcoming.map((e) => ({ ...e, url: `${siteUrl(ctx)}/e/${e.slug}` })) };
    },
  },
  {
    name: "get_event",
    title: "An event's public terms",
    description: "An event's public terms: time, place, seats taken, bond, release cutoff, grace period, when holds open, and the Fiber hub a guest's browser connects to.",
    inputSchema: { type: "object", properties: slugArg, required: ["slug"], additionalProperties: false },
    run: async (ctx, args) => publicEventDto(ctx, String(args.slug)),
  },
  {
    name: "get_attendance_log",
    title: "Signed attendance log",
    description: "An event's public attendance log: every check-in, release and kept bond with its payment hash, each entry signed with Ed25519 and chained by SHA-256. 'verified' says whether every signature and the chain check out on the server; the same check runs in a browser on /log/<slug>.",
    inputSchema: {
      type: "object",
      properties: { ...slugArg, limit: { type: "integer", minimum: 1, maximum: LOG_ENTRIES_MAX, description: `Newest entries to return (default ${LOG_ENTRIES_DEFAULT}).` } },
      required: ["slug"],
      additionalProperties: false,
    },
    run: (ctx, args) => {
      const log = attendanceLog(ctx, String(args.slug));
      const limit = Math.min(LOG_ENTRIES_MAX, Math.max(1, Number(args.limit ?? LOG_ENTRIES_DEFAULT) || LOG_ENTRIES_DEFAULT));
      return { ...log, totalEntries: log.entries.length, entries: log.entries.slice(-limit), url: `${siteUrl(ctx)}/log/${log.slug}` };
    },
  },
  {
    name: "network_status",
    title: "Live network status",
    description: "Whether this site's database, Fiber hub and background worker are up right now, and which network it runs on.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: async (ctx) => {
      let hub: { ok: boolean; nodeId?: string } = { ok: false };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const info = await Promise.race([
          ctx.fiber.hub.transport.call<NodeInfoResult>("node_info", [], { timeoutMs: HUB_TIMEOUT_MS }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("timeout")), HUB_TIMEOUT_MS);
          }),
        ]);
        hub = { ok: true, nodeId: info.pubkey };
      } catch {
        hub = { ok: false };
      } finally {
        clearTimeout(timer);
      }
      const beat = ctx.db.prepare("SELECT value FROM system_state WHERE key = 'worker_heartbeat'").get() as { value: string } | undefined;
      const at = beat ? (/^\d+$/.test(beat.value) ? Number(beat.value) : Date.parse(beat.value)) : NaN;
      return {
        network: networkOf(ctx.config.FIBER_MODE),
        mode: ctx.config.FIBER_MODE,
        hub,
        worker: { heartbeatAt: Number.isFinite(at) ? new Date(at).toISOString() : null, secondsAgo: Number.isFinite(at) ? Math.round((ctx.clock.now() - at) / 1000) : null },
      };
    },
  },
  {
    name: "onchain_proofs",
    title: "On-chain proofs",
    description: "Transactions and a Spore badge on the CKB explorer that show Vowd working for real: the watchtower drill, wallet recovery on testnet and on mainnet, and a mainnet attendance badge, with block times.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: () => ({ proofs: ONCHAIN_PROOFS.map((p) => ({ what: p.what, network: p.network, blockTime: p.at, url: proofUrl(p) })) }),
  },
  {
    name: "judge_walkthrough",
    title: "Try it end to end",
    description: "Step-by-step instructions to try Vowd end to end on the testnet site in desktop Chrome: reserve, hold a real bond, check in with the venue code and watch the hold release, then verify the signed log and open the host console.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    run: () => ({ steps: JUDGE_STEPS, localRun: "npm install && npm run local (simulated Fiber, no funds needed), then http://localhost:41000/e/judge-demo" }),
  },
];

const INSTRUCTIONS =
  "Vowd: refundable RSVP bonds for free events on the Fiber Network (CKB). Start with vowd_overview, then list_open_events; get_attendance_log shows signed proof of what happened at an event; onchain_proofs links to real transactions. Every tool is read-only.";

function ok(id: JsonRpcRequest["id"], result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function fail(id: JsonRpcRequest["id"], code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

async function dispatch(ctx: Ctx, msg: unknown): Promise<JsonRpcResponse | null> {
  if (!msg || typeof msg !== "object" || (msg as JsonRpcRequest).jsonrpc !== "2.0" || typeof (msg as JsonRpcRequest).method !== "string") {
    return fail(null, -32600, "Invalid request");
  }
  const req = msg as JsonRpcRequest;
  const isNotification = req.id === undefined;
  if (isNotification) return null;
  switch (req.method) {
    case "initialize": {
      const asked = String(req.params?.protocolVersion ?? "");
      const version = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0];
      return ok(req.id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "vowd", title: "Vowd", version: SERVER_VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok(req.id, {});
    case "tools/list":
      return ok(req.id, { tools: TOOLS.map(({ name, title, description, inputSchema }) => ({ name, title, description, inputSchema, annotations: { readOnlyHint: true, openWorldHint: false } })) });
    case "tools/call": {
      const name = String(req.params?.name ?? "");
      const tool = TOOLS.find((t) => t.name === name);
      if (!tool) return fail(req.id, -32602, `Unknown tool: ${name}`);
      const args = (req.params?.arguments ?? {}) as Record<string, unknown>;
      if (typeof args !== "object" || Array.isArray(args)) return fail(req.id, -32602, "arguments must be an object");
      const missing = (tool.inputSchema.required ?? []).filter((k) => args[k] === undefined || args[k] === "");
      if (missing.length) return ok(req.id, { isError: true, content: [{ type: "text", text: `Missing argument: ${missing.join(", ")}` }] });
      try {
        const value = await tool.run(ctx, args);
        return ok(req.id, { content: [{ type: "text", text: JSON.stringify(value, null, 2) }], structuredContent: value });
      } catch (err) {
        // A tool error (for example an unknown event) is a result the model can read, not a protocol error.
        const message = err instanceof HttpError ? err.message : "The tool failed";
        return ok(req.id, { isError: true, content: [{ type: "text", text: message }] });
      }
    }
    default:
      return fail(req.id, -32601, `Method not found: ${req.method}`);
  }
}

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, GET, OPTIONS",
  "access-control-allow-headers": "content-type, accept, mcp-protocol-version, mcp-session-id",
  "cross-origin-resource-policy": "cross-origin",
};

/** POST /api/mcp: one JSON-RPC message or a batch. */
export async function handleMcpPost(ctx: Ctx, req: Request): Promise<Response> {
  try {
    rateLimit(ctx, `mcp:ip:${clientIp(req, ctx.config)}`, 120, 60_000);
  } catch (err) {
    if (err instanceof HttpError) return Response.json(fail(null, -32000, err.message), { status: err.status, headers: CORS });
    throw err;
  }
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) return Response.json(fail(null, -32600, "Request too large"), { status: 413, headers: CORS });
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return Response.json(fail(null, -32700, "Parse error"), { status: 400, headers: CORS });
  }
  const batch = Array.isArray(body);
  const messages = batch ? (body as unknown[]) : [body];
  if (messages.length === 0) return Response.json(fail(null, -32600, "Empty batch"), { status: 400, headers: CORS });
  const replies = (await Promise.all(messages.map((m) => dispatch(ctx, m)))).filter((r): r is JsonRpcResponse => r !== null);
  // Only notifications: accepted, nothing to say.
  if (replies.length === 0) return new Response(null, { status: 202, headers: CORS });
  return Response.json(batch ? replies : replies[0], { headers: CORS });
}

/** GET /api/mcp: this server keeps no stream open; a short description helps a person who opens the URL. */
export function handleMcpGet(ctx: Ctx): Response {
  return new Response(
    `Vowd MCP server (read-only, stateless). POST JSON-RPC 2.0 messages to ${siteUrl(ctx)}${MCP_PATH}.\nTools: ${TOOLS.map((t) => t.name).join(", ")}.\n`,
    { status: 405, headers: { ...CORS, allow: "POST, OPTIONS", "content-type": "text/plain; charset=utf-8" } },
  );
}

export function handleMcpOptions(): Response {
  return new Response(null, { status: 204, headers: CORS });
}
