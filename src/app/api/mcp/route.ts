// /api/mcp: Vowd's read-only MCP server (see services/mcp.ts).
import { getContext } from "@/lib/server/context";
import { handleMcpGet, handleMcpOptions, handleMcpPost } from "@/lib/server/services/mcp";

export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return handleMcpPost(getContext(), req);
}

export function GET(): Response {
  return handleMcpGet(getContext());
}

export function OPTIONS(): Response {
  return handleMcpOptions();
}
