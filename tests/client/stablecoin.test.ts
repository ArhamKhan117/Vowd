// The guest's wallet with a CKB and a stablecoin channel to the same hub: each bond uses the
// channel of its own asset, and the channel step waits until the gift can open the channel.
import { describe, expect, it } from "vitest";
import { CKB_CHANNEL_MARGIN, STABLECOIN_CHANNEL_CKB, channelHeldBackCkb, fundsCoverChannel, parseChannels, pickChannel } from "@/lib/client/channels";
import { ASSETS, toRpcScript } from "@/lib/shared/assets";

const HUB = "02" + "ab".repeat(32);
const CKB = 100_000_000n;
const VUSD = toRpcScript(ASSETS.vusd.udt!.script);

function ch(id: string, local: bigint, udt: unknown = null, state = "ChannelReady") {
  return { channel_id: id, pubkey: HUB, state: { state_name: state }, local_balance: `0x${local.toString(16)}`, remote_balance: "0x0", offered_tlc_balance: "0x0", created_at: "0x1", funding_udt_type_script: udt };
}

describe("channel per asset", () => {
  const channels = parseChannels({
    channels: [
      ch("0x01", 400n * CKB),
      ch("0x02", 20n * CKB, VUSD),
      ch("0x03", 999n * CKB, { ...VUSD, args: "0x" + "11".repeat(32) }),
      ch("0x04", 5n * CKB, VUSD, "NegotiatingFunding"),
    ],
  });

  it("reads each channel's asset", () => {
    expect(channels.map((c) => c.asset)).toEqual(["ckb", "vusd", null, "vusd"]);
  });

  it("a CKB bond never uses the stablecoin channel, and the reverse", () => {
    expect(pickChannel(channels, HUB)?.channelId).toBe("0x01");
    expect(pickChannel(channels, HUB, "vusd")?.channelId).toBe("0x02");
    expect(pickChannel(channels, HUB, "rusd")).toBeNull();
    // A UDT Vowd does not know (0x03) is never picked, whatever its balance.
    expect(pickChannel(channels.filter((c) => c.channelId !== "0x01"), HUB)).toBeNull();
  });

  it("a stablecoin channel still opening is resumed, not a CKB one", () => {
    const opening = channels.filter((c) => c.channelId !== "0x02");
    expect(pickChannel(opening, HUB, "vusd")?.channelId).toBe("0x04");
  });
});

describe("funds for a channel", () => {
  it("CKB: the amount plus room for change", () => {
    expect(fundsCoverChannel({ asset: "ckb", amount: 500n * CKB, plainCkb: 600n * CKB, udtBalance: 0n, udtCapacity: 0n })).toBe(true);
    expect(fundsCoverChannel({ asset: "ckb", amount: 500n * CKB, plainCkb: 500n * CKB + CKB_CHANNEL_MARGIN - 1n, udtBalance: 0n, udtCapacity: 0n })).toBe(false);
  });

  it("stablecoin: the tokens and enough CKB for the reserve, as measured on testnet", () => {
    const amount = 20n * CKB; // 20 vUSD (8 decimals)
    // Gift of 200 CKB + 20 vUSD in a 142 CKB cell: opened on testnet.
    expect(fundsCoverChannel({ asset: "vusd", amount, plainCkb: 200n * CKB, udtBalance: amount, udtCapacity: 142n * CKB })).toBe(true);
    // 61 CKB + the 142 CKB token cell failed on testnet ("can not create change cell").
    expect(fundsCoverChannel({ asset: "vusd", amount, plainCkb: 61n * CKB, udtBalance: amount, udtCapacity: 142n * CKB })).toBe(false);
    // Tokens not arrived yet.
    expect(fundsCoverChannel({ asset: "vusd", amount, plainCkb: 600n * CKB, udtBalance: 0n, udtCapacity: 0n })).toBe(false);
    expect(STABLECOIN_CHANNEL_CKB).toBe(243n * CKB);
  });
});

describe("CKB a channel keeps back", () => {
  it("matches what testnet and mainnet channels showed", () => {
    // A 500 CKB guest channel showed 400 spendable; a vUSD channel kept 181 CKB of its own.
    expect(channelHeldBackCkb()).toBe(100n * CKB);
    expect(channelHeldBackCkb("ckb")).toBe(100n * CKB);
    expect(channelHeldBackCkb("vusd")).toBe(181n * CKB);
    expect(STABLECOIN_CHANNEL_CKB - channelHeldBackCkb("vusd")).toBe(62n * CKB);
  });
});
