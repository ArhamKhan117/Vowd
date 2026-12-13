import { describe, expect, it } from "vitest";
import { formatEventRange, formatOffset, formatRelative, utcToWallTime, wallTimeToUtc, zoneOffsetMs } from "@/components/host/time";

describe("wall time in an IANA zone", () => {
  it("round-trips ordinary times", () => {
    const utc = wallTimeToUtc("2026-12-16T18:00", "Europe/Berlin");
    expect(utc).toBe(Date.parse("2026-12-16T17:00:00Z"));
    expect(utcToWallTime(utc!, "Europe/Berlin")).toBe("2026-12-16T18:00");
    expect(wallTimeToUtc("2026-12-16T18:00", "UTC")).toBe(Date.parse("2026-12-16T18:00:00Z"));
    expect(wallTimeToUtc("2026-12-16T18:00", "Asia/Kolkata")).toBe(Date.parse("2026-12-16T12:30:00Z"));
    expect(wallTimeToUtc("2026-07-01T09:00", "America/New_York")).toBe(Date.parse("2026-07-01T13:00:00Z"));
  });

  it("moves a wall time inside a DST gap forward", () => {
    // Berlin skips 02:00-03:00 on 2026-03-29.
    expect(wallTimeToUtc("2026-03-29T02:30", "Europe/Berlin")).toBe(Date.parse("2026-03-29T01:30:00Z"));
    // New York skips 02:00-03:00 on 2026-03-08.
    expect(wallTimeToUtc("2026-03-08T02:30", "America/New_York")).toBe(Date.parse("2026-03-08T07:30:00Z"));
  });

  it("takes the earlier instant in a DST fold", () => {
    // Berlin repeats 02:00-03:00 on 2026-10-25 (CEST 00:30Z, then CET 01:30Z).
    expect(wallTimeToUtc("2026-10-25T02:30", "Europe/Berlin")).toBe(Date.parse("2026-10-25T00:30:00Z"));
  });

  it("rejects malformed input and bad zones", () => {
    expect(wallTimeToUtc("2026-02-31T10:00", "UTC")).toBeNull();
    expect(wallTimeToUtc("2026-12-16 18:00", "UTC")).toBeNull();
    expect(wallTimeToUtc("2026-12-16T18:00", "Mars/Olympus")).toBeNull();
  });

  it("computes offsets", () => {
    expect(zoneOffsetMs(Date.parse("2026-12-16T12:00:00Z"), "Europe/Berlin")).toBe(3_600_000);
    expect(formatOffset(Date.parse("2026-12-16T12:00:00Z"), "Asia/Kolkata")).toBe("UTC+5:30");
    expect(formatOffset(Date.parse("2026-12-16T12:00:00Z"), "America/New_York")).toBe("UTC-5");
    expect(formatOffset(Date.parse("2026-12-16T12:00:00Z"), "UTC")).toBe("UTC");
  });
});

describe("formatting", () => {
  it("shows the event zone and UTC", () => {
    const s = Date.parse("2026-12-16T17:00:00Z");
    expect(formatEventRange(s, s + 2 * 3_600_000, "Europe/Berlin")).toBe("Wed 16 Dec, 18:00 - 20:00 Europe/Berlin (17:00 - 19:00 UTC)");
    expect(formatEventRange(s, s + 2 * 3_600_000, "UTC")).toBe("Wed 16 Dec, 17:00 - 19:00 UTC");
  });

  it("names the UTC days when they differ from each other or from the local days", () => {
    // 05:00 Wed to 04:00 Thu in Kuwait (UTC+3) is 02:00 Wed to 01:00 Thu in UTC.
    const kuwait = Date.parse("2026-12-16T02:00:00Z");
    expect(formatEventRange(kuwait, kuwait + 23 * 3_600_000, "Asia/Kuwait")).toBe("Wed 16 Dec, 05:00 - Thu 17 Dec, 04:00 Asia/Kuwait (Wed 16 Dec, 02:00 - Thu 17 Dec, 01:00 UTC)");
    // Same local day, but the UTC times fall on the day before.
    const early = Date.parse("2026-12-15T22:00:00Z");
    expect(formatEventRange(early, early + 2 * 3_600_000, "Asia/Kuwait")).toBe("Wed 16 Dec, 01:00 - 03:00 Asia/Kuwait (Tue 15 Dec, 22:00 - Wed 16 Dec, 00:00 UTC)");
    expect(formatEventRange(early, early + 3_600_000, "Asia/Kuwait")).toBe("Wed 16 Dec, 01:00 - 02:00 Asia/Kuwait (Tue 15 Dec, 22:00 - 23:00 UTC)");
    // Same local day crossing midnight in UTC.
    const ny = Date.parse("2026-12-16T23:00:00Z");
    expect(formatEventRange(ny, ny + 2 * 3_600_000, "America/New_York")).toBe("Wed 16 Dec, 18:00 - 20:00 America/New York (Wed 16 Dec, 23:00 - Thu 17 Dec, 01:00 UTC)");
  });

  it("formats relative times", () => {
    const now = 1_000_000_000;
    expect(formatRelative(now + 10_000, now)).toBe("now");
    expect(formatRelative(now + 12 * 60_000, now)).toBe("in 12 min");
    expect(formatRelative(now - 12 * 60_000, now)).toBe("12 min ago");
    expect(formatRelative(now + 200 * 60_000, now)).toBe("in 3h 20m");
    expect(formatRelative(now + 120 * 60_000, now)).toBe("in 2h");
    expect(formatRelative(now + 5 * 86_400_000, now)).toBe("in 5 days");
    expect(formatRelative(now + 49 * 3_600_000, now)).toBe("in 2d 1h");
  });
});
