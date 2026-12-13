// Pure guest-side logic: time formatting, capacity maths, status copy, Fiber result parsing.
import { describe, expect, it } from "vitest";
import { holdsThatFit, nextWaitlistPosition, seatCounter } from "@/lib/client/capacity";
import { channelStateLabel, isNotFoundError, normalizeOutpoint, parseChannels, parsePaymentStatus, pickChannel } from "@/lib/client/channels";
import { b64uToBytes, bytesToB64u, bytesToHex } from "@/lib/client/encoding";
import { securingStage } from "@/lib/client/hold-flow";
import { ALL_TICKET_STATUSES, holdIsLive, isFinal, statusView } from "@/lib/client/ticket-status";
import { describeEventTime, formatCountdown, formatDayTimeZone } from "@/lib/client/time";
import type { HoldDto, TicketDto } from "@/lib/shared/api";
import { earlyReservationCopy, waitingForLockWindow } from "@/components/guest/lock-window";
import { problemCopy } from "@/components/guest/GuestProblem";

const CKB = 100_000_000n;

describe("event time", () => {
  // Wed 16 Dec 2026, 13:00-15:00 UTC.
  const startsAt = Date.UTC(2026, 11, 16, 13, 0);
  const endsAt = Date.UTC(2026, 11, 16, 15, 0);

  it("shows the viewer's time and zone first and the host's zone in brackets", () => {
    const t = describeEventTime({ startsAt, endsAt, hostZone: "UTC", viewerZone: "Africa/Nairobi" });
    expect(t.viewer).toBe("Wed 16 Dec, 16:00 - 18:00 GMT+3");
    expect(t.host).toBe("(13:00 - 15:00 UTC)");
  });

  it("omits the host zone when viewer and host share it", () => {
    const t = describeEventTime({ startsAt, endsAt, hostZone: "Europe/London", viewerZone: "UTC" });
    expect(t.host).toBeNull();
    expect(t.viewer).toBe("Wed 16 Dec, 13:00 - 15:00 UTC");
  });

  it("names the host's day when it differs from the viewer's", () => {
    const late = Date.UTC(2026, 11, 16, 23, 0);
    const t = describeEventTime({ startsAt: late, endsAt: late + 3_600_000, hostZone: "UTC", viewerZone: "Asia/Tokyo" });
    expect(t.viewer).toBe("Thu 17 Dec, 08:00 - 09:00 GMT+9");
    expect(t.host).toBe("(Wed 16 Dec, 23:00 to Thu 17 Dec, 00:00 UTC)");
  });

  it("names both host days for an event that crosses midnight in the host's zone", () => {
    const start = Date.UTC(2026, 11, 12, 23, 0);
    const t = describeEventTime({ startsAt: start, endsAt: start + 23 * 3_600_000, hostZone: "UTC", viewerZone: "Africa/Nairobi" });
    expect(t.host).toBe("(Sat 12 Dec, 23:00 to Sun 13 Dec, 22:00 UTC)");
  });

  it("spells out ranges that cross midnight in the viewer's zone", () => {
    const t = describeEventTime({ startsAt: Date.UTC(2026, 11, 16, 22, 0), endsAt: Date.UTC(2026, 11, 17, 1, 0), hostZone: "UTC", viewerZone: "UTC" });
    expect(t.viewer).toBe("Wed 16 Dec, 22:00 to Thu 17 Dec, 01:00 UTC");
  });

  it("formats a cutoff with its zone", () => {
    expect(formatDayTimeZone(startsAt, "UTC")).toBe("Wed 16 Dec, 13:00 UTC");
  });

  it("counts down with hours for the 2-hour claim window", () => {
    expect(formatCountdown(2 * 3_600_000)).toBe("2:00:00");
    expect(formatCountdown(3_599_000)).toBe("59:59");
    expect(formatCountdown(-5)).toBe("0:00");
  });

});

describe("lock window", () => {
  const opensAt = Date.UTC(2026, 11, 18, 5, 0);
  const ev = { lockWindowOpensAt: opensAt, trustedWaiver: null };

  it("waits only for a reservation still to be held while the window is closed", () => {
    expect(waitingForLockWindow({ status: "needs_setup" }, ev, opensAt - 1)).toBe(true);
    expect(waitingForLockWindow({ status: "needs_setup" }, ev, opensAt)).toBe(false);
    // A hold kept through an event move, or one already on its way, is never hidden.
    expect(waitingForLockWindow({ status: "held" }, ev, opensAt - 1)).toBe(false);
    expect(waitingForLockWindow({ status: "securing" }, ev, opensAt - 1)).toBe(false);
    expect(waitingForLockWindow({ status: "waitlisted" }, ev, opensAt - 1)).toBe(false);
  });

  it("lets trusted-waiver events run the hold page early: the waiver needs no lock", () => {
    expect(waitingForLockWindow({ status: "needs_setup" }, { lockWindowOpensAt: opensAt, trustedWaiver: { minCheckins: 2 } }, opensAt - 1)).toBe(false);
  });

  it("says when holds open, in the viewer's zone, and mentions email only when it is delivered", () => {
    const copy = earlyReservationCopy({ opensAt, tz: "Africa/Nairobi", amount: "100 CKB", request: false, emailLive: false });
    expect(copy.headline).toBe("Your seat is reserved");
    expect(copy.body).toContain("Holds open Fri 18 Dec, 08:00 GMT+3, 72 hours before the start.");
    expect(copy.body).not.toContain("email");
    expect(earlyReservationCopy({ opensAt, tz: "UTC", amount: "100 CKB", request: false, emailLive: true }).body).toContain("We email you when holds open.");
    const request = earlyReservationCopy({ opensAt, tz: "UTC", amount: "100 CKB", request: true, emailLive: true });
    expect(request.body).toContain("with your request");
    expect(request.body).not.toContain("email");
  });

  it("keeps the full outside_lock_window copy instead of the server's shorter message", () => {
    const body = problemCopy("outside_lock_window", "Holds open 72 hours before the start").body;
    expect(body).toBe("Holds open 72 hours before the start. Your seat stays reserved; come back to your ticket then to hold it.");
    expect(problemCopy("outside_lock_window", "Holds open 72 hours before the start", opensAt).body).toContain("Holds open ");
  });
});

describe("capacity", () => {
  it("shows the seat counter", () => {
    expect(seatCounter({ capacity: 12, seatsHeld: 9 })).toEqual({ label: "9 of 12 seats held", full: false, left: 3, ratio: 0.75 });
    expect(seatCounter({ capacity: 12, seatsHeld: 12 }).full).toBe(true);
    expect(seatCounter({ capacity: 1, seatsHeld: 0 }).label).toBe("0 of 1 seat held");
    // Over-full (a race) never shows more held than seats.
    expect(seatCounter({ capacity: 2, seatsHeld: 3 })).toMatchObject({ label: "2 of 2 seats held", full: true, left: 0 });
  });

  it("gives the next waitlist position", () => {
    expect(nextWaitlistPosition({ waitlistCount: 0 })).toBe(1);
    expect(nextWaitlistPosition({ waitlistCount: 4 })).toBe(5);
  });

  it("counts how many more holds fit in the channel", () => {
    expect(holdsThatFit({ localBalance: 400n * CKB, bond: 100n * CKB })).toBe(4);
    expect(holdsThatFit({ localBalance: 300n * CKB, bond: 100n * CKB })).toBe(3);
    expect(holdsThatFit({ localBalance: 399n * CKB, bond: 100n * CKB })).toBe(3);
    expect(holdsThatFit({ localBalance: 500n * CKB, bond: 100n * CKB, reserve: 100n * CKB })).toBe(4);
    expect(holdsThatFit({ localBalance: 50n * CKB, bond: 100n * CKB })).toBe(0);
    expect(holdsThatFit({ localBalance: 50n * CKB, bond: 0n })).toBe(0);
  });
});

function hold(over: Partial<HoldDto> = {}): HoldDto {
  return {
    holdId: "h1",
    paymentHash: "0x" + "ab".repeat(32),
    state: "held",
    amountShannons: String(100n * CKB),
    receiver: "host",
    invoiceStatus: "Received",
    invoiceStatusAt: 1,
    statusSource: "get_invoice on host node",
    tlcExpiry: null,
    guardAt: null,
    receivedAt: 1,
    resolvedAt: null,
    cancelReason: null,
    releaseLatencyMs: null,
    ...over,
  };
}

describe("ticket status", () => {
  const base: Pick<TicketDto, "status" | "hold" | "waitlistPosition" | "lateRelease"> = { status: "held", hold: hold(), waitlistPosition: null, lateRelease: false };

  it("maps every status to a chip, headline and body", () => {
    for (const status of ALL_TICKET_STATUSES) {
      const v = statusView({ ...base, status });
      expect(v.chip.length).toBeGreaterThan(0);
      expect(v.headline.length).toBeGreaterThan(0);
      expect(v.body.length).toBeGreaterThan(0);
      // Plain words only on guest screens.
      expect(`${v.chip} ${v.headline} ${v.body}`).not.toMatch(/stake|bet\b|pool|token|\u2014|\bfirst\b/i);
    }
  });

  it("uses the agreed colours and words", () => {
    expect(statusView({ ...base, status: "held" })).toMatchObject({ tone: "held", chip: "Held" });
    expect(statusView({ ...base, status: "checked_in" })).toMatchObject({ tone: "released", chip: "Released" });
    expect(statusView({ ...base, status: "kept" })).toMatchObject({ tone: "kept", chip: "Kept by host", headline: "Kept by host: no check-in" });
    expect(statusView({ ...base, status: "returned" })).toMatchObject({ tone: "returned", chip: "Returned automatically" });
    expect(statusView({ ...base, status: "event_cancelled" })).toMatchObject({ tone: "neutral", chip: "Event cancelled" });
    expect(statusView({ ...base, status: "released_late" }).headline).toBe("Released late: your hold will be kept unless the host waives it");
    expect(statusView({ ...base, status: "waitlisted", waitlistPosition: 3 }).chip).toBe("Waitlist #3");
    expect(statusView({ ...base, status: "held" }).body).toContain("100 CKB");
  });

  it("explains why a hold came back", () => {
    expect(statusView({ ...base, status: "returned", hold: hold({ cancelReason: "judge_sandbox" }) }).body).toContain("2 hours");
    expect(statusView({ ...base, status: "returned", hold: hold({ cancelReason: "no_checkins" }) }).body).toContain("No check-ins");
  });

  it("knows which statuses still have a live hold", () => {
    expect(holdIsLive("held")).toBe(true);
    expect(holdIsLive("released_late")).toBe(true);
    expect(holdIsLive("checked_in")).toBe(false);
    expect(isFinal("kept")).toBe(true);
    expect(isFinal("held")).toBe(false);
  });
});

describe("Fiber results", () => {
  const hub = "02" + "ab".repeat(32);
  const fnnChannel = {
    channel_id: "0x" + "11".repeat(32),
    is_public: false,
    channel_outpoint: "0x" + "ea".repeat(32) + "00000000",
    pubkey: hub,
    state: { state_name: "ChannelReady", state_flags: "" },
    local_balance: "0x9502f9000", // 400 CKB
    offered_tlc_balance: "0x2540be400", // 100 CKB
    remote_balance: "0x0",
    received_tlc_balance: "0x0",
    created_at: "0x10",
    enabled: true,
  };

  it("parses fnn's list_channels (object state, hex outpoint, no pending_tlcs)", () => {
    const [c] = parseChannels({ channels: [fnnChannel] });
    expect(c).toMatchObject({ state: "ChannelReady", outpoint: fnnChannel.channel_outpoint, localBalance: 400n * CKB, offeredTlcBalance: 100n * CKB, pendingTlcs: null });
  });

  it("parses the simulator's shape (object outpoint, pending_tlcs)", () => {
    const sim = {
      ...fnnChannel,
      state: "AwaitingChannelReady",
      channel_outpoint: { tx_hash: "0x" + "cd".repeat(32), index: "0x1" },
      pending_tlcs: [
        { id: "0x0", amount: "0x2540be400", payment_hash: "0x" + "ef".repeat(32), expiry: "0x3e8", status: { Outbound: "Committed" } },
        // Resolved TLCs linger as Remove* for a while; they no longer hold anything.
        { id: "0x1", amount: "0x2540be400", payment_hash: "0x" + "aa".repeat(32), expiry: "0x3e8", status: { Outbound: "RemoveAckConfirmed" } },
      ],
    };
    const [c] = parseChannels({ channels: [sim, { nope: true }] });
    expect(c?.state).toBe("AwaitingChannelReady");
    expect(c?.outpoint).toBe("0x" + "cd".repeat(32) + "01000000");
    expect(c?.pendingTlcs).toEqual([{ paymentHash: "0x" + "ef".repeat(32), amount: 100n * CKB, expiry: 1000, status: "Committed" }]);
  });

  it("prefers a ready channel, else the newest one opening, never a closed one", () => {
    const parse = (o: object) => parseChannels({ channels: [{ ...fnnChannel, ...o }] })[0]!;
    const ready = parse({ channel_id: "0x01", local_balance: "0x1" });
    const readyBig = parse({ channel_id: "0x02", local_balance: "0x2" });
    const opening = parse({ channel_id: "0x03", state: { state_name: "NegotiatingFunding" }, created_at: "0x20" });
    const closed = parse({ channel_id: "0x04", state: { state_name: "Closed" } });
    expect(pickChannel([ready, opening, readyBig, closed], hub)?.channelId).toBe("0x02");
    expect(pickChannel([opening, closed], hub)?.channelId).toBe("0x03");
    expect(pickChannel([closed], hub)).toBeNull();
    expect(pickChannel([ready], "03" + "00".repeat(32))).toBeNull();
  });

  it("keeps an outpoint string as is", () => {
    expect(normalizeOutpoint("0xabc")).toBe("0xabc");
    expect(normalizeOutpoint(null)).toBeNull();
  });

  it("reads payment statuses and not-found errors", () => {
    expect(parsePaymentStatus({ status: "Inflight" })).toBe("Inflight");
    expect(parsePaymentStatus("Failed")).toBe("Failed");
    expect(parsePaymentStatus({ status: "Weird" })).toBeNull();
    expect(isNotFoundError(new Error("Payment session not found: 0x12"))).toBe(true);
    expect(isNotFoundError(new Error("Peer not connected"))).toBe(false);
  });

  it("has a plain label for each channel state", () => {
    expect(channelStateLabel("AwaitingChannelReady")).toContain("confirm");
    expect(channelStateLabel("Whatever")).toBe("Opening");
  });
});

describe("encodings and securing stages", () => {
  it("round-trips base64url and hex", () => {
    const bytes = new Uint8Array([0, 1, 250, 251, 252, 253, 254, 255]);
    expect(Array.from(b64uToBytes(bytesToB64u(bytes)))).toEqual(Array.from(bytes));
    expect(bytesToB64u(new Uint8Array([251, 255]))).toBe("-_8");
    expect(bytesToHex(new Uint8Array([0, 15, 255]))).toBe("0x000fff");
    expect(() => b64uToBytes("not base64!")).toThrow();
  });

  it("shows 'still securing' after 60 s and 'try again' after 120 s", () => {
    expect(securingStage(null, 1_000_000)).toBe("sending");
    expect(securingStage(0, 59_999)).toBe("sending");
    expect(securingStage(0, 60_000)).toBe("still");
    expect(securingStage(0, 120_000)).toBe("try_again");
  });
});
