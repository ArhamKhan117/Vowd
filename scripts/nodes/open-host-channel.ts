// Opens the private hub-to-host channel for a host who connected their own node, funded on the
// hub's side, with zero forwarding fee and a 4-hour hop delta set at open time (fnn refuses
// update_channel on private channels). The host's node must accept the channel (auto-accept or
// accept_channel) and hold ~101 CKB on chain for its reserve.
//   npx tsx scripts/nodes/open-host-channel.ts <host node P2P multiaddr incl. /p2p/<peer id>> [funding CKB, default 3000] [--additional]
// Example multiaddr: /dns4/node.example.org/tcp/8228/p2p/QmXyz...
// A stablecoin channel (both nodes must whitelist the UDT; the hub funds it with its own tokens
// and about 181 CKB of reserve, the receiving node adds its own ~181 CKB reserve):
//   ... open-host-channel.ts <multiaddr> 1000 --asset vusd|rusd|usdi   (amount in whole tokens)
// --hub-port <rpc port> targets another hub (default the local hub, 41011).
import { ASSETS, formatAmount, isAssetId, parseAmount, udtTypeScript } from "../../src/lib/shared/assets";
import { HUB_TLC_EXPIRY_DELTA_MS, NODES, loadEnv, rpc } from "./lib";

const CKB = 100_000_000n;
const hex = (n: bigint | number) => `0x${BigInt(n).toString(16)}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Channel {
  funding_udt_type_script?: { args?: string } | null;
  channel_id: string;
  pubkey: string;
  state: string | { state_name: string };
  channel_outpoint: string | null;
}
const stateName = (s: Channel["state"]) => (typeof s === "string" ? s : s.state_name);

async function main(): Promise<void> {
  loadEnv();
  const addr = process.argv[2];
  const flag = (name: string) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : undefined;
  };
  const assetArg = flag("--asset") ?? "ckb";
  if (!isAssetId(assetArg)) throw new Error("--asset must be ckb, rusd, vusd or usdi");
  const asset = ASSETS[assetArg];
  const amountArg = process.argv.slice(3).find((a, i, all) => /^\d+(\.\d+)?$/.test(a) && !["--asset", "--hub-port"].includes(all[i - 1] ?? ""));
  const funding = asset.udt ? parseAmount(asset, amountArg ?? "1000") : BigInt(Math.round(Number(amountArg ?? 3000))) * CKB;
  const udt = udtTypeScript(asset);
  const sameAsset = (c: Channel) => (udt ? c.funding_udt_type_script?.args?.toLowerCase() === udt.args : !c.funding_udt_type_script);
  if (!addr || !/\/p2p\/[1-9A-HJ-NP-Za-km-z]{20,}$/.test(addr)) throw new Error("usage: open-host-channel.ts <multiaddr ending in /p2p/<peer id>> [CKB]");
  const hub = flag("--hub-port") ? Number(flag("--hub-port")) : NODES.hub.rpcPort;
  await rpc(hub, "connect_peer", [{ address: addr }]);
  await sleep(3000);
  const { peers } = await rpc<{ peers: { pubkey: string; address: string }[] }>(hub, "list_peers", []);
  const peer = peers.find((p) => addr.endsWith(p.address.split("/p2p/")[1] ?? "-") || p.address === addr);
  if (!peer) throw new Error("connected, but the peer is not listed; check the address");
  const existing = (await rpc<{ channels: Channel[] }>(hub, "list_channels", [{ pubkey: peer.pubkey }])).channels.find((c) => stateName(c.state) === "ChannelReady" && sameAsset(c));
  // --additional opens another (for example larger) channel next to an existing one; new locks
  // then use the ready channel with the most free balance on the hub's side.
  if (existing && !process.argv.includes("--additional")) {
    console.log(`already open: ${existing.channel_id} outpoint ${existing.channel_outpoint} (pass --additional for another)`);
    return;
  }
  const before = new Set((await rpc<{ channels: Channel[] }>(hub, "list_channels", [{ pubkey: peer.pubkey }])).channels.map((c) => c.channel_id));
  const res = await rpc(hub, "open_channel", [
    {
      pubkey: peer.pubkey,
      funding_amount: hex(funding),
      public: false,
      tlc_fee_proportional_millionths: "0x0",
      tlc_expiry_delta: hex(HUB_TLC_EXPIRY_DELTA_MS),
      ...(udt ? { funding_udt_type_script: udt } : {}),
    },
  ]);
  console.log(`open_channel ${formatAmount(asset, funding)} to ${peer.pubkey}: ${JSON.stringify(res)}`);
  const t0 = Date.now();
  for (let i = 0; i < 120; i++) {
    const chans = (await rpc<{ channels: Channel[] }>(hub, "list_channels", [{ pubkey: peer.pubkey }])).channels;
    const ready = chans.find((c) => stateName(c.state) === "ChannelReady" && !before.has(c.channel_id) && sameAsset(c));
    if (ready) {
      console.log(`ready after ${Math.round((Date.now() - t0) / 1000)} s: ${ready.channel_id} outpoint ${ready.channel_outpoint}`);
      console.log("The host's console picks the channel up automatically on its next visit.");
      return;
    }
    await sleep(5000);
  }
  throw new Error("channel not ready after 10 minutes; check that the host node accepts it");
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
