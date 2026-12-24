import { zoneList, zoneNow } from "@/components/settings/zone-options";
import { afterEach, describe, expect, it, vi } from "vitest";

describe("the time-zone picker", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("says what time it is in the chosen zone", () => {
    const at = new Date("2026-07-15T19:42:00Z");
    expect(zoneNow("America/New_York", at)).toBe("It is now 3:42 PM there");
    expect(zoneNow("Asia/Kolkata", at)).toBe("It is now 1:12 AM there");
    // Saying this device's time for a zone nobody knows would mislead.
    expect(zoneNow("Mars/Olympus", at)).toBe("");
  });

  it("still lists the saved zone where the browser cannot list zones", () => {
    const original = Intl.supportedValuesOf;
    Object.assign(Intl, { supportedValuesOf: undefined });
    try {
      expect(zoneList("Europe/London")).toEqual(["Europe/London"]);
      expect(zoneList("America/New_York")).toEqual([]);
    } finally {
      Object.assign(Intl, { supportedValuesOf: original });
    }
  });
});
