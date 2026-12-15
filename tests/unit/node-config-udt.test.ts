// Node configs: CKB-only nodes are unchanged; a stablecoin node lists its UDTs with anchored args.
import { existsSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { NODES } from "../../scripts/nodes/lib";
import { buildNodeConfig } from "../../scripts/nodes/node-config";
import { USD_NODES, usdWhitelist } from "../../scripts/nodes/usd-nodes";
import { ASSETS } from "@/lib/shared/assets";

const TEMPLATES = path.resolve(import.meta.dirname, "../../.fiber/bin/config");

describe.skipIf(!existsSync(path.join(TEMPLATES, "testnet", "config.yml")))("fnn configs", () => {
  it("CKB-only nodes carry no UDT whitelist", () => {
    const cfg = parse(buildNodeConfig(NODES.hub, TEMPLATES)) as { ckb: Record<string, unknown> };
    expect(cfg.ckb).toEqual({ rpc_url: expect.any(String) });
    expect(buildNodeConfig(NODES.hub, TEMPLATES, { udtWhitelist: [] })).toBe(buildNodeConfig(NODES.hub, TEMPLATES));
  });

  it("stablecoin nodes whitelist RUSD and Vowd's stand-in, auto-accepting from 1 token", () => {
    const text = buildNodeConfig(USD_NODES["hub-usd"], TEMPLATES, { udtWhitelist: usdWhitelist() });
    const cfg = parse(text, { schema: "failsafe" }) as { ckb: { udt_whitelist: { name: string; script: { args: string }; auto_accept_amount: string }[] }; rpc: { listening_addr: string } };
    expect(cfg.rpc.listening_addr).toBe("127.0.0.1:41031");
    expect(cfg.ckb.udt_whitelist.map((u) => u.name)).toEqual(["RUSD", "VOWD_TEST_USD"]);
    expect(cfg.ckb.udt_whitelist[1]!.script.args).toBe(`^${ASSETS.vusd.udt!.script.args}$`);
    expect(cfg.ckb.udt_whitelist.every((u) => u.auto_accept_amount === "100000000")).toBe(true);
    // Numbers stay plain YAML integers (fnn reads u128), hashes stay quoted strings.
    expect(text).toContain("auto_accept_amount: 100000000");
    expect(text).toContain(`code_hash: "${ASSETS.vusd.udt!.script.codeHash}"`);
  });
});
