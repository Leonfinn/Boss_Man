import { describe, expect, it } from "vitest";
import { applyWeeklyFirst, applyWeeklyUsedUp, currentWindowReadings, forecastQuota, FORECAST_WINDOW_MS, weeklyUsedUntil, windowCap } from "../src/forecast.js";

const at = (h: number, m = 0) => new Date(Date.UTC(2026, 9, 17, h, m));
const reset = at(15);
const hours = (n: number, from = at(0)) => new Date(from.getTime() + n * 3_600_000);

describe("quota forecast (R78)", () => {
  it("projects when a window runs out at the recent rate, and whether that's before it resets", () => {
    // 30% to 50% in an hour: 20% an hour, so 50% left lasts 2.5 hours, to 13:30; it resets at 15:00.
    const f = forecastQuota(
      [
        { utilization: 0.3, resetsAt: reset, observedAt: at(10) },
        { utilization: 0.4, resetsAt: reset, observedAt: at(10, 30) },
        { utilization: 0.5, resetsAt: reset, observedAt: at(11) },
      ],
      at(11),
    )!;
    expect(f.perHour).toBeCloseTo(0.2);
    expect(f.runsOutPerHour).toBeCloseTo(0.2);
    expect(f.runsOutAt).toEqual(at(13, 30));
    expect(f.beforeReset).toBe(true);
  });

  it("says it won't run out when the rate wouldn't reach 100% before the reset", () => {
    const f = forecastQuota(
      [
        { utilization: 0.1, resetsAt: reset, observedAt: at(10) },
        { utilization: 0.15, resetsAt: reset, observedAt: at(11) },
      ],
      at(11),
    )!;
    expect(f.beforeReset).toBe(false);
    expect(f.runsOutAt!.getTime()).toBeGreaterThanOrEqual(reset.getTime());
  });

  it("gives no estimate from one reading, readings too close together, a falling or flat rate, or an old window", () => {
    expect(forecastQuota([], at(11))).toBeNull();
    expect(
      forecastQuota(
        [{ utilization: 0.5, resetsAt: reset, observedAt: at(11) }],
        at(11),
      ),
    ).toMatchObject({ perHour: null, runsOutAt: null });
    expect(
      forecastQuota(
        [
          { utilization: 0.4, resetsAt: reset, observedAt: at(11) },
          { utilization: 0.5, resetsAt: reset, observedAt: at(11, 2) },
        ],
        at(11, 2),
      ),
    ).toMatchObject({ perHour: null });
    expect(
      forecastQuota(
        [
          { utilization: 0.5, resetsAt: reset, observedAt: at(10) },
          { utilization: 0.5, resetsAt: reset, observedAt: at(11) },
        ],
        at(11),
      ),
    ).toMatchObject({ perHour: 0, runsOutAt: null });
    // Readings from the previous window don't count towards this one's rate.
    expect(
      forecastQuota(
        [
          { utilization: 0.9, resetsAt: at(10), observedAt: at(9) },
          { utilization: 0.05, resetsAt: reset, observedAt: at(11) },
        ],
        at(11),
      ),
    ).toMatchObject({ perHour: null });
    // Once the reset time has passed, the window is fresh.
    expect(
      forecastQuota(
        [{ utilization: 0.9, resetsAt: at(10), observedAt: at(9) }],
        at(11),
      ),
    ).toMatchObject({ utilization: 0, runsOutAt: null });
  });
});

// BOS-1012: the owner's Funding page said Claude Max 2 runs out on Thu 12 Nov from a two-hour
// burst, when the week's own pace reached Saturday's reset at about half used.
describe("quota forecast over the whole window (BOS-1012)", () => {
  // The week began Sat 7 Nov 22:00 and resets Sat 14 Nov 22:00; now is Mon 9 Nov at 18:30, 44.5 h in.
  const weekStart = new Date(Date.UTC(2026, 10, 7, 22));
  const weekReset = new Date(Date.UTC(2026, 10, 14, 22));
  const now = new Date(weekStart.getTime() + 44.5 * 3_600_000);
  const readings: Array<{ utilization: number; resetsAt: Date; observedAt: Date }> = [];
  for (let h = 0; h <= 44.5; h++) readings.push({ utilization: (0.14 * h) / 44.5, resetsAt: weekReset, observedAt: new Date(weekStart.getTime() + h * 3_600_000) });

  it("says today's week (14% used 44.5 h in) won't run out before Saturday's reset", () => {
    const f = forecastQuota(readings, now)!;
    expect(f.utilization).toBeCloseTo(0.14 * (44 / 44.5), 5);
    expect(f.perHour).toBeCloseTo(0.14 / 44.5, 5);
    expect(f.beforeReset).toBe(false);
    expect(f.runsOutAt!.getTime()).toBeGreaterThanOrEqual(weekReset.getTime());
  });

  it("a short burst doesn't swing the headline: 3% in the last hour after a quiet day", () => {
    // A quiet day at 0.1%/h, then 3% in the last hour. The old two-hour average read ~2%/h.
    const quiet = Array.from({ length: 25 }, (_, i) => ({ utilization: 0.14 - 0.03 + 0.001 * (24 - i), resetsAt: weekReset, observedAt: new Date(now.getTime() - (25 - i) * 3_600_000) }));
    const burst = [...quiet, { utilization: 0.14, resetsAt: weekReset, observedAt: now }];
    const f = forecastQuota(burst, now)!;
    // ~14% over 44.5 h; the burst only nudges it.
    expect(f.perHour).toBeLessThan(0.01);
    expect(f.beforeReset).toBe(false);
  });

  it("doesn't look back further than a day on a long window once the day is quieter than the window", () => {
    // A week-long window reset long ago: an old heavy first day, then a quiet one. Only the quiet day
    // counts, so its 1%/h still lands before the reset.
    const weekAgo = new Date(now.getTime() - 6 * 86_400_000);
    const f = forecastQuota(
      [
        { utilization: 0.1, resetsAt: weekReset, observedAt: weekAgo },
        { utilization: 0.5, resetsAt: weekReset, observedAt: new Date(now.getTime() - 86_400_000) },
        { utilization: 0.74, resetsAt: weekReset, observedAt: now },
      ],
      now,
    )!;
    expect(f.perHour).toBeCloseTo(0.01, 5);
    expect(f.beforeReset).toBe(true);
  });

  it("the rate it reports for the date is the rate the date is made from", () => {
    // A near-flat average would put the date days past the reset; the date stops at the reset and the
    // rate beside it is the one that made it.
    const f = forecastQuota(
      [
        { utilization: 0.1, resetsAt: reset, observedAt: hours(10) },
        { utilization: 0.10001, resetsAt: reset, observedAt: hours(11) },
      ],
      hours(11),
    )!;
    expect(f.perHour).toBeGreaterThan(0);
    expect(f.runsOutPerHour!).toBeGreaterThan(f.perHour!);
    const fromRate = hours(11).getTime() + ((1 - f.utilization) / f.runsOutPerHour!) * 3_600_000;
    expect(f.runsOutAt!.getTime()).toBeCloseTo(fromRate, -3);
    expect(f.runsOutAt).toEqual(reset);
    expect(f.beforeReset).toBe(false);
  });

  it("uses a day of readings on a window that has been running longer", () => {
    expect(FORECAST_WINDOW_MS).toBe(24 * 3_600_000);
  });
});

// BOS-3633: the owner's Funding page said Fable runs out Sat 5 Dec 01:21 at 9.1% an hour while Claude Max was at 100%.
describe("sub-limit caps and a used-up week (BOS-3633)", () => {
  const weekReset = new Date(Date.UTC(2026, 11, 5, 14));
  const now = new Date(Date.UTC(2026, 11, 4, 18, 20));
  const ago = (h: number) => new Date(now.getTime() - h * 3_600_000);

  it("a limit with a 50% cap runs out at 50%, not 100%", () => {
    // 34% now, rising 2% an hour: 8 hours to the 50% cap, 33 hours to 100%.
    const readings = [
      { utilization: 0.1, resetsAt: weekReset, observedAt: ago(12) },
      { utilization: 0.34, resetsAt: weekReset, observedAt: now },
    ];
    const capped = forecastQuota(readings, now, windowCap("seven_day_overage_included"))!;
    expect(capped.runsOutAt).toEqual(new Date(now.getTime() + 8 * 3_600_000));
    expect(capped.beforeReset).toBe(true);
    const whole = forecastQuota(readings, now)!;
    expect(whole.runsOutAt!.getTime()).toBeGreaterThan(capped.runsOutAt!.getTime());
  });

  it("windowCap is 50% for the Fable limit and 100% for every other", () => {
    expect(windowCap("seven_day_overage_included")).toBe(0.5);
    expect(windowCap("fable_weekly")).toBe(0.5);
    expect(windowCap("seven_day")).toBe(1);
    expect(windowCap("five_hour")).toBe(1);
  });

  it("a limit already at its cap is out now", () => {
    const f = forecastQuota(
      [
        { utilization: 0.4, resetsAt: weekReset, observedAt: ago(3) },
        { utilization: 0.5, resetsAt: weekReset, observedAt: now },
      ],
      now,
      0.5,
    )!;
    expect(f.runsOutAt).toEqual(now);
  });

  it("a limit that reports only now and then is averaged over its day, not over its last two readings", () => {
    // 33% 30 hours ago, 33.5% 9 minutes ago, 34% now: the 24 h pace is about 0.04%/h, not the 3.3%/h of the last 9 minutes.
    const f = forecastQuota(
      [
        { utilization: 0.33, resetsAt: weekReset, observedAt: ago(30) },
        { utilization: 0.335, resetsAt: weekReset, observedAt: new Date(now.getTime() - 9 * 60_000) },
        { utilization: 0.34, resetsAt: weekReset, observedAt: now },
      ],
      now,
      0.5,
    )!;
    expect(f.perHour!).toBeLessThan(0.002);
    // It stops at the reset, never later.
    expect(f.runsOutAt!.getTime()).toBeLessThanOrEqual(weekReset.getTime());
  });

  const quota = (utilization: number, resetsAt: Date | null = weekReset) => [
    { window: "seven_day", utilization, resetsAt },
    { window: "seven_day_overage_included", utilization: 0.34, resetsAt: new Date(weekReset.getTime() + 86_400_000) },
  ];

  it("the week is used up at 100%, or at the hold level with its hold on, while its reset is ahead", () => {
    expect(weeklyUsedUntil(quota(1), 0.99, [], now)).toEqual(weekReset);
    expect(weeklyUsedUntil(quota(0.99), 0.99, [], now)).toEqual(weekReset);
    expect(weeklyUsedUntil(quota(0.98), 0.99, [], now)).toBeNull();
    // Hold switched off for the week: only a full 100% counts as used up.
    expect(weeklyUsedUntil(quota(0.99), 0.99, ["seven_day"], now)).toBeNull();
    expect(weeklyUsedUntil(quota(1), 0.99, ["seven_day"], now)).toEqual(weekReset);
    // Its reset has passed, or it has no reset time, or no weekly reading: not used up.
    expect(weeklyUsedUntil(quota(1, new Date(now.getTime() - 1)), 0.99, [], now)).toBeNull();
    expect(weeklyUsedUntil(quota(1, null), 0.99, [], now)).toBeNull();
    expect(weeklyUsedUntil(quota(1).slice(1), 0.99, [], now)).toBeNull();
  });

  it("a used-up week takes the run-out time off every limit and records when the account is back", () => {
    const f = forecastQuota(
      [
        { utilization: 0.1, resetsAt: weekReset, observedAt: ago(12) },
        { utilization: 0.34, resetsAt: weekReset, observedAt: now },
      ],
      now,
      0.5,
    );
    expect(f!.runsOutAt).not.toBeNull();
    expect(applyWeeklyUsedUp(f, weekReset)).toMatchObject({ runsOutAt: null, runsOutPerHour: null, beforeReset: false, usedUpUntil: weekReset });
    expect(applyWeeklyUsedUp(f, null)).toBe(f);
    expect(applyWeeklyUsedUp(null, weekReset)).toBeNull();
  });

  it("no limit runs out later than the weekly limit does", () => {
    const mk = (hoursOut: number, window: string) => ({ utilization: 0.5, resetsAt: weekReset, perHour: 0.01, runsOutPerHour: 0.01, runsOutAt: new Date(now.getTime() + hoursOut * 3_600_000), beforeReset: true, window });
    const week = mk(5, "seven_day");
    const later = mk(9, "fable");
    const earlier = mk(2, "five_hour");
    const out = applyWeeklyFirst({ seven_day: week, fable: later, five_hour: earlier, none: null });
    expect(out.seven_day).toBe(week);
    expect(out.five_hour).toBe(earlier);
    expect(out.none).toBeNull();
    expect(out.fable).toMatchObject({ runsOutAt: null, beforeReset: false, weekRunsOutAt: week.runsOutAt });
    // A week that doesn't run out before its reset changes nothing.
    const calm = { seven_day: { ...week, beforeReset: false }, fable: later };
    expect(applyWeeklyFirst(calm)).toBe(calm);
  });
});

// BOS-1422: the readings a forecast is built from must all come from the window that's running now.
describe("currentWindowReadings (BOS-1422)", () => {
  const nextReset = new Date(at(15).getTime() + 5 * 3_600_000);
  const oldReset = at(10);

  it("keeps only the latest reading's window, and nothing from an older or a newer one", () => {
    const latest = { utilization: 0.5, resetsAt: reset, observedAt: at(11) };
    const readings = [
      latest,
      { utilization: 0.4, resetsAt: nextReset, observedAt: at(12) },
      { utilization: 0.3, resetsAt: reset, observedAt: at(10) },
      { utilization: 0.9, resetsAt: oldReset, observedAt: at(9) },
    ];
    expect(currentWindowReadings(readings, latest)).toEqual([
      { utilization: 0.3, resetsAt: reset, observedAt: at(10) },
      latest,
    ]);
  });

  it("returns readings oldest first even when they're given out of order", () => {
    const latest = { utilization: 0.5, resetsAt: reset, observedAt: at(11) };
    const readings = [
      latest,
      { utilization: 0.4, resetsAt: reset, observedAt: at(10, 30) },
      { utilization: 0.3, resetsAt: reset, observedAt: at(9, 30) },
    ];
    expect(currentWindowReadings(readings, latest).map((r) => r.observedAt)).toEqual([
      at(9, 30),
      at(10, 30),
      at(11),
    ]);
  });

  it("keeps only readings with no reset time when the latest has none", () => {
    const latest = { utilization: 0.5, resetsAt: null, observedAt: at(11) };
    const readings = [
      latest,
      { utilization: 0.4, resetsAt: reset, observedAt: at(10) },
      { utilization: 0.2, resetsAt: null, observedAt: at(9) },
    ];
    expect(currentWindowReadings(readings, latest)).toEqual([
      { utilization: 0.2, resetsAt: null, observedAt: at(9) },
      latest,
    ]);
  });

  it("returns an empty list for an empty list", () => {
    expect(
      currentWindowReadings([], { utilization: 0.5, resetsAt: reset, observedAt: at(11) }),
    ).toEqual([]);
  });
});
