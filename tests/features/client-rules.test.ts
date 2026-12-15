// Guest and host copy for the four features: quorum progress, the doors rule, the guests line,
// the form's optional rules and the door scanner's late card.
import { describe, expect, it } from "vitest";
import { describeScan } from "@/components/host/door-logic";
import { defaultEventForm, eventToForm, validateEventForm, type EventFormState } from "@/components/host/event-form-model";
import { utcToWallTime } from "@/components/host/time";
import { doorsRule, guestsLine, quorumView } from "@/lib/client/event-rules";
import { statusView } from "@/lib/client/ticket-status";
import type { HostEventDto, QuorumDto } from "@/lib/shared/api";

const DECIDE = Date.parse("2026-12-15T18:00:00Z"); // Tue 15 Dec

describe("quorum copy", () => {
  const q = (over: Partial<QuorumDto> = {}): QuorumDto => ({ min: 10, decideAt: DECIDE, held: 7, metAt: null, failedAt: null, ...over });

  it("shows progress and the rule while open", () => {
    const v = quorumView(q(), "UTC");
    expect(v).toMatchObject({ phase: "pending", progress: "7 of 10 seats needed by Tue 15 Dec, 18:00", ratio: 0.7 });
    expect(v.rule).toBe("The event goes ahead only if 10 seats are held by Tue 15 Dec, 18:00 UTC. If not, it is cancelled and every hold is released. Nothing moves.");
    expect(quorumView(q({ min: 1, held: 0 }), "UTC").progress).toBe("0 of 1 seat needed by Tue 15 Dec, 18:00");
    expect(quorumView(q(), "Asia/Tokyo").progress).toBe("7 of 10 seats needed by Wed 16 Dec, 03:00");
  });

  it("says confirmed once met, and cancelled once failed", () => {
    expect(quorumView(q({ metAt: DECIDE - 1, held: 10 }), "UTC")).toMatchObject({ phase: "met", progress: "Minimum of 10 seats reached", ratio: 1 });
    expect(quorumView(q({ failedAt: DECIDE }), "UTC")).toMatchObject({ phase: "failed", progress: "Did not reach 10 seats by Tue 15 Dec, 18:00" });
  });

  it("the ticket of a cancelled event names the minimum", () => {
    const base = { waitlistPosition: null, lateRelease: false };
    const held = { holdId: "h", paymentHash: "0x", state: "cancelled", amountShannons: "1", receiver: "host" as const, invoiceStatus: null, invoiceStatusAt: null, statusSource: "", tlcExpiry: null, guardAt: null, receivedAt: 1, resolvedAt: 2, cancelReason: "quorum_not_met", releaseLatencyMs: null };
    expect(statusView({ ...base, status: "event_cancelled", hold: held, quorum: q({ failedAt: DECIDE }) })).toMatchObject({
      headline: "This event did not reach 10 seats",
      body: "Your hold was released. Nothing moved.",
    });
    expect(statusView({ ...base, status: "event_cancelled", hold: held, quorum: null }).headline).toBe("Event cancelled");
    expect(statusView({ ...base, status: "admitted_late", hold: { ...held, state: "held" } })).toMatchObject({ tone: "kept", chip: "Admitted late" });
    expect(statusView({ ...base, status: "admitted_late", hold: { ...held, state: "settled" } }).headline).toBe("Admitted late. Your hold was kept");
  });
});

describe("doors and guests lines", () => {
  it("states the doors rule, or nothing when off", () => {
    expect(doorsRule(Date.parse("2026-12-16T18:30:00Z"), "UTC")).toBe("Doors close at Wed 16 Dec, 18:30 UTC. Arrive later and you are still let in, but the host keeps your hold.");
    expect(doorsRule(null, "UTC")).toBeNull();
  });

  it("lists first names and counts the rest", () => {
    expect(guestsLine({ names: [], others: 9 })).toBeNull();
    expect(guestsLine({ names: ["Ada"], others: 0 })).toBe("Ada holds a seat");
    expect(guestsLine({ names: ["Ada", "Grace"], others: 0 })).toBe("Ada and Grace hold a seat");
    expect(guestsLine({ names: ["Ada"], others: 1 })).toBe("Ada and 1 other hold a seat");
    expect(guestsLine({ names: ["Ada", "Grace"], others: 9 })).toBe("Ada, Grace and 9 others hold a seat");
    expect(guestsLine({ names: ["Ada", "Grace", "Lin"], others: 0 })).toBe("Ada, Grace and Lin hold a seat");
  });
});

describe("event form: optional rules", () => {
  const NOW = Date.parse("2026-12-14T10:00:00Z");
  const valid = (over: Partial<EventFormState> = {}): EventFormState => ({ ...defaultEventForm(NOW, "Europe/Berlin"), title: "Meetup", place: "iHub", ...over });

  it("is off by default and sends nulls", () => {
    const r = validateEventForm(valid(), { now: NOW, requireFutureStart: true });
    expect(r.errors).toEqual({});
    expect(r.input).toMatchObject({ quorumMin: null, quorumDecideAt: null, doorsCloseAt: null });
  });

  it("validates the minimum and its decision time", () => {
    const f = valid({ quorumOn: true, quorumMin: "5" });
    const r = validateEventForm(f, { now: NOW, requireFutureStart: true });
    expect(r.errors).toEqual({});
    expect(r.input?.quorumMin).toBe(5);
    expect(utcToWallTime(r.input!.quorumDecideAt!, "Europe/Berlin")).toBe(f.releaseCutoff);
    expect(validateEventForm(valid({ quorumOn: true, quorumMin: "31" }), { now: NOW, requireFutureStart: true }).errors.quorumMin).toBe("The minimum cannot be more than the seats.");
    expect(validateEventForm(valid({ quorumOn: true, quorumMin: "0" }), { now: NOW, requireFutureStart: true }).errors.quorumMin).toMatch(/at least 1/);
    expect(validateEventForm(valid({ quorumOn: true, quorumMin: "3", quorumDecide: valid().start }), { now: NOW, requireFutureStart: true }).errors.quorumDecide).toBe("Decide before the event starts.");
    expect(validateEventForm(valid({ quorumOn: true, quorumMin: "3", quorumDecide: "2026-12-14T09:00" }), { now: NOW, requireFutureStart: true }).errors.quorumDecide).toBe(
      "This time has already passed.",
    );
    expect(validateEventForm(valid({ quorumOn: true, quorumMin: "3", holdProfile: "judge_sandbox" }), { now: NOW, requireFutureStart: true }).errors.quorumMin).toMatch(/standard profile/);
  });

  it("validates the doors time between the start and the end", () => {
    const f = valid({ doorsOn: true });
    const r = validateEventForm(f, { now: NOW, requireFutureStart: true });
    expect(r.errors).toEqual({});
    expect(r.input!.doorsCloseAt! - r.input!.startsAt).toBe(30 * 60_000);
    expect(validateEventForm(valid({ doorsOn: true, doorsClose: valid().end }), { now: NOW, requireFutureStart: true }).errors.doorsClose).toBe("Pick a time between the start and the end.");
  });

  it("reads the rules back from a saved event", () => {
    const ev = { title: "x", timezone: "UTC", startsAt: DECIDE + 3_600_000, endsAt: DECIDE + 7_200_000, releaseCutoffAt: DECIDE - 3_600_000, quorum: { min: 4, decideAt: DECIDE, held: 0, metAt: null, failedAt: null }, doorsCloseAt: DECIDE + 4_000_000 } as unknown as HostEventDto;
    expect(eventToForm({ ...ev, kind: "in_person", bondShannons: "100", capacity: 10, graceMinutes: 60, holdProfile: "standard" } as HostEventDto)).toMatchObject({
      quorumOn: true,
      quorumMin: "4",
      quorumDecide: "2026-12-15T18:00",
      doorsOn: true,
    });
  });
});

describe("door card", () => {
  it("tells the door to let a late guest in and that the hold is kept", () => {
    expect(describeScan({ result: "admitted_late", name: "Ada", ticketId: "T1", at: DECIDE, holdKept: true }, "UTC")).toMatchObject({
      tone: "warn",
      title: "Admitted late: hold kept",
      detail: "Arrived after the doors closed. Let them in; the hold is kept, per the host's rule.",
    });
    expect(describeScan({ result: "duplicate", name: "Ada", ticketId: "T1", at: DECIDE, byDoor: "Main door", late: true }, "UTC").title).toBe("Already admitted late at 18:00 by Main door");
  });
});
