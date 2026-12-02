import { describe, expect, it } from "vitest";
import { DAY_NAMES } from "../src/workingHours.js";

describe("DAY_NAMES (row 127)", () => {
  it("is the seven days Sunday to Saturday, in order", () => {
    expect(DAY_NAMES).toEqual(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]);
  });

  it("has seven entries, each three letters and unique", () => {
    expect(DAY_NAMES).toHaveLength(7);
    for (const name of DAY_NAMES) {
      expect(name).toMatch(/^[A-Z][a-z]{2}$/);
    }
    expect(new Set(DAY_NAMES).size).toBe(7);
  });

  it("indexes the way Date.getDay does: 0 is Sunday, 6 is Saturday", () => {
    // 2026-01-04 is a Sunday; check a full week of UTC dates against Date's own weekday and getUTCDay.
    const sunday = Date.UTC(2026, 0, 4) / 86_400_000;
    for (let i = 0; i < 7; i++) {
      const date = new Date((sunday + i) * 86_400_000);
      const weekday = date.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
      expect(date.getUTCDay(), date.toISOString()).toBe(i);
      expect(DAY_NAMES[date.getUTCDay()], date.toISOString()).toBe(weekday);
    }
    expect(DAY_NAMES[0]).toBe("Sun");
    expect(DAY_NAMES[6]).toBe("Sat");
  });
});
