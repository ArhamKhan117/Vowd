// Serves SimFiberNetwork over HTTP so the web app and the worker can run end to end without
// testnet funds (FIBER_MODE=sim). Everything it does is labelled SIM in the UI.
//   POST /hub, POST /host          JSON-RPC like fnn
//   POST /dest                     a second receiving node, for trying forfeit destinations
//   POST /control/payer            -> { pubkey }        create a simulated browser payer
//   POST /control/pay              { payer, invoice, tlcExpiryLimitMs } -> { status, paymentHash }
//   POST /control/online           { payer, online }
//   GET  /control/payment?payer=&hash=   -> { status, preimage?, error? } | null
//   GET  /control/balance?payer=[&asset=vusd]   -> { shannons } (base units of the asset)
//   GET  /control/health
// Port 41002 by default (SIM_FIBER_PORT). Binds to 127.0.0.1 only.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { SimFiberNetwork, TESTNET_SIM_UDTS } from "../src/lib/server/fiber/sim";
import { isAssetId, toRpcScript, ASSETS } from "../src/lib/shared/assets";

const port = Number(process.env.SIM_FIBER_PORT ?? 41002);
// With a stablecoin configured, every simulated payer and receiver also has a stablecoin channel.
const net = new SimFiberNetwork(Date.now, { udtScripts: process.env.VOWD_STABLECOIN ? TESTNET_SIM_UDTS : [] });
net.addReceiver("host");
net.addReceiver("dest");
setInterval(() => net.tick(), 5_000).unref();

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function send(res: ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)));
}

const server = createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    try {
      if (req.method === "POST" && (url.pathname === "/hub" || url.pathname === "/host" || url.pathname === "/dest")) {
        const rpc = await body(req);
        try {
          const result = await net.transport(url.pathname.slice(1)).call(String(rpc.method), (rpc.params as unknown[]) ?? []);
          send(res, 200, { jsonrpc: "2.0", id: rpc.id, result });
        } catch (err) {
          const e = err as { message: string; code?: number; httpStatus?: number };
          if (e.httpStatus === 429) return send(res, 429, { error: "rate limited" });
          send(res, 200, { jsonrpc: "2.0", id: rpc.id, error: { code: e.code ?? -32000, message: e.message.replace(/^\w+: /, "") } });
        }
        return;
      }
      if (url.pathname === "/control/health") return send(res, 200, { ok: true, hub: net.hubPubkey });
      if (req.method === "POST" && url.pathname === "/control/payer") {
        const b = await body(req);
        return send(res, 200, { pubkey: net.addPayer({ balance: b.balance ? BigInt(String(b.balance)) : undefined }) });
      }
      if (req.method === "POST" && url.pathname === "/control/pay") {
        const b = await body(req);
        return send(res, 200, net.pay(String(b.payer), String(b.invoice), b.tlcExpiryLimitMs ? Number(b.tlcExpiryLimitMs) : undefined));
      }
      if (req.method === "POST" && url.pathname === "/control/online") {
        const b = await body(req);
        net.setPayerOnline(String(b.payer), Boolean(b.online));
        return send(res, 200, { ok: true });
      }
      if (url.pathname === "/control/payment") {
        return send(res, 200, net.payerPayment(url.searchParams.get("payer") ?? "", url.searchParams.get("hash") ?? ""));
      }
      if (url.pathname === "/control/balance") {
        // ?asset=vusd reads the payer's stablecoin channel (base units, in the same field).
        const asset = url.searchParams.get("asset");
        const udt = asset && isAssetId(asset) && ASSETS[asset].udt ? toRpcScript(ASSETS[asset].udt!.script) : undefined;
        return send(res, 200, { shannons: net.payerBalance(url.searchParams.get("payer") ?? "", udt) });
      }
      send(res, 404, { error: "not found" });
    } catch (err) {
      send(res, 400, { error: err instanceof Error ? err.message : String(err) });
    }
  })();
});

server.listen(port, "127.0.0.1", () => console.log(`Fiber simulator on http://127.0.0.1:${port} (hub ${net.hubPubkey})`));
