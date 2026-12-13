import { describe, expect, it } from "vitest";
import { startWithRetry } from "@/lib/client/fiber-start";

function nodes(outcomes: (string | null)[]) {
  const made: { stopped: boolean }[] = [];
  let i = 0;
  const make = () => {
    const n = { stopped: false, stop: async () => void (n.stopped = true) };
    made.push(n);
    return n;
  };
  const start = async () => {
    const err = outcomes[i++];
    if (err) throw new Error(err);
  };
  return { made, make, start };
}

const RPC_HICCUP = "failed to init contracts context: Cannot resolve cell dep for type id Script { ... }";

describe("startWithRetry", () => {
  it("retries a transient chain-context failure with a fresh node and stops the failed one", async () => {
    const t = nodes([RPC_HICCUP, null]);
    const node = await startWithRetry(t.make, t.start, { backoffMs: 1 });
    expect(t.made).toHaveLength(2);
    expect(t.made[0]!.stopped).toBe(true);
    expect(node).toBe(t.made[1]);
  });

  it("does not retry other failures", async () => {
    const t = nodes(["database already in use"]);
    await expect(startWithRetry(t.make, t.start, { backoffMs: 1 })).rejects.toThrow("already in use");
    expect(t.made).toHaveLength(1);
  });

  it("gives up after the last attempt with the original error", async () => {
    const t = nodes([RPC_HICCUP, RPC_HICCUP, RPC_HICCUP, null]);
    await expect(startWithRetry(t.make, t.start, { backoffMs: 1, attempts: 3 })).rejects.toThrow("contracts context");
    expect(t.made).toHaveLength(3);
  });
});
