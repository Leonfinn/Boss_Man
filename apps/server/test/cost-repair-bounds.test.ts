// BOS-3408 (row 178 of the untested-helpers sweep): direct tests for the cost repair's window constants in
// cost-repair.ts. REPAIR_MONTHS is the two months the one-time repair covers (October and November 2026), and
// NOVEMBER_BOUNDS is the micro-dollar band November's token-priced total must fall in, or the repair is held.
// Plain data; the repair functions read and write the database, and the DONE/HELD/APPROVED markers are already
// tested in cost-repair.test.ts, so they are left out.
import { describe, expect, it } from "vitest";
import { NOVEMBER_BOUNDS, REPAIR_MONTHS } from "../src/services/cost-repair.js";

// Typed here so a missing member fails typecheck and a typo fails at runtime.
type RepairMonth = (typeof REPAIR_MONTHS)[number];
const EXPECTED_REPAIR_MONTHS: RepairMonth[] = ["2026-10", "2026-11"];

describe("REPAIR_MONTHS (row 178)", () => {
  it("is October then November 2026, in order", () => {
    expect(EXPECTED_REPAIR_MONTHS).toHaveLength(2);
    expect(REPAIR_MONTHS).toEqual(EXPECTED_REPAIR_MONTHS);
  });

  it("names each month exactly once", () => {
    expect(new Set(REPAIR_MONTHS).size).toBe(REPAIR_MONTHS.length);
  });

  it("gives each month in UTC YYYY-MM form with a real month number", () => {
    for (const month of REPAIR_MONTHS) {
      expect(month).toMatch(/^\d{4}-(0[1-9]|1[0-2])$/);
    }
  });

  it("covers two consecutive months, with November straight after October", () => {
    const [october, november] = REPAIR_MONTHS;
    expect(october).toBe("2026-10");
    expect(november).toBe("2026-11");
    const monthNumber = (month: string) => Number(month.slice(5, 7));
    expect(monthNumber(november!) - monthNumber(october!)).toBe(1);
  });
});

describe("NOVEMBER_BOUNDS (row 178)", () => {
  it("is 10,000,000,000 to 25,000,000,000 micro-dollars, low to high", () => {
    expect(NOVEMBER_BOUNDS).toEqual({ lo: 10_000_000_000, hi: 25_000_000_000 });
  });

  it("is the $10,000 to $25,000 range the analysis expects, in micro-dollars", () => {
    expect(NOVEMBER_BOUNDS.lo / 1e6).toBe(10_000);
    expect(NOVEMBER_BOUNDS.hi / 1e6).toBe(25_000);
  });

  it("is a real range with the low bound below the high one", () => {
    expect(NOVEMBER_BOUNDS.lo).toBeLessThan(NOVEMBER_BOUNDS.hi);
  });

  it("keeps both bounds whole, positive micro-dollar figures", () => {
    for (const bound of [NOVEMBER_BOUNDS.lo, NOVEMBER_BOUNDS.hi]) {
      expect(Number.isInteger(bound)).toBe(true);
      expect(bound).toBeGreaterThan(0);
    }
  });
});
