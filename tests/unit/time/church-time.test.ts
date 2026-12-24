import { addDays, instantOf, startOfDay, wallTime, zoneOrUndefined } from "@/lib/time/church-time";
import { describe, expect, it } from "vitest";

const NY = "America/New_York";
const LA = "America/Los_Angeles";
const TOKYO = "Asia/Tokyo";
const SYDNEY = "Australia/Sydney";

const at = (zone: string, value: string) => instantOf(value, zone).toISOString();

describe("a church's wall time", () => {
  it.each([
    [NY, "2026-01-15T18:00", "2026-01-15T23:00:00.000Z"],
    [NY, "2026-07-15T18:00:00", "2026-07-15T22:00:00.000Z"],
    [LA, "2026-07-15T18:00:00", "2026-07-16T01:00:00.000Z"],
    [TOKYO, "2026-07-15T00:00:00", "2026-07-14T15:00:00.000Z"],
    [SYDNEY, "2026-07-15T23:59:00", "2026-07-15T13:59:00.000Z"],
  ])("in %s, %s is %s", (zone, wall, instant) => {
    expect(at(zone, wall)).toBe(instant);
    expect(wallTime(new Date(instant), zone)).toBe(wall.slice(0, 16));
  });

  it("moves a time the clocks skip forward by the gap", () => {
    expect(at(NY, "2026-03-08T02:30")).toBe(at(NY, "2026-03-08T03:30"));
    expect(at(NY, "2026-03-08T01:59")).toBe("2026-03-08T06:59:00.000Z");
    expect(at(NY, "2026-03-08T03:00")).toBe("2026-03-08T07:00:00.000Z");
    expect(at(LA, "2026-03-08T02:30")).toBe("2026-03-08T10:30:00.000Z");
    // Sydney springs forward in October.
    expect(at(SYDNEY, "2026-10-04T02:30")).toBe(at(SYDNEY, "2026-10-04T03:30"));
  });

  it("takes a time that happens twice as the first one", () => {
    expect(at(NY, "2026-11-01T01:30")).toBe("2026-11-01T05:30:00.000Z");
    expect(at(LA, "2026-11-01T01:30")).toBe("2026-11-01T08:30:00.000Z");
    expect(at(SYDNEY, "2026-04-05T02:30")).toBe("2026-04-04T15:30:00.000Z");
  });

  it("keeps a time that already says its offset", () => {
    expect(at(NY, "2026-07-15T18:00:00Z")).toBe("2026-07-15T18:00:00.000Z");
    expect(at(NY, "2026-07-15T18:00:00+02:00")).toBe("2026-07-15T16:00:00.000Z");
  });

  it("starts the day at the church's midnight, across a clock change", () => {
    const evening = new Date("2026-11-02T03:00:00Z"); // 10pm on the 1st in New York
    expect(startOfDay(evening, NY).toISOString()).toBe("2026-11-01T04:00:00.000Z");
    expect(startOfDay(evening, TOKYO).toISOString()).toBe("2026-11-01T15:00:00.000Z");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("falls back to the server's clock for a zone it does not know", () => {
    for (const zone of ["", "Mars/Olympus", null, undefined]) {
      expect(zoneOrUndefined(zone)).toBeUndefined();
      expect(instantOf("2026-07-15T18:00", zone)).toEqual(new Date("2026-07-15T18:00"));
    }
  });
});
