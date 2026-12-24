// BOS-4674: the one rule that splits a plan's weekly reading between companies. Every time is counted from a pinned clock.
import { describe, expect, it } from "vitest";
import { countsOnMeter, isWeeklyMeter, learnNorm, meterAccuracy, shareMeter, shareMeterWeek, WEEK_MS, weighUse, windowLengthMs, type MeterInput, type PlanReading, type PlanUse } from "../src/plan-share.js";
import { standardCostMicros } from "../src/list-price.js";
import { shareLending } from "../src/share-lending.js";

const HOUR = 3_600_000;
const NOW = new Date("2031-03-14T12:00:00Z");
const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR);
const reading = (points: number, hoursAgo: number, resetsIn = 48, lastHoursAgo = hoursAgo): PlanReading => ({ utilization: points / 100, resetsAt: ago(-resetsIn), at: ago(hoursAgo), lastAt: ago(lastHoursAgo) });
const use = (companyId: string | null, dollars: number, hoursAgo: number, model = "claude-opus-5-5"): PlanUse => ({ at: ago(hoursAgo), companyId, model, weight: dollars * 1e6 });
const meter = (over: Partial<MeterInput>): MeterInput => ({ window: "seven_day", provider: "anthropic", readings: [], use: [], since: ago(30 * 24), now: NOW, ...over });
const sum = (s: { parts: Array<{ share: number }>; outside: number }) => s.parts.reduce((n, p) => n + p.share, s.outside);

/** Full weeks before the current one: $10 a point, a reading and a cost every 5 points, up to 50%. */
function history(weeks = 3, usdPerPoint = 10): { readings: PlanReading[]; use: PlanUse[] } {
  const out = { readings: [] as PlanReading[], use: [] as PlanUse[] };
  for (let w = 1; w <= weeks; w++) {
    const start = 120 + w * 168; // hours ago; the current week began 120 h ago
    for (let i = 1; i <= 10; i++) {
      out.use.push(use("a", 5 * usdPerPoint, start - i * 12 + 1));
      out.readings.push(reading(i * 5, start - i * 12, -(start - 168)));
    }
  }
  return out;
}

describe("a meter's length", () => {
  it("is what the key says, in any provider's wording", () => {
    expect(windowLengthMs("five_hour", [])).toBe(5 * HOUR);
    expect(windowLengthMs("300_min", [])).toBe(5 * HOUR);
    for (const key of ["seven_day", "seven_day_opus", "seven_day_overage_included", "10080_min", "gemini.weekly", "synthetic_weekly"]) expect(isWeeklyMeter(key, []), key).toBe(true);
    expect(isWeeklyMeter("30_day", [])).toBe(false);
  });
  it("is measured from the readings when the key doesn't say, whatever the key is called", () => {
    expect(isWeeklyMeter("secondary", [])).toBe(false);
    expect(isWeeklyMeter("secondary", [reading(1, 1, 3)])).toBe(false); // so far it could be a 5-hour one
    expect(isWeeklyMeter("a_new_name", [reading(1, 100, 60)])).toBe(true); // a reset seen 160 h ahead
    expect(isWeeklyMeter("primary", [reading(1, 1, 24 * 29)])).toBe(false); // a month
  });
});

describe("which runs count", () => {
  it("a per-model week counts that model's runs, a Google group its own, and the free mode none", () => {
    expect(countsOnMeter("seven_day", "claude-opus-5-5")).toBe(true);
    expect(countsOnMeter("seven_day_opus", "claude-sonnet-5-5")).toBe(false);
    expect(countsOnMeter("seven_day_overage_included", "claude-fable-5-1")).toBe(true);
    expect(countsOnMeter("seven_day_overage_included", "claude-opus-5-5")).toBe(false);
    expect(countsOnMeter("gemini.weekly", "gemini-3-pro")).toBe(true);
    expect(countsOnMeter("partner.weekly", "gemini-3-pro")).toBe(false);
    expect(countsOnMeter("synthetic_weekly", "synthetic/infinite:small:vision")).toBe(false);
  });
});

describe("what a run weighs", () => {
  const tokens = { input: 1_000, output: 2_000, cacheRead: 300_000, cacheWrite: 10_000 };
  it("its recorded cost; with none, its tokens at list price; with no price, its tokens at the plan's usual price", () => {
    const row = { at: NOW, companyId: "a", tokens };
    const price = standardCostMicros("claude-opus-5-5", tokens, "anthropic")!;
    expect(price).toBeGreaterThan(0);
    const w = weighUse([{ ...row, model: "claude-opus-5-5", costMicros: 7 }, { ...row, model: "claude-opus-5-5", costMicros: null }, { ...row, model: "nobody-prices-this", costMicros: null }], "anthropic");
    expect(w[0]!.weight).toBe(7);
    expect(w[1]!.weight).toBe(price);
    expect(w[2]!.weight).toBeCloseTo(price, 0); // the same tokens, so the same weight
    const alone = weighUse([{ ...row, model: "nobody-prices-this", costMicros: null }], "anthropic");
    expect(alone[0]!.weight).toBeGreaterThan(0);
  });
});

describe("each company's part", () => {
  it("splits the reading by cost, and the parts plus the outside line are the reading exactly", () => {
    const s = shareMeter(meter({ readings: [reading(62, 0.1)], use: [use("a", 100, 50), use("b", 50, 40), use("c", 50, 30)] }))!;
    expect(s).toMatchObject({ state: "read", total: 620, outside: 0, learning: true });
    expect(s.parts.map((p) => [p.companyId, p.share])).toEqual([["a", 310], ["b", 155], ["c", 155]]);
    for (const n of [1, 3, 7, 11]) {
      const many = shareMeter(meter({ readings: [reading(37, 0.1)], use: Array.from({ length: n }, (_, i) => use(`c${i}`, 1 + i * 0.37, 20)) }))!;
      expect(sum(many)).toBe(370);
    }
  });
  it("counts only this week's runs", () => {
    const s = shareMeter(meter({ readings: [reading(20, 0.1)], use: [use("a", 999, 121), use("b", 10, 119)] }))!;
    expect(s.parts).toEqual([{ companyId: "b", share: 200 }]);
  });
  it("puts work with no company in one part", () => {
    const s = shareMeter(meter({ readings: [reading(20, 0.1)], use: [use(null, 10, 20), use("a", 10, 20), use(null, 20, 10)] }))!;
    expect(s.parts).toEqual([{ companyId: null, share: 150 }, { companyId: "a", share: 50 }]);
  });
  it("gives nothing for a 5-hour window or a meter never read, and ignores a reading Boss Man wrote itself", () => {
    expect(shareMeter(meter({ window: "five_hour", readings: [reading(20, 0.1, 3)] }))).toBeNull();
    expect(shareMeter(meter({}))).toBeNull();
    const madeUp = reading(100, 0.5, 0.5); // 100%, resetting exactly an hour after it was written
    expect(shareMeter(meter({ readings: [reading(40, 2), madeUp], use: [use("a", 10, 20)] }))!.total).toBe(400);
  });
  it("starts every company again once the week has reset", () => {
    const s = shareMeter(meter({ readings: [reading(62, 3, -1)], use: [use("a", 100, 50), use("b", 5, 0.5)] }))!;
    expect(s).toMatchObject({ state: "reset", total: 0, parts: [], outside: 0 });
    // The first reading after the reset: last week's runs are gone.
    const next = shareMeter(meter({ readings: [reading(62, 3, -1), reading(2, 0.1, 167)], use: [use("a", 100, 50), use("b", 5, 0.5)] }))!;
    expect(next).toMatchObject({ state: "read", total: 20, parts: [{ companyId: "b", share: 20 }] });
  });
  it("moves an old reading forward by the runs since, and says so", () => {
    const h = history();
    const old = [...h.readings, reading(20, 10)];
    const before = use("a", 200, 60);
    const s = shareMeter(meter({ readings: old, use: [...h.use, before, use("b", 100, 5)] }))!; // $100 at $10 a point
    expect(s).toMatchObject({ state: "estimated", total: 300, outside: 0 });
    expect(s.parts).toEqual([{ companyId: "a", share: 200 }, { companyId: "b", share: 100 }]);
    // No run since: the old reading still holds.
    expect(shareMeter(meter({ readings: old, use: [...h.use, before] }))).toMatchObject({ state: "read", total: 200 });
  });
});

describe("the hourly stretches for shares and the hold (BOS-4677)", () => {
  it("spreads each company's part over the hours its runs happened, keeps the week's totals, and says when the week resets", () => {
    const s = shareMeterWeek(meter({ readings: [reading(62, 0.1)], use: [use("a", 100, 50), use("b", 50, 40), use("c", 50, 30)] }))!;
    expect(s).toMatchObject({ state: "read", total: 620, outside: 0 });
    expect(s.parts.reduce((n, p) => n + p.share, s.outside)).toBe(620);
    expect(s.steps).toHaveLength(120);
    expect(s.weekLeft).toBe(0.2857); // 48 hours left of the 168-hour week
    expect(s.weekEndsAt).toBe(ago(-48).toISOString());
    const usedBy = (id: string) => s.steps.reduce((n, st) => n + (st.used[id] ?? 0), 0);
    expect(usedBy("a")).toBeCloseTo(31, 3);
    expect(usedBy("b")).toBeCloseTo(15.5, 3);
    expect(usedBy("c")).toBeCloseTo(15.5, 3);
    expect(s.steps[0]!.weekLeft).toBe(1);
    // The last stretch is where the reading was, so the week's part as of then is still counted after the steps settle.
    expect(s.steps.reduce((n, st) => n + (st.outside ?? 0), 0)).toBe(0);
  });

  it("puts outside use on its steps, at the rises it came from, and sums to the meter's outside line", () => {
    const h = history();
    let points = 0;
    [[10, 100], [15, 0], [10, 100]].forEach(([p, usd], i) => {
      points += p!;
      if (usd) h.use.push(use("a", usd, 110 - i * 10 + 1));
      h.readings.push(reading(points, 110 - i * 10, 48, i === 2 ? 0.1 : 110 - i * 10));
    });
    const s = shareMeterWeek(meter(h))!;
    expect(s).toMatchObject({ total: 350, outside: 150, parts: [{ companyId: "a", share: 200 }] });
    expect(s.steps.reduce((n, st) => n + (st.outside ?? 0), 0)).toBeCloseTo(15, 3);
    expect(s.steps.reduce((n, st) => n + (st.used.a ?? 0), 0)).toBeCloseTo(20, 3);
    // Outside use was seen on the rise 100 hours ago (stretch 20 of 120), not spread evenly over the week.
    const early = s.steps.slice(0, 15).reduce((n, st) => n + (st.outside ?? 0), 0);
    const around = s.steps.slice(15, 25).reduce((n, st) => n + (st.outside ?? 0), 0);
    expect(around).toBeGreaterThan(early);
    expect(around).toBeCloseTo(15, 3);
  });

  it("has no stretches after a reset, starts the new week with its reset time, and every spring settles to the week left", () => {
    const s = shareMeterWeek(meter({ readings: [reading(62, 3, -1)], use: [use("a", 100, 50)] }))!;
    expect(s).toMatchObject({ state: "reset", total: 0, parts: [], outside: 0, steps: [] });
    expect(s.weekEndsAt).toBe(new Date(ago(1).getTime() + WEEK_MS).toISOString());
    expect(s.weekLeft).toBeCloseTo(167 / 168, 3);
    const standing = shareLending({ holdAt: 95, lending: true, shares: { a: 60, b: 40 }, companies: ["a", "b"], steps: s.steps, weekLeft: s.weekLeft });
    expect(standing.companies.a!.kept).toBeCloseTo(0.6 * 95 * s.weekLeft, 2);
  });
});

describe("use outside Boss Man", () => {
  const week = (rises: Array<[points: number, dollars: number]>) => {
    const h = history();
    let points = 0;
    rises.forEach(([p, usd], i) => {
      points += p;
      if (usd) h.use.push(use("a", usd, 110 - i * 10 + 1));
      h.readings.push(reading(points, 110 - i * 10, 48, i === rises.length - 1 ? 0.1 : 110 - i * 10));
    });
    return shareMeter(meter(h))!;
  };
  it("counts a rise our runs don't explain", () => {
    expect(week([[10, 100], [15, 0], [10, 100]])).toMatchObject({ total: 350, outside: 150, parts: [{ companyId: "a", share: 200 }], learning: false });
  });
  it("doesn't count the plan's own swing between weeks ($8.41 and $13.26 a point) as outside use", () => {
    expect(week([[10, 84], [10, 65], [10, 133]]).outside).toBe(0);
  });
  it("doesn't count a long run whose cost is recorded only when it ends", () => {
    expect(week([[10, 0], [10, 0], [10, 300]]).outside).toBe(0);
  });
  it("is the whole reading when no company used the plan", () => {
    expect(shareMeter(meter({ readings: [reading(30, 0.1)] }))).toMatchObject({ total: 300, outside: 300, parts: [] });
  });
  it("on the first day, what a plan had used before it was added isn't counted under a company", () => {
    const s = shareMeter(meter({ readings: [reading(40, 1), reading(41, 0.1)], use: [use("a", 10, 0.5)] }))!;
    expect(s).toMatchObject({ learning: true, total: 410, outside: 400, parts: [{ companyId: "a", share: 10 }] });
  });
  it("keeps the level between 1.6 and 4 times the normal rise", () => {
    const steady = learnNorm(Array.from({ length: 12 }, () => ({ rise: 0.05, weight: 50e6 })))!;
    expect(steady).toMatchObject({ level: 1.6, rises: 12 });
    expect(steady.perMicro).toBeCloseTo(0.05 / 50e6, 15);
    expect(learnNorm(Array.from({ length: 12 }, (_, i) => ({ rise: 0.05, weight: i % 2 ? 50e6 : 1e6 })))!.level).toBeLessThanOrEqual(4);
    expect(learnNorm([{ rise: 0.05, weight: 1 }])).toBeNull();
  });
});

describe("the error against the plan's own meter", () => {
  it("is nothing when the meter follows list price, for each full week kept", () => {
    const a = meterAccuracy(meter({ ...history(), since: ago(40 * 24) }))!;
    expect(a.weeks).toHaveLength(2); // the oldest began before the first reading, so it isn't known to be whole
    expect(a).toMatchObject({ typical: 0, worst: 0, norm: { usdPerPoint: 10, outsideLevel: 1.6 } });
    expect(a.weeks[0]).toMatchObject({ peakPoints: 50, costUsd: 500, usdPerPoint: 10, rateMiss: 0 });
  });
  it("is how far a week's early runs were from what the meter gave them", () => {
    const start = 120 + 168;
    const at = (h: number) => start - h;
    const readings = [reading(1, 400, -240), reading(30, at(48), -120), reading(60, at(96), -120)];
    // Half the cost by the time the meter had counted 30 of 60, then a quarter of it: 0 and 15 points out.
    const even = meterAccuracy(meter({ readings, use: [use("a", 100, at(47.9) + 1), use("b", 100, at(95))] }))!;
    expect(even.weeks[0]).toMatchObject({ worst: 0 });
    const uneven = meterAccuracy(meter({ readings, use: [use("a", 50, at(47)), use("b", 150, at(95))] }))!;
    expect(uneven.weeks[0]).toMatchObject({ worst: 15, peakPoints: 60 });
  });
  describe("counts only readings that can be wrong", () => {
    const start = 120 + 168;
    const at = (h: number) => start - h;
    const before = reading(1, 400, -240); // the plan was known before the week began
    const spend = [use("a", 50, at(47)), use("b", 150, at(95))];
    const week = [before, reading(30, at(48), -120), reading(60, at(96), -120)];

    it("leaves out the peak, which is always 0 out", () => {
      expect(meterAccuracy(meter({ readings: week, use: spend }))).toMatchObject({ typical: 15, worst: 15, weeks: [{ readings: 1, typical: 15, within95: 15, worst: 15 }] });
    });
    it("is the same however many idle readings come before the first run", () => {
      // An idle plan's reset slides forward with each reading, so some of these were taken before the week that counts.
      const sliding = Array.from({ length: 48 }, (_, i) => reading(0, at(i - 24), -120 + Math.min(0, i - 24)));
      const alone = meterAccuracy(meter({ readings: week, use: spend }))!;
      expect(meterAccuracy(meter({ readings: [...week, ...sliding], use: spend }))).toEqual(alone);
    });
    it("keeps a 0% reading taken after we had spent: that gap is real", () => {
      const a = meterAccuracy(meter({ readings: [...week, reading(0, at(47), -120)], use: spend }))!;
      expect(a.weeks[0]).toMatchObject({ readings: 2, worst: 15 }); // 15 points spent and none shown, then 15 out the other way
      expect(a.typical).toBe(15);
    });
    it("gives no figure, not 0, for a week with nothing left to measure", () => {
      const a = meterAccuracy(meter({ readings: [before, reading(0, at(10), -120), reading(60, at(96), -120)], use: spend }))!;
      expect(a).toMatchObject({ typical: null, worst: null, weeks: [{ readings: 0, typical: null, within95: null, worst: null, peakPoints: 60, usdPerPoint: 3.33 }] });
    });
  });
  it("has no figure while the week is still going, or for credits that come back a little at a time", () => {
    expect(meterAccuracy(meter({ readings: [reading(30, 1)], use: [use("a", 5, 2)] }))).toMatchObject({ weeks: [], typical: null });
    expect(meterAccuracy(meter({ provider: "synthetic", window: "synthetic_weekly", readings: [reading(30, 1)] }))).toBeNull();
    expect(WEEK_MS).toBe(168 * HOUR);
  });
});
