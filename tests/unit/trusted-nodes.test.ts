import { describe, expect, it } from "vitest";
import { loadConfig } from "@/lib/server/config";
import { isTrustedNodeUrl, trustedNodeUrls } from "@/lib/server/fiber/trusted-nodes";
import { testConfigEnv } from "../helpers/ctx";

describe("Vowd-operated receiving nodes", () => {
  it("trusts the configured node and any listed previous node, and nothing else", () => {
    const config = loadConfig(
      testConfigEnv({
        FIBER_MODE: "testnet",
        HOST_NODE_RPC_URL: "http://10.132.0.3:41021",
        VOWD_TRUSTED_NODE_RPC_URLS: " http://127.0.0.1:41021 ,",
      }),
    );
    expect(isTrustedNodeUrl(config, "http://10.132.0.3:41021")).toBe(true);
    expect(isTrustedNodeUrl(config, "http://127.0.0.1:41021")).toBe(true);
    expect(isTrustedNodeUrl(config, "http://10.0.0.9:41021")).toBe(false);
    // Testnet does not trust the simulator's address.
    expect(isTrustedNodeUrl(config, `${config.SIM_FIBER_URL}/host`)).toBe(false);
  });

  it("matches a listed node whatever its trailing slash", () => {
    const config = loadConfig(
      testConfigEnv({ FIBER_MODE: "testnet", HOST_NODE_RPC_URL: "http://10.132.0.3:41021", VOWD_TRUSTED_NODE_RPC_URLS: "http://127.0.0.1:41021/" }),
    );
    expect(isTrustedNodeUrl(config, "http://127.0.0.1:41021")).toBe(true);
    expect(isTrustedNodeUrl(config, "http://127.0.0.1:41021/")).toBe(true);
    expect(isTrustedNodeUrl(config, "http://10.132.0.3:41021/")).toBe(true);
    expect(trustedNodeUrls(config)).toHaveLength(2);
  });

  it("defaults to no extra nodes and rejects a malformed entry", () => {
    expect(loadConfig(testConfigEnv()).VOWD_TRUSTED_NODE_RPC_URLS).toEqual([]);
    expect(() => loadConfig(testConfigEnv({ VOWD_TRUSTED_NODE_RPC_URLS: "not a url" }))).toThrow();
  });
});
