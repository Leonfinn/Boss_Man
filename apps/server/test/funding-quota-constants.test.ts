// BOS-3353 (row 165 of the untested-helpers list): direct tests for the Synthetic quota constants in
// services/funding.ts. SYNTHETIC_WINDOWS names the quota_samples windows a Synthetic reading is fed into,
// SYNTHETIC_WEEKLY_LIMIT is the scale the weekly percentage-left reading is stored against, the two
// threshold lists are the percentages the owner hears about for weekly credits and the old request window,
// and TOP_UP_NOTICE is the warning key for "work now draws on top-up credit". Values only, pinned so a
// quiet change to any of them is caught.
import { describe, expect, it } from "vitest";
import {
  PROVIDER_QUOTA_REQUEST_THRESHOLDS,
  PROVIDER_QUOTA_THRESHOLDS,
  SYNTHETIC_WEEKLY_LIMIT,
  SYNTHETIC_WINDOWS,
  TOP_UP_NOTICE,
} from "../src/services/funding.js";

describe("SYNTHETIC_WINDOWS (row 165)", () => {
  it("names the weekly and request quota windows the scheduler's hold reads", () => {
    expect(SYNTHETIC_WINDOWS).toEqual({ weekly: "synthetic_weekly", requests: "synthetic_requests" });
  });

  it("has exactly the two measures a Synthetic reading can have", () => {
    expect(Object.keys(SYNTHETIC_WINDOWS).sort()).toEqual(["requests", "weekly"]);
  });

  it("gives each measure its own window name, so one cannot overwrite the other", () => {
    const values = Object.values(SYNTHETIC_WINDOWS);
    expect(new Set(values).size).toBe(values.length);
  });
});

describe("SYNTHETIC_WEEKLY_LIMIT (row 165)", () => {
  it("stores the weekly plan as 10,000 units", () => {
    expect(SYNTHETIC_WEEKLY_LIMIT).toBe(10_000);
  });

  it("is a positive limit, so a percentage can be scaled onto it", () => {
    expect(SYNTHETIC_WEEKLY_LIMIT).toBeGreaterThan(0);
  });
});

describe("PROVIDER_QUOTA_THRESHOLDS (row 165)", () => {
  it("warns the owner at 60%, 80% and 92% of the weekly credits", () => {
    expect(PROVIDER_QUOTA_THRESHOLDS).toEqual([60, 80, 92]);
  });

  it("rises in order, so each warning comes after the last", () => {
    expect([...PROVIDER_QUOTA_THRESHOLDS]).toEqual([...PROVIDER_QUOTA_THRESHOLDS].sort((a, b) => a - b));
  });

  it("holds percentages in range and lists each one once", () => {
    for (const threshold of PROVIDER_QUOTA_THRESHOLDS) {
      expect(threshold).toBeGreaterThan(0);
      expect(threshold).toBeLessThanOrEqual(100);
    }
    expect(new Set(PROVIDER_QUOTA_THRESHOLDS).size).toBe(PROVIDER_QUOTA_THRESHOLDS.length);
  });
});

describe("PROVIDER_QUOTA_REQUEST_THRESHOLDS (row 165)", () => {
  it("warns the old request window at 80% and 100%", () => {
    expect(PROVIDER_QUOTA_REQUEST_THRESHOLDS).toEqual([80, 100]);
  });

  it("rises in order, so each warning comes after the last", () => {
    expect([...PROVIDER_QUOTA_REQUEST_THRESHOLDS]).toEqual([...PROVIDER_QUOTA_REQUEST_THRESHOLDS].sort((a, b) => a - b));
  });

  it("holds percentages in range and lists each one once", () => {
    for (const threshold of PROVIDER_QUOTA_REQUEST_THRESHOLDS) {
      expect(threshold).toBeGreaterThan(0);
      expect(threshold).toBeLessThanOrEqual(100);
    }
    expect(new Set(PROVIDER_QUOTA_REQUEST_THRESHOLDS).size).toBe(PROVIDER_QUOTA_REQUEST_THRESHOLDS.length);
  });
});

describe("TOP_UP_NOTICE (row 165)", () => {
  it("is the 100% warning key for drawing on top-up credit", () => {
    expect(TOP_UP_NOTICE).toBe(100);
  });

  it("comes after every weekly-credit warning, so the owner hears them first", () => {
    for (const threshold of PROVIDER_QUOTA_THRESHOLDS) expect(threshold).toBeLessThan(TOP_UP_NOTICE);
  });

  it("is the request window's last warning, where that reading counts as used up", () => {
    expect(PROVIDER_QUOTA_REQUEST_THRESHOLDS.at(-1)).toBe(TOP_UP_NOTICE);
  });
});
