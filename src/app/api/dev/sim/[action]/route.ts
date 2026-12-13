// Simulator controls for the browser's simulated wallet (FIBER_MODE=sim only; 404 otherwise).
// Proxies to the control endpoints of scripts/sim-fiber.ts; everything here is labelled SIM.
import { z } from "zod";
import { getContext } from "@/lib/server/context";
import { HttpError, handle, readJson } from "@/lib/server/http";

const payer = z.string().regex(/^0[23][0-9a-f]{64}$/);

const POST_BODIES = {
  payer: z.object({ balance: z.string().regex(/^\d{1,30}$/).optional() }),
  pay: z.object({
    payer,
    invoice: z.string().min(10).max(4000),
    tlcExpiryLimitMs: z.number().int().positive().optional(),
  }),
  online: z.object({ payer, online: z.boolean() }),
} as const;

const GET_QUERIES = {
  payment: z.object({ payer, hash: z.string().regex(/^0x[0-9a-f]{64}$/) }),
  balance: z.object({ payer, asset: z.enum(["rusd", "vusd"]).optional() }),
} as const;

type Params = { params: Promise<{ action: string }> };

function simUrl(): string {
  const ctx = getContext();
  if (ctx.config.FIBER_MODE !== "sim") throw new HttpError(404, "not_found", "Not found");
  return ctx.config.SIM_FIBER_URL.replace(/\/+$/, "");
}

async function forward(url: string, init: RequestInit): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(5_000) });
  } catch {
    throw new HttpError(503, "sim_unavailable", "The Fiber simulator is not running.");
  }
  // Only pass through what the simulator itself produced; anything else at that URL is not it.
  if (!(res.headers.get("content-type") ?? "").includes("application/json")) {
    throw new HttpError(502, "sim_unavailable", "SIM_FIBER_URL does not point at the Fiber simulator.");
  }
  return new Response(await res.text(), {
    status: res.status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

export const POST = handle(async (req: Request, { params }: Params) => {
  const base = simUrl();
  const { action } = await params;
  if (!Object.hasOwn(POST_BODIES, action)) throw new HttpError(404, "not_found", "Not found");
  const body = await readJson(req, POST_BODIES[action as keyof typeof POST_BODIES]);
  return forward(`${base}/control/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
});

export const GET = handle(async (req: Request, { params }: Params) => {
  const base = simUrl();
  const { action } = await params;
  if (!Object.hasOwn(GET_QUERIES, action)) throw new HttpError(404, "not_found", "Not found");
  const parsed = GET_QUERIES[action as keyof typeof GET_QUERIES].safeParse(Object.fromEntries(new URL(req.url).searchParams));
  if (!parsed.success) throw new HttpError(400, "invalid", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return forward(`${base}/control/${action}?${new URLSearchParams(parsed.data).toString()}`, { method: "GET" });
});
