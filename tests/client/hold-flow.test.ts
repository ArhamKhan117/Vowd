// The setup-and-lock state machine with a fake server and wallet: steps run on real results,
// and an invoice is never paid twice.
import { describe, expect, it, vi } from "vitest";
import { ApiClientError } from "@/lib/client/api";
import type { PaymentStatus } from "@/lib/client/channels";
import { HoldFlow, type HoldFlowDeps } from "@/lib/client/hold-flow";
import { watchRelease } from "@/lib/client/release-watch";
import { sleep } from "@/lib/client/sleep";
import { memoryStorage, type GuestStorage } from "@/lib/client/ticket-store";
import { WalletError, type GuestWallet } from "@/lib/client/wallet/types";
import type { GuestNodeDto, LockPlanDto, LockResponse, TicketDto } from "@/lib/shared/api";

const HASH = "0x" + "cd".repeat(32);
const NODE = "02" + "11".repeat(32);

function plan(hash = HASH): LockPlanDto {
  return {
    holdId: "hold1",
    paymentHash: hash,
    invoice: "fibt1000sim",
    amountShannons: "10000000000",
    receiver: "host",
    sendPayment: { invoice: "fibt1000sim", tlc_expiry_limit: "0x1", max_fee_amount: "0x0" },
    tlcExpiryLimitMs: 1,
    finalExpiryDeltaMs: 1,
    expectedTlcExpiry: 1,
    expectedGuardAt: 1,
    hubPubkey: "02" + "ab".repeat(32),
    receiverPubkey: null,
  };
}

function node(over: Partial<GuestNodeDto> = {}): GuestNodeDto {
  return {
    id: "gn1",
    state: "funding",
    nodePubkey: NODE,
    ckbAddress: "ckt1qtest",
    giftShannons: "60000000000",
    fundingTxHash: null,
    fundedAt: null,
    channelId: null,
    readyAt: null,
    mockedFunding: true,
    ...over,
  };
}

interface Fakes {
  wallet: GuestWallet & { pay: ReturnType<typeof vi.fn>; dryRun: ReturnType<typeof vi.fn> };
  deps: HoldFlowDeps;
  storage: GuestStorage;
  calls: string[];
  payment: { status: PaymentStatus | null };
}

function setup(opts: { lock?: () => Promise<LockResponse>; nodes?: GuestNodeDto[]; testnet?: boolean; dryRunFailures?: number } = {}): Fakes {
  const storage = memoryStorage();
  const calls: string[] = [];
  const payment: { status: PaymentStatus | null } = { status: null };
  let dryFails = opts.dryRunFailures ?? 0;
  const wallet = {
    kind: "sim" as const,
    start: vi.fn(async () => ({ nodePubkey: NODE, ckbAddress: "ckt1qtest", credential: "sim" })),
    ensureChannel: vi.fn(async (onProgress: (p: { state: string; channelId: string | null }) => void) => {
      onProgress({ state: "AwaitingChannelReady", channelId: "0x" + "99".repeat(32) });
      return { channelId: "0x" + "99".repeat(32), outpoint: "0xop" };
    }),
    // The wallet's own channel (a restored wallet has none: see the lost-channel test).
    channelInfo: vi.fn(async () => ({ channelId: "0x" + "99".repeat(32), state: "ChannelReady", localBalance: 0n, offeredTlcBalance: 0n, pendingTlcs: 0, pendingHashes: [] as string[] })),
    dryRun: vi.fn(async () => {
      calls.push("dryRun");
      if (dryFails-- > 0) throw new WalletError("route_not_ready", "no path found");
    }),
    pay: vi.fn(async (p: LockPlanDto) => {
      calls.push("pay");
      payment.status = "Inflight";
      return { paymentHash: p.paymentHash };
    }),
    paymentStatus: vi.fn(async () => payment.status),
    onExpectedNetwork: vi.fn(async () => opts.testnet ?? true),
    acceptsInvoice: vi.fn((invoice: string) => invoice.toLowerCase().startsWith("fibt")),
    stop: vi.fn(async () => undefined),
  };
  const nodes = [...(opts.nodes ?? [node(), node({ state: "funded", fundingTxHash: "0x" + "77".repeat(32) })])];
  let t = 0;
  const deps: HoldFlowDeps = {
    api: {
      registerGuestNode: vi.fn(async () => {
        calls.push("register");
        return nodes.shift() ?? node({ state: "funded" });
      }),
      getGuestNode: vi.fn(async () => {
        calls.push("getNode");
        return nodes.shift() ?? node({ state: "funded" });
      }),
      reportChannel: vi.fn(async (_id: string, body: { state: string }) => {
        calls.push(`channel:${body.state}`);
        return null;
      }),
      lock: vi.fn(opts.lock ?? (async (): Promise<LockResponse> => ({ status: "ready", plan: plan(), reused: false }))),
      lockSent: vi.fn(async (): Promise<TicketDto | null> => {
        calls.push("lockSent");
        return null;
      }),
    },
    storage,
    startWallet: async () => ({ wallet, identity: await wallet.start() }),
    sign: async () => "sig".repeat(30),
    now: () => (t += 1000),
    sleep: async () => undefined,
  };
  return { wallet, deps, storage, calls, payment };
}

const ctx = { rsvpId: "r1", rsvpSecret: "secret", eventId: "e1", ticketId: "T1", walletKind: "sim" as const };

describe("HoldFlow", () => {
  it("runs wallet, funding, channel and lock in order, then waits in securing", async () => {
    const f = setup();
    const flow = new HoldFlow(ctx, f.deps);
    const phases: string[] = [];
    flow.subscribe((s) => phases.push(s.phase));
    await flow.start();
    expect(f.calls).toEqual(["register", "getNode", "channel:opening", "channel:ready", "dryRun", "pay", "lockSent"]);
    expect(flow.state.phase).toBe("securing");
    expect(flow.state.guestNode?.fundingTxHash).toBe("0x" + "77".repeat(32));
    expect(flow.state.channelState).toBe("ChannelReady");
    expect(new Set(phases)).toEqual(new Set(["idle", "wallet", "funding", "channel", "locking", "securing"]));
    expect(await f.storage.payments.get(HASH)).toMatchObject({ rsvpId: "r1", holdId: "hold1" });
    expect((await f.storage.wallets.get("sim"))?.guestNodeId).toBe("gn1");
  });

  it("skips funding and the channel report for a wallet that is already ready (second RSVP)", async () => {
    const f = setup({ nodes: [node({ state: "ready", channelId: "0x" + "99".repeat(32) })] });
    const flow = new HoldFlow(ctx, f.deps);
    await flow.start();
    expect(flow.state.reusedWallet).toBe(true);
    expect(f.calls).toEqual(["register", "dryRun", "pay", "lockSent"]);
  });

  it("reports a lost channel for a restored wallet and tells the guest the money is on its way back", async () => {
    const f = setup({ nodes: [node({ state: "ready", channelId: "0x" + "99".repeat(32) })] });
    (f.wallet.channelInfo as unknown as { mockResolvedValueOnce(v: unknown): void }).mockResolvedValueOnce({ channelId: null, state: "None", localBalance: 0n, offeredTlcBalance: 0n, pendingTlcs: 0, pendingHashes: [] });
    const flow = new HoldFlow(ctx, f.deps);
    await flow.start();
    expect(f.calls).toEqual(["register", "channel:lost"]);
    expect(flow.state.phase).toBe("error");
    expect(flow.state.error?.code).toBe("wallet_restored");
    expect(f.wallet.pay).not.toHaveBeenCalled();
  });

  it("waits for a restored wallet's money instead of setting up again", async () => {
    const f = setup({ nodes: [node({ state: "closed", recoveringSince: 1 })] });
    const flow = new HoldFlow(ctx, f.deps);
    await flow.start();
    expect(flow.state.error?.code).toBe("recovery_waiting");
    expect(f.calls).toEqual(["register"]);
  });

  it("never pays an invoice this browser already sent; it re-reports instead", async () => {
    const f = setup();
    await f.storage.payments.put({ paymentHash: HASH, rsvpId: "r1", holdId: "hold1", amountShannons: "1", nodePubkey: NODE, sentAt: 5 });
    f.payment.status = "Inflight";
    const flow = new HoldFlow(ctx, f.deps);
    await flow.start();
    expect(f.wallet.pay).not.toHaveBeenCalled();
    expect(f.calls).toContain("lockSent");
    expect(flow.state.phase).toBe("securing");
    expect(flow.state.sentAt).toBe(5);
  });

  it("pays a marked invoice only when the node has no record of it", async () => {
    const f = setup();
    await f.storage.payments.put({ paymentHash: HASH, rsvpId: "r1", holdId: "hold1", amountShannons: "1", nodePubkey: NODE, sentAt: 5 });
    f.payment.status = null;
    await new HoldFlow(ctx, f.deps).start();
    expect(f.wallet.pay).toHaveBeenCalledTimes(1);
  });

  it("never pays a failed invoice again; asks the server to abandon it for a fresh hash", async () => {
    const f = setup();
    await f.storage.payments.put({ paymentHash: HASH, rsvpId: "r1", holdId: "hold1", amountShannons: "1", nodePubkey: NODE, sentAt: 5 });
    f.payment.status = "Failed";
    const flow = new HoldFlow(ctx, f.deps);
    await flow.start();
    expect(f.wallet.pay).not.toHaveBeenCalled();
    // The server is asked to abandon that hash and issue a fresh one; this stub keeps returning
    // the same hash, so after two re-locks the flow stops without ever paying it.
    expect(f.deps.api.lock).toHaveBeenCalledWith("r1", expect.any(String), HASH);
    expect(flow.state.error).toMatchObject({ code: "payment_failed", phase: "locking" });
  });

  it("keeps the marker and abandons a payment the node recorded as Failed", async () => {
    const f = setup();
    f.wallet.pay.mockImplementationOnce(async () => {
      f.payment.status = "Failed";
      throw new WalletError("payment_failed", "The payment failed before it reached the host");
    });
    const flow = new HoldFlow(ctx, f.deps);
    await flow.start();
    expect(await f.storage.payments.get(HASH)).toBeDefined();
    expect(f.wallet.pay).toHaveBeenCalledTimes(1);
    expect(f.deps.api.lock).toHaveBeenCalledWith("r1", expect.any(String), HASH);
    expect(flow.state.error?.code).toBe("payment_failed");
  });

  it("waits instead of paying when the server says a payment is already on its way", async () => {
    const f = setup({ lock: async () => ({ status: "awaiting", holdId: "hold1", paymentHash: HASH }) });
    const flow = new HoldFlow(ctx, f.deps);
    await flow.start();
    expect(f.wallet.pay).not.toHaveBeenCalled();
    expect(flow.state).toMatchObject({ phase: "securing", paymentHash: HASH });
  });

  it("retries the dry run until the channel can pay", async () => {
    const f = setup({ dryRunFailures: 2 });
    await new HoldFlow(ctx, f.deps).start();
    expect(f.calls.filter((c) => c === "dryRun")).toHaveLength(3);
    expect(f.wallet.pay).toHaveBeenCalledTimes(1);
  });

  it("drops the sent marker when send_payment never reached the node", async () => {
    const f = setup();
    f.wallet.pay.mockImplementationOnce(async () => {
      throw new Error("no path found");
    });
    const flow = new HoldFlow(ctx, f.deps);
    await flow.start();
    expect(flow.state.error?.code).toBe("payment_failed");
    expect(await f.storage.payments.get(HASH)).toBeUndefined();
  });

  it("blocks the lock on a wallet that is not on testnet", async () => {
    const f = setup({ testnet: false });
    const flow = new HoldFlow(ctx, f.deps);
    await flow.start();
    expect(flow.state.error?.code).toBe("wrong_network");
    expect(f.deps.api.lock).not.toHaveBeenCalled();
  });

  it("shows 'setup is busy' for a 503 from the server", async () => {
    const f = setup();
    (f.deps.api.registerGuestNode as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new ApiClientError(503, "setup_busy", "Setup is busy"));
    const flow = new HoldFlow(ctx, f.deps);
    await flow.start();
    expect(flow.state.error).toMatchObject({ code: "setup_busy", phase: "funding" });
  });

  it("moves to held from the ticket stream and reports the lock funnel step", async () => {
    const f = setup();
    const onFunnel = vi.fn();
    const flow = new HoldFlow(ctx, { ...f.deps, onFunnel });
    await flow.start();
    flow.onTicket({ status: "held", hold: { paymentHash: HASH, invoiceStatus: "Received", amountShannons: "1" } } as TicketDto);
    expect(flow.state).toMatchObject({ phase: "held", invoiceStatus: "Received" });
    expect(onFunnel.mock.calls.map((c) => c[0])).toEqual(["setup_done", "lock_done"]);
  });

  it("joins a running flow instead of starting a second one", async () => {
    const f = setup();
    const flow = new HoldFlow(ctx, f.deps);
    await Promise.all([flow.start(), flow.start()]);
    expect(f.wallet.start).toHaveBeenCalledTimes(1);
  });
});

describe("release watch", () => {
  it("times the release from the stream push to get_payment Failed", async () => {
    let now = 1000;
    const statuses: (PaymentStatus | null)[] = ["Inflight", "Inflight", "Failed"];
    const r = await watchRelease(HASH, {
      paymentStatus: async () => statuses.shift() ?? "Failed",
      balance: async () => ({ local: 400n, held: 0n }),
      now: () => now,
      sleep: async (ms) => void (now += ms),
    }, { startedAt: 990 });
    expect(r).toEqual({ outcome: "released", latencyMs: 510, after: { local: 400n, held: 0n } });
  });

  it("gives up after the window and reports a settled hold as kept", async () => {
    let now = 0;
    const deps = { balance: async () => null, now: () => now, sleep: async (ms: number) => void (now += ms) };
    expect((await watchRelease(HASH, { ...deps, paymentStatus: async () => "Inflight" })).outcome).toBe("timeout");
    expect((await watchRelease(HASH, { ...deps, paymentStatus: async () => "Success" })).outcome).toBe("kept");
  });
});

describe("sleep", () => {
  it("rejects at once on an already-aborted signal, and on abort while waiting", async () => {
    const done = new AbortController();
    done.abort(new Error("timed out"));
    await expect(sleep(10_000, done.signal)).rejects.toThrow("timed out");
    const later = new AbortController();
    const p = sleep(10_000, later.signal);
    later.abort(new Error("stop"));
    await expect(p).rejects.toThrow("stop");
    await expect(sleep(1)).resolves.toBeUndefined();
  });
});
