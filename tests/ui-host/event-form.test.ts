import { describe, expect, it } from "vitest";
import { applyPrefill, defaultEventForm, eventToForm, publishedPatch, shannonsToPlainCkb, validateEventForm, type EventFormState } from "@/components/host/event-form-model";
import type { HostEventDto } from "@/lib/shared/api";

const NOW = Date.parse("2026-12-13T10:00:00Z");

function valid(overrides: Partial<EventFormState> = {}): EventFormState {
  return {
    ...defaultEventForm(NOW, "Europe/Berlin"),
    title: "Fiber builders meetup",
    place: "Factory Berlin, Rheinsberger Str. 76",
    ...overrides,
  };
}

describe("defaultEventForm", () => {
  it("starts three days out at 18:00 in the host's zone with a 24 h cutoff", () => {
    const f = defaultEventForm(NOW, "Europe/Berlin");
    expect(f.start).toBe("2026-12-16T18:00");
    expect(f.end).toBe("2026-12-16T20:00");
    expect(f.releaseCutoff).toBe("2026-12-15T18:00");
    expect(f.graceMinutes).toBe("60");
    expect(f.bondCkb).toBe("100");
    expect(f.holdProfile).toBe("standard");
    expect(f.forfeitDestination).toBe("host");
  });
});

describe("validateEventForm", () => {
  it("maps a valid form to EventInput in UTC", () => {
    const r = validateEventForm(valid(), { now: NOW, requireFutureStart: true });
    expect(r.errors).toEqual({});
    expect(r.input).toMatchObject({
      title: "Fiber builders meetup",
      startsAt: Date.parse("2026-12-16T17:00:00Z"),
      endsAt: Date.parse("2026-12-16T19:00:00Z"),
      releaseCutoffAt: Date.parse("2026-12-15T17:00:00Z"),
      timezone: "Europe/Berlin",
      kind: "in_person",
      callLink: "",
      capacity: 30,
      bondCkb: 100,
      graceMinutes: 60,
      forfeitDestination: "host",
    });
  });

  it("explains each problem inline", () => {
    const r = validateEventForm(valid({ title: " ", end: "2026-12-16T17:00", releaseCutoff: "2026-12-17T10:00", capacity: "0", bondCkb: "abc", graceMinutes: "5", place: "" }), {
      now: NOW,
      requireFutureStart: true,
    });
    expect(r.input).toBeNull();
    expect(r.errors.title).toMatch(/title/);
    expect(r.errors.end).toBe("The event must end after it starts.");
    expect(r.errors.releaseCutoff).toMatch(/at or before the start/);
    expect(r.errors.capacity).toMatch(/at least 1/);
    expect(r.errors.bondCkb).toMatch(/for example 100/);
    expect(r.errors.graceMinutes).toMatch(/15 to 1440/);
    expect(r.errors.place).toMatch(/address/);
  });

  it("caps events at 24 hours and refuses past starts", () => {
    expect(validateEventForm(valid({ end: "2026-12-17T19:00" }), { now: NOW, requireFutureStart: true }).errors.end).toBe("Events can last up to 24 hours.");
    expect(validateEventForm(valid({ start: "2026-12-12T18:00", end: "2026-12-12T20:00", releaseCutoff: "2026-12-12T10:00" }), { now: NOW, requireFutureStart: true }).errors.start).toMatch(
      /already passed/,
    );
  });

  it("keeps the hold at or below the cost per head and the channel size", () => {
    expect(validateEventForm(valid({ costPerHeadCkb: "80", bondCkb: "100" }), { now: NOW, requireFutureStart: true }).errors.bondCkb).toMatch(/cost per head \(80 CKB\)/);
    expect(validateEventForm(valid({ bondCkb: "500" }), { now: NOW, requireFutureStart: true }).errors.bondCkb).toMatch(/400 CKB or less/);
    expect(validateEventForm(valid({ bondCkb: "12.5" }), { now: NOW, requireFutureStart: true }).input?.bondCkb).toBe(12.5);
  });

  it("needs a call link for online events and drops the place", () => {
    const missing = validateEventForm(valid({ kind: "online", callLink: "" }), { now: NOW, requireFutureStart: true });
    expect(missing.errors.callLink).toMatch(/call link/);
    const bad = validateEventForm(valid({ kind: "online", callLink: "meet.google.com/abc" }), { now: NOW, requireFutureStart: true });
    expect(bad.errors.callLink).toMatch(/https/);
    const ok = validateEventForm(valid({ kind: "online", callLink: "https://meet.jit.si/vowd-demo" }), { now: NOW, requireFutureStart: true });
    expect(ok.input).toMatchObject({ kind: "online", place: "", callLink: "https://meet.jit.si/vowd-demo" });
  });

  it("sends kept bonds to the host's own node unless a destination is picked", () => {
    expect(validateEventForm(valid(), { now: NOW, requireFutureStart: true }).input?.destinationId).toBeNull();
    expect(validateEventForm(valid({ destinationId: "d1" }), { now: NOW, requireFutureStart: true }).input?.destinationId).toBe("d1");
    // The host's default is preselected for new events; demo accounts always use their single node.
    expect(defaultEventForm(NOW, "UTC", { destinationId: "d1" }).destinationId).toBe("d1");
    expect(defaultEventForm(NOW, "UTC", { demo: true, destinationId: "d1" }).destinationId).toBe("");
  });

  it("warns, without blocking, when the cutoff already passed", () => {
    const r = validateEventForm(valid({ start: "2026-12-13T18:00", end: "2026-12-13T20:00", releaseCutoff: "2026-12-12T18:00" }), { now: NOW, requireFutureStart: true });
    expect(r.input).not.toBeNull();
    expect(r.warnings.releaseCutoff).toMatch(/already passed/);
  });
});

describe("conversions", () => {
  it("prints shannons as plain CKB", () => {
    expect(shannonsToPlainCkb("10000000000")).toBe("100");
    expect(shannonsToPlainCkb("1250000000")).toBe("12.5");
    expect(shannonsToPlainCkb("100000000000")).toBe("1000");
    expect(shannonsToPlainCkb("nope")).toBe("");
  });

  it("loads an event into the form in its own zone", () => {
    const ev = {
      title: "Online Fiber office hours",
      description: "",
      startsAt: Date.parse("2026-12-16T13:00:00Z"),
      endsAt: Date.parse("2026-12-16T14:00:00Z"),
      releaseCutoffAt: Date.parse("2026-12-15T13:00:00Z"),
      timezone: "America/New_York",
      kind: "online",
      place: "",
      callLink: "https://meet.jit.si/x",
      capacity: 12,
      bondShannons: "10000000000",
      costBasis: "",
      usdLabel: "",
      graceMinutes: 60,
      forfeitDestination: "host",
      holdProfile: "judge_sandbox",
      commitmentQuestion: "",
      lumaUrl: "",
    } as unknown as HostEventDto;
    const f = eventToForm(ev);
    expect(f.start).toBe("2026-12-16T08:00");
    expect(f.bondCkb).toBe("100");
    expect(f.commitmentQuestion).toMatch(/release your seat/);
  });

  it("applies a Luma prefill and keeps instants when only the zone changes", () => {
    const base = defaultEventForm(NOW, "Europe/Berlin");
    const p = applyPrefill(base, { title: "From Luma", startsAt: Date.parse("2026-12-20T18:00:00Z"), endsAt: Date.parse("2026-12-20T20:00:00Z"), timezone: "UTC", place: "Somewhere" });
    expect(p).toMatchObject({ title: "From Luma", timezone: "UTC", start: "2026-12-20T18:00", end: "2026-12-20T20:00", releaseCutoff: "2026-12-19T18:00", place: "Somewhere" });
    const z = applyPrefill(base, { timezone: "UTC" });
    expect(z.start).toBe("2026-12-16T17:00");
  });

  it("sends only hold-neutral fields for a published event", () => {
    const r = validateEventForm(valid(), { now: NOW, requireFutureStart: true });
    const patch = publishedPatch(r.input!);
    expect(patch).not.toHaveProperty("startsAt");
    expect(patch).not.toHaveProperty("bondCkb");
    expect(patch).toHaveProperty("title");
  });
});
