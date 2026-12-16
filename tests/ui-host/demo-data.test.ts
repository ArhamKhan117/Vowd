// The console's sample data: shown only for a loaded, empty event list, consistent with itself,
// and free of anything that looks like a real person.
import { describe, expect, it } from "vitest";
import { demoSample, isDemoId, showDemoData } from "@/components/host/demo-data";

describe("console demo data", () => {
  it("shows only once the event list has loaded empty", () => {
    expect(showDemoData(undefined)).toBe(false);
    expect(showDemoData([])).toBe(true);
    const one = demoSample(Date.now()).events.slice(0, 1);
    expect(showDemoData(one)).toBe(false);
  });

  it("gives every sample event a dashboard with counts that add up", () => {
    const s = demoSample(Date.UTC(2026, 11, 16, 12));
    expect(s.events.length).toBeGreaterThan(0);
    for (const e of s.events) expect(isDemoId(e.id)).toBe(true);
    for (const d of s.dashboards) {
      expect(s.events.some((e) => e.id === d.event.id)).toBe(true);
      expect(d.counts.rsvps).toBe(d.rows.length);
      expect(d.counts.checkedIn).toBe(d.rows.filter((r) => r.rsvpState === "checked_in").length);
    }
  });

  it("names guests by number only, with no email addresses", () => {
    const s = demoSample(Date.now());
    for (const d of s.dashboards)
      for (const r of d.rows) {
        expect(r.name).toMatch(/^Guest \d{2}$/);
        expect(r.email ?? "").not.toContain("@");
      }
  });
});
