// The guest's setup-and-lock flow for the event rules: a trusted guest skips the bond (proved with
// an earlier ticket key of the same wallet), and a partial-forfeit bond is paid as two parts, in
// order, never paying a part twice.
import { describe, expect, it, vi } from "vitest";
import { ApiClientError } from "@/lib/client/api";
import type { PaymentStatus } from "@/lib/client/channels";
import { HoldFlow, type HoldFlowDeps } from "@/lib/client/hold-flow";
import { memoryStorage, type GuestStorage } from "@/lib/client/ticket-store";
import type { GuestWallet } from "@/lib/client/wallet/types";
import type { GuestNodeDto, LockPlanDto, LockResponse, TicketDto } from "@/lib/shared/api";
import { WAIVED_QR_HASH, waiverProofMessage } from "@/lib/shared/bond";
import { ticketTokenMessage } from "@/lib/shared/signing";

const NODE = "02" + "11".repeat(32);
const SHARE = "0x" + "aa".repeat(32);
const REST = "0x" + "bb".repeat(32);

function plan(hash: string, part: "share" | "rest" | "whole", partIndex: number, partCount: number): LockPlanDto {
  return {
    holdId: `hold-${part}`,
    paymentHash: hash,
    invoice: `fibt-${part}`,
    amountShannons: part === "share" ? "500000000" : "500000000",
    receiver: "host",
    sendPayment: { invoice: `fibt-${part}`, tlc_expiry_limit: "0x1", max_fee_amount: "0x0" },
    tlcExpiryLimitMs: 1,
    finalExpiryDeltaMs: 1,
    expectedTlcExpiry: 1,
    expectedGuardAt: 1,
    hubPubkey: "02" + "ab".repeat(32),
    receiverPubkey: null,
    part,
    partIndex,
    partCount,
  };
}

const readyNode: GuestNodeDto = {
  id: "gn1",
  state: "ready",
  nodePubkey: NODE,
  ckbAddress: "ckt1qtest",
  giftShannons: "0",
  fundingTxHash: null,
  fundedAt: 1,
  channelId: "0x" + "99".repeat(32),
  readyAt: 1,
  mockedFunding: true,
};

interface Fakes {
  deps: HoldFlowDeps;
  storage: GuestStorage;
  calls: string[];
  paid: string[];
  signed: string[];
  payment: Map<string, PaymentStatus>;
}

function setup(o: { locks?: LockResponse[]; waive?: (body: unknown) => Promise<TicketDto> } = {}): Fakes {
  const storage = memoryStorage();
  const calls: string[] = [];
  const paid: string[] = [];
  const signed: string[] = [];
  const payment = new Map<string, PaymentStatus>();
  const locks = [...(o.locks ?? [])];
  const wallet = {
    kind: "sim" as const,
    start: vi.fn(async () => ({ nodePubkey: NODE, ckbAddress: "ckt1qtest", credential: "sim" })),
    ensureChannel: vi.fn(async () => ({ channelId: "0x" + "99".repeat(32), outpoint: "0xop" })),
    channelInfo: vi.fn(async () => ({ channelId: "0x" + "99".repeat(32), state: "ChannelReady", localBalance: 0n, offeredTlcBalance: 0n, pendingTlcs: 0, pendingHashes: [] as string[] })),
    dryRun: vi.fn(async () => undefined),
    pay: vi.fn(async (p: LockPlanDto) => {
      calls.push(`pay:${p.part}`);
      paid.push(p.paymentHash);
      payment.set(p.paymentHash, "Inflight");
      return { paymentHash: p.paymentHash };
    }),
    paymentStatus: vi.fn(async (h: string) => payment.get(h) ?? null),
    isTestnet: vi.fn(async () => true),
    onExpectedNetwork: vi.fn(async () => true),
    acceptsInvoice: vi.fn(() => true),
    stop: vi.fn(async () => undefined),
  } as unknown as GuestWallet;
  const deps: HoldFlowDeps = {
    api: {
      registerGuestNode: vi.fn(async () => {
        calls.push("register");
        return readyNode;
      }),
      getGuestNode: vi.fn(async () => readyNode),
      reportChannel: vi.fn(async () => null as never),
      lock: vi.fn(async (): Promise<LockResponse> => {
        calls.push("lock");
        const next = locks.shift();
        if (!next) throw new Error("no more lock responses");
        return next;
      }),
      lockSent: vi.fn(async (_id: string, body: { paymentHash: string }): Promise<TicketDto | null> => {
        calls.push(`lockSent:${body.paymentHash === SHARE ? "share" : body.paymentHash === REST ? "rest" : "whole"}`);
        return null;
      }),
      ...(o.waive
        ? {
            waiveBond: vi.fn(async (_id: string, body: unknown) => {
              calls.push("waive");
              return o.waive!(body);
            }),
          }
        : {}),
    },
    storage,
    startWallet: async () => ({ wallet, identity: { nodePubkey: NODE, ckbAddress: "ckt1qtest", credential: "sim" } }),
    sign: async (m: string) => {
      signed.push(m);
      return "s".repeat(86);
    },
    signWith: async (_k: CryptoKeyPair, m: string) => {
      signed.push(m);
      return "p".repeat(86);
    },
    now: () => 1000,
    sleep: async () => undefined,
  };
  return { deps, storage, calls, paid, signed, payment };
}

const ctx = { rsvpId: "r2", rsvpSecret: "secret", eventId: "e1", ticketId: "T2", walletKind: "sim" as const };

async function withPriorTicket(f: Fakes): Promise<void> {
  await f.storage.tickets.put({
    rsvpId: "r1",
    eventSlug: "old",
    eventId: "e0",
    ticketId: "T1",
    rsvpSecret: "old-secret",
    ticketKey: {} as CryptoKeyPair,
    ticketPubkey: "pk",
    nodePubkey: NODE,
    createdAt: 1,
  });
}

describe("HoldFlow: trusted guests", () => {
  it("skips funding, channel and lock when the server waives the bond", async () => {
    const f = setup({ waive: async () => ({ bondWaived: true }) as TicketDto });
    await withPriorTicket(f);
    const flow = new HoldFlow({ ...ctx, trustedWaiver: true }, f.deps);
    await flow.start();
    expect(flow.state.phase).toBe("waived");
    expect(f.calls).toEqual(["register", "waive"]);
    expect(f.signed).toContain(waiverProofMessage({ rsvpId: "r2", priorRsvpId: "r1" }));
    expect(f.signed).toContain(ticketTokenMessage({ eventId: "e1", ticketId: "T2", paymentHash: WAIVED_QR_HASH }));
    // A finished flow does not start again.
    await flow.start();
    expect(f.calls).toEqual(["register", "waive"]);
  });

  it("falls back to the normal bond when the record is not enough", async () => {
    const f = setup({
      waive: async () => {
        throw new ApiClientError(403, "not_trusted", "no");
      },
      locks: [{ status: "ready", plan: plan(SHARE, "whole", 0, 1), reused: false }],
    });
    await withPriorTicket(f);
    const flow = new HoldFlow({ ...ctx, trustedWaiver: true }, f.deps);
    await flow.start();
    expect(f.calls).toEqual(["register", "waive", "lock", "pay:whole", "lockSent:share"]);
    expect(flow.state.phase).toBe("securing");
  });

  it("does not ask for a waiver without an earlier ticket of this wallet, or when the event has none", async () => {
    const f = setup({ waive: async () => ({ bondWaived: true }) as TicketDto, locks: [{ status: "ready", plan: plan(SHARE, "whole", 0, 1), reused: false }] });
    await new HoldFlow({ ...ctx, trustedWaiver: true }, f.deps).start();
    expect(f.calls).not.toContain("waive");
    const g = setup({ waive: async () => ({ bondWaived: true }) as TicketDto, locks: [{ status: "ready", plan: plan(SHARE, "whole", 0, 1), reused: false }] });
    await withPriorTicket(g);
    await new HoldFlow(ctx, g.deps).start();
    expect(g.calls).not.toContain("waive");
  });
});

describe("HoldFlow: partial-forfeit bond in two parts", () => {
  it("pays the share, reports it, then pays the rest, in order", async () => {
    const f = setup({
      locks: [
        { status: "ready", plan: plan(SHARE, "share", 0, 2), reused: false },
        { status: "ready", plan: plan(REST, "rest", 1, 2), reused: false },
      ],
    });
    const flow = new HoldFlow(ctx, f.deps);
    await flow.start();
    expect(f.calls).toEqual(["register", "lock", "pay:share", "lockSent:share", "lock", "pay:rest", "lockSent:rest"]);
    expect(flow.state.phase).toBe("securing");
    expect(f.paid).toEqual([SHARE, REST]);
  });

  it("after a reload with the share already sent, never pays it again and goes on to the rest", async () => {
    const f = setup({
      locks: [
        { status: "ready", plan: plan(SHARE, "share", 0, 2), reused: true },
        { status: "ready", plan: plan(REST, "rest", 1, 2), reused: false },
      ],
    });
    await f.storage.payments.put({ paymentHash: SHARE, rsvpId: "r2", holdId: "hold-share", amountShannons: "1", nodePubkey: NODE, sentAt: 5 });
    f.payment.set(SHARE, "Inflight");
    await new HoldFlow(ctx, f.deps).start();
    expect(f.paid).toEqual([REST]);
    expect(f.calls).toEqual(["register", "lock", "lockSent:share", "lock", "pay:rest", "lockSent:rest"]);
  });

  it("stops at awaiting once every part is sent", async () => {
    const f = setup({ locks: [{ status: "awaiting", holdId: "hold-rest", paymentHash: REST }] });
    const flow = new HoldFlow(ctx, f.deps);
    await flow.start();
    expect(f.paid).toEqual([]);
    expect(flow.state).toMatchObject({ phase: "securing", paymentHash: REST });
  });
});
