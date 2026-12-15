// The asset registry: amounts and decimals, which stablecoin a deployment offers, the fnn
// whitelist entries, and that the registry matches what fnn v0.10.1 and fiber-js 0.10.1 ship.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@/lib/server/config";
import { hubCarries } from "@/lib/server/services/stablecoin";
import {
  ASSETS,
  amountString,
  assetOfUdtScript,
  bondPhrase,
  failsafeYamlValue,
  fnnWhitelistEntry,
  formatAmount,
  formatBond,
  parseAmount,
  resolveStablecoin,
  sameScript,
  stablecoinFootnote,
  toRpcScript,
  udtTypeScript,
} from "@/lib/shared/assets";
import { formatCkb } from "@/lib/shared/units";
import { testConfigEnv } from "../helpers/ctx";

const ROOT = path.resolve(import.meta.dirname, "../..");

describe("amounts", () => {
  it("parse with each asset's decimals and refuse extra precision", () => {
    expect(parseAmount(ASSETS.vusd, "12.5")).toBe(1_250_000_000n);
    expect(parseAmount(ASSETS.rusd, 20)).toBe(2_000_000_000n);
    expect(parseAmount(ASSETS.ckb, "0.00000001")).toBe(1n);
    expect(parseAmount(ASSETS.usdi, "1.000001")).toBe(1_000_001n);
    expect(parseAmount(ASSETS.usdi, 0.5)).toBe(500_000n);
    expect(() => parseAmount(ASSETS.usdi, "1.0000001")).toThrow(/at most 6 decimals/);
    expect(() => parseAmount(ASSETS.vusd, "-1")).toThrow(/Invalid/);
    expect(() => parseAmount(ASSETS.vusd, "1e3")).toThrow(/Invalid/);
    expect(() => parseAmount(ASSETS.vusd, "")).toThrow(/Invalid/);
  });

  it("format with the symbol; CKB reads exactly as before", () => {
    for (const v of ["0", "1", "10000000000", "123456789012345", "100000001"]) expect(formatBond(v)).toBe(formatCkb(v));
    expect(formatBond("123456789012", "ckb")).toBe("1,234.56789012 CKB");
    expect(formatBond("500000000", "vusd")).toBe("5 vUSD");
    expect(formatAmount(ASSETS.rusd, 2_050_000_000n)).toBe("20.5 RUSD");
    expect(formatAmount(ASSETS.usdi, 1_500_000n)).toBe("1.5 USDI");
    expect(amountString(ASSETS.vusd, 100_000_000_000_000n)).toBe("1,000,000");
  });

  it("describe a bond in emails and under share text", () => {
    expect(bondPhrase(100n * 100_000_000n, "ckb", "test CKB")).toBe("100 CKB (test CKB)");
    expect(bondPhrase(500_000_000n, "vusd", "test CKB")).toBe("5 vUSD (Vowd's test dollar)");
    expect(bondPhrase(500_000_000n, "rusd", "test CKB")).toBe("5 RUSD (RUSD (Stable++))");
    expect(stablecoinFootnote("vusd")).toBe("Testnet: vUSD is Vowd's test dollar, standing in for RUSD.");
    expect(stablecoinFootnote("rusd")).toBe("Testnet: RUSD on testnet.");
    expect(stablecoinFootnote("usdi")).toBeNull();
    expect(stablecoinFootnote("ckb")).toBeNull();
  });
});

describe("which stablecoin a deployment offers", () => {
  it("none unless configured, and only one of its own network", () => {
    expect(resolveStablecoin("testnet", undefined)).toBeNull();
    expect(resolveStablecoin("testnet", " off ")).toBeNull();
    expect(resolveStablecoin("testnet", "VUSD")?.id).toBe("vusd");
    expect(resolveStablecoin("testnet", "rusd")?.id).toBe("rusd");
    expect(resolveStablecoin("mainnet", "usdi")?.id).toBe("usdi");
    expect(() => resolveStablecoin("testnet", "usdi")).toThrow(/does not exist on testnet/);
    expect(() => resolveStablecoin("mainnet", "vusd")).toThrow(/does not exist on mainnet/);
    expect(() => resolveStablecoin("testnet", "ckb")).toThrow(/Unknown stablecoin/);
    expect(() => resolveStablecoin("testnet", "usdt")).toThrow(/Unknown stablecoin/);
  });

  it("is read from VOWD_STABLECOIN; mainnet USDI stays off unless enabled", () => {
    expect(loadConfig(testConfigEnv()).stablecoin).toBeNull();
    expect(loadConfig(testConfigEnv({ VOWD_STABLECOIN: "vusd" })).stablecoin?.id).toBe("vusd");
    const mainnet = { FIBER_MODE: "mainnet", VOWD_HOST_ALLOWLIST: "team@example.org" };
    expect(loadConfig(testConfigEnv(mainnet)).stablecoin).toBeNull();
    expect(loadConfig(testConfigEnv({ ...mainnet, VOWD_STABLECOIN: "usdi", VOWD_STABLECOIN_GIFT_BUDGET: "100" })).stablecoin?.id).toBe("usdi");
    expect(() => loadConfig(testConfigEnv({ VOWD_STABLECOIN: "usdi" }))).toThrow(/VOWD_STABLECOIN/);
    expect(() => loadConfig(testConfigEnv({ ...mainnet, VOWD_STABLECOIN: "usdi", VOWD_STABLECOIN_GIFT_BUDGET: "0" }))).toThrow(/VOWD_STABLECOIN_GIFT_BUDGET/);
    const c = loadConfig(testConfigEnv({ VOWD_STABLECOIN: "vusd" }));
    expect(c.GUEST_CHANNEL_STABLECOIN).toBe(20);
    expect(c.GUEST_GIFT_STABLECOIN_CKB).toBe(200);
  });
});

describe("scripts", () => {
  it("map a channel's or invoice's UDT script to its asset, never mistaking a UDT for CKB", () => {
    expect(assetOfUdtScript(null)).toBe("ckb");
    expect(assetOfUdtScript(undefined)).toBe("ckb");
    const v = toRpcScript(ASSETS.vusd.udt!.script);
    expect(assetOfUdtScript({ ...v, args: v.args.toUpperCase().replace("0X", "0x") })).toBe("vusd");
    expect(assetOfUdtScript({ codeHash: ASSETS.rusd.udt!.script.codeHash, hashType: "type", args: ASSETS.rusd.udt!.script.args })).toBe("rusd");
    expect(assetOfUdtScript({ ...v, args: "0x" + "00".repeat(32) })).toBeNull();
    expect(assetOfUdtScript({ nonsense: true })).toBeNull();
    expect(udtTypeScript(ASSETS.ckb)).toBeNull();
    expect(udtTypeScript(ASSETS.vusd)).toEqual(v);
    expect(sameScript(v, { ...v, hash_type: "data1" })).toBe(false);
  });

  it("whitelist entries anchor the args, and failsafe YAML gets strings", () => {
    const e = fnnWhitelistEntry(ASSETS.vusd, parseAmount(ASSETS.vusd, 1));
    expect(e).toMatchObject({ name: "VOWD_TEST_USD", auto_accept_amount: 100_000_000 });
    expect((e.script as { args: string }).args).toBe(`^${ASSETS.vusd.udt!.script.args}$`);
    expect(() => fnnWhitelistEntry(ASSETS.ckb, 1n)).toThrow();
    expect(failsafeYamlValue(e)).toMatchObject({ auto_accept_amount: "100000000" });
  });

  it("the hub carries an asset only when its node_info whitelists it (anchored or not)", () => {
    const v = toRpcScript(ASSETS.vusd.udt!.script);
    expect(hubCarries({}, ASSETS.ckb)).toBe(true);
    expect(hubCarries({}, ASSETS.vusd)).toBe(false);
    expect(hubCarries({ udt_cfg_infos: [{ script: { ...v, args: `^${v.args}$` } }] }, ASSETS.vusd)).toBe(true);
    expect(hubCarries({ udt_cfg_infos: [{ script: v }] }, ASSETS.rusd)).toBe(false);
  });

  it("RUSD and USDI match what fiber-js 0.10.1 whitelists by default", () => {
    const bundle = readFileSync(path.join(ROOT, "node_modules/@nervosnetwork/fiber-js/dist/index.js"), "utf8");
    for (const a of [ASSETS.rusd, ASSETS.usdi]) {
      expect(bundle).toContain(`code_hash: ${a.udt!.script.codeHash}`);
      expect(bundle).toContain(`args: ${a.udt!.script.args}`);
      const dep = a.udt!.cellDeps[0]!;
      expect("type_id" in dep && bundle.includes(`args: ${dep.type_id.args}`)).toBe(true);
    }
  });

  it.skipIf(!existsSync(path.join(ROOT, ".fiber/bin/config/testnet/config.yml")))("RUSD matches the fnn v0.10.1 testnet template", () => {
    const tpl = readFileSync(path.join(ROOT, ".fiber/bin/config/testnet/config.yml"), "utf8");
    expect(tpl).toContain(`code_hash: ${ASSETS.rusd.udt!.script.codeHash}`);
    expect(tpl).toContain(`args: ${ASSETS.rusd.udt!.script.args}`);
  });
});
