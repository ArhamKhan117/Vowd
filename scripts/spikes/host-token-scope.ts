import { loadEnv, rpc } from "../nodes/lib";
loadEnv();
const t = process.env.HOST_NODE_TOKEN!;
for (const [m, p] of [["node_info", []], ["get_invoice", [{ payment_hash: "0x" + "00".repeat(32) }]], ["list_channels", [{}]], ["open_channel", [{ pubkey: "02" + "aa".repeat(32), funding_amount: "0x1" }]], ["send_payment", [{ target_pubkey: "02" + "aa".repeat(32), amount: "0x1", keysend: true }]], ["connect_peer", [{ address: "/ip4/127.0.0.1/tcp/1" }]]] as const) {
  try { const r = (await rpc(41021, m, [...p] as unknown[], t)) as { pubkey?: string }; console.log(m, "OK", m === "node_info" ? r.pubkey : JSON.stringify(r).slice(0, 80)); }
  catch (e) { console.log(m, "->", (e as Error).message.slice(0, 120)); }
}
