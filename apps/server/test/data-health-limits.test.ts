// BOS-3468 row 183: HEALTH_LIMITS is the fixed set of thresholds the data and database health box
// (and the hourly disk pass) warns at: free-space share and bytes, seven-day growth, long-query seconds,
// days-to-full, disk growth, and database backup ceiling and seven-day growth (BOS-4053). A plain object of
// numbers; the health reads beside it in data-health.ts need the database and the filesystem, so only the
// constants are pinned here.
import { describe, expect, it } from "vitest";
import { HEALTH_LIMITS } from "../src/services/data-health.js";

describe("HEALTH_LIMITS", () => {
  it("holds the exact warning thresholds (row 183)", () => {
    expect(HEALTH_LIMITS).toEqual({
      warnPercent: 0.1,
      warnBytes: 5 * 1024 ** 3,
      growthWarn: 0.5,
      slowSeconds: 60,
      diskDaysToFull: 30,
      diskGrowthWarn: 0.05,
      backupsMaxBytes: 35 * 1024 ** 3,
      backupsGrowthWarn: 0.2,
    });
  });

  it("pins the byte figures as 5 GiB and 35 GiB", () => {
    expect(HEALTH_LIMITS.warnBytes).toBe(5_368_709_120);
    expect(HEALTH_LIMITS.backupsMaxBytes).toBe(37_580_963_840);
  });

  it("keeps the growth and disk limits as fractions between 0 and 1", () => {
    for (const value of [
      HEALTH_LIMITS.warnPercent,
      HEALTH_LIMITS.growthWarn,
      HEALTH_LIMITS.diskGrowthWarn,
      HEALTH_LIMITS.backupsGrowthWarn,
    ]) {
      expect(value).toBeGreaterThan(0);
      expect(value).toBeLessThan(1);
    }
  });

  it("keeps the time limits as whole, positive numbers", () => {
    for (const value of [HEALTH_LIMITS.slowSeconds, HEALTH_LIMITS.diskDaysToFull]) {
      expect(Number.isInteger(value)).toBe(true);
      expect(value).toBeGreaterThan(0);
    }
  });
});
