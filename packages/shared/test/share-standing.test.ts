// BOS-4676 (DR-099): the week so far hour by hour, and which company's routine work waits. Every time is counted from a pinned clock.
import { describe, expect, it } from "vitest";
import { meterStanding, shareMeter, shareMeterWeek, type MeterInput, type MeterShareWeek, type PlanReading, type PlanUse, type SharePlan } from "../src/index.js";

const HOUR = 3_600_000;
const NOW = new Date("2031-03-14T12:00:00Z");
/** The week began 120.5 hours ago, so the last hour is only half gone. */
const LEFT = 47.5;
const GONE = 168 - LEFT;
const ago = (hours: number) => new Date(NOW.getTime() - hours * HOUR);
const reading = (points: number, hoursAgo: number, resetsIn = LEFT, lastHoursAgo = hoursAgo): PlanReading => ({ utilization: points / 100, resetsAt: ago(-resetsIn), at: ago(hoursAgo), lastAt: ago(lastHoursAgo) });
const use = (companyId: string | null, dollars: number, hoursAgo: number, model = "claude-opus-5-5"): PlanUse => ({ at: ago(hoursAgo), companyId, model, weight: dollars * 1e6 });
const meter = (over: Partial<MeterInput>): MeterInput => ({ window: "seven_day", provider: "anthropic", readings: [], use: [], since: ago(30 * 24), now: NOW, reported: [over.window ?? "seven_day"], ...over });
const plan = (shares: Record<string, number>, over: Partial<SharePlan> = {}): SharePlan => ({ holdAt: 95, lending: true, shares, companies: ["a", "b", "c"], ...over });

/** Three full weeks before this one at $10 a point, so the plan's rate is known: normal 1, slow 1/1.6. */
function history(perPoint = () => 10): { readings: PlanReading[]; use: PlanUse[] } {
  const out = { readings: [] as PlanReading[], use: [] as PlanUse[] };
  for (let w = 1; w <= 3; w++) {
    const start = GONE + w * 168;
    for (let i = 1; i <= 10; i++) {
      out.use.push(use("a", 5 * perPoint(), start - i * 12 + 1));
      out.readings.push(reading(i * 5, start - i * 12, -(start - 168)));
    }
  }
  return out;
}
const withHistory = (now: { readings: PlanReading[]; use: PlanUse[] }, h = history()) => meter({ readings: [...h.readings, ...now.readings], use: [...h.use, ...now.use] });
const totals = (w: MeterShareWeek) => {
  const by: Record<string, number> = { outside: 0 };
  for (const s of w.steps) {
    by.outside! += s.outside ?? 0;
    for (const [id, p] of Object.entries(s.used)) by[id] = (by[id] ?? 0) + p;
  }
  return Object.fromEntries(Object.entries(by).map(([id, p]) => [id, Number(p.toFixed(6))]));
};
const at = (hoursAgo: number) => Math.floor(GONE - hoursAgo);

describe("the week so far, hour by hour", () => {
  it("adds up to exactly the parts and the outside use the card gives, each in the hour it happened", () => {
    const m = withHistory({
      readings: [reading(10, 100), reading(25, 80), reading(26, 60), reading(40, 0.1)],
      use: [use("a", 100, 100.2), use("b", 60, 50), use("a", 37, 30), use(null, 13, 20), use("b", 5, 2)],
    });
    const card = shareMeter(m)!;
    const week = shareMeterWeek(m)!;
    expect(card.outside).toBeGreaterThan(0);
    expect(totals(week)).toEqual({ outside: card.outside / 10, "(deleted)": 0, ...Object.fromEntries(card.parts.map((p) => [p.companyId ?? "(deleted)", p.share / 10])) });
    // $100 and $37 of company a's work, in their own hours; the unexplained rise in the hour it was seen.
    const a = card.parts.find((p) => p.companyId === "a")!.share / 10;
    expect(week.steps[at(100.2)]!.used.a).toBeCloseTo((a * 100) / 137, 9);
    expect(week.steps[at(30)]!.used.a).toBeCloseTo((a * 37) / 137, 9);
    expect(week.steps[at(80)]!.outside).toBeCloseTo(card.outside / 10, 9);
  });

  it("goes hour by hour from the reset, with the unfinished hour as its own step", () => {
    const week = shareMeterWeek(meter({ readings: [reading(20, 0.1)], use: [use("a", 100, 0.2)] }))!;
    expect(week.steps).toHaveLength(121);
    expect(week.steps[0]!.weekLeft).toBe(1);
    expect(week.steps[1]!.weekLeft).toBeCloseTo(167 / 168, 12);
    expect(week.steps[120]!.used).toEqual({ a: 20 });
    expect(week.weekLeft).toBeCloseTo(LEFT / 168, 12);
    expect(week.weekEndsAt).toEqual(ago(-LEFT));
  });

  it("puts what was used before our first run in the hours the meter rose", () => {
    const week = shareMeterWeek(meter({ readings: [reading(10, 90), reading(30, 40)] }))!;
    expect(totals(week)).toEqual({ outside: 30 });
    expect(week.steps[at(90)]!.outside).toBeCloseTo(10, 9);
    expect(week.steps[at(40)]!.outside).toBeCloseTo(20, 9);
  });

  it("adds work since an old reading to the company that did it, at the slow rate, and never divides the read part again", () => {
    const m = withHistory({ readings: [reading(20, 10)], use: [use("a", 200, 60), use("b", 80, 5)] });
    // $80 at the slow rate, $16 a point. The card's own estimate uses the normal rate and divides the whole by cost.
    expect(totals(shareMeterWeek(m)!)).toEqual({ outside: 0, a: 20, b: 5 });
    expect(shareMeter(m)!.parts).toEqual([{ companyId: "a", share: 200 }, { companyId: "b", share: 80 }]);
    // Within the hour the reading is fresh and counts by itself.
    const fresh = withHistory({ readings: [reading(20, 0.9)], use: [use("a", 200, 60), use("b", 80, 0.5)] });
    expect(totals(shareMeterWeek(fresh)!)).toEqual({ outside: 0, a: 20 });
  });

  it("counts runs going at the slow rate, now, and only on the meters their model counts on", () => {
    const m = withHistory({ readings: [reading(20, 0.1)], use: [use("a", 200, 60)] });
    const going = [{ companyId: "b", model: "claude-opus-5-5", weight: 32e6 }, { companyId: "b", model: "claude-opus-5-5", weight: -5e6 }];
    const week = shareMeterWeek(m, { going })!;
    expect(totals(week)).toEqual({ outside: 0, a: 20, b: 2 });
    expect(week.steps.at(-1)!.used.b).toBeCloseTo(2, 9);
    expect(totals(shareMeterWeek({ ...m, window: "seven_day_overage_included" }, { going })!).b).toBeUndefined();
  });

  it("adds nothing it would have to guess before the plan's rate is known", () => {
    const m = meter({ readings: [reading(20, 10)], use: [use("a", 200, 60), use("b", 80, 5)] });
    expect(totals(shareMeterWeek(m, { going: [{ companyId: "b", model: null, weight: 50e6 }] })!)).toEqual({ outside: 0, a: 20, b: 0 });
  });

  it("starts empty after the reset, with no reading since, however many weeks ago that was", () => {
    for (const weeks of [0, 1, 3]) {
      const h = history();
      const m = { ...withHistory({ readings: [reading(80, 20)], use: [use("a", 800, 30)] }, h), now: ago(-(LEFT + 24 + weeks * 168)), since: ago(300 * 24) };
      const week = shareMeterWeek(m)!;
      expect(week.readPoints).toBe(0);
      expect(totals(week)).toEqual({ outside: 0 });
      expect(week.weekEndsAt).toEqual(ago(-(LEFT + (weeks + 1) * 168)));
      expect(week.steps).toHaveLength(24);
    }
  });

  it("is nothing for a 5-hour window or credits that come back a little at a time", () => {
    expect(shareMeterWeek(meter({ window: "five_hour", readings: [reading(20, 0.1, 3)] }))).toBeNull();
    expect(shareMeterWeek(meter({ provider: "synthetic", window: "synthetic_weekly", readings: [reading(20, 0.1)] }))).toBeNull();
    expect(shareMeterWeek(meter({}))).toBeNull();
  });
});

describe("who waits", () => {
  const busy = (points: number, hoursAgo = 0.1) => withHistory({ readings: [reading(points, hoursAgo)], use: [use("a", points * 10, 60)] });
  const held = (m: MeterInput, p: SharePlan, going: Parameters<typeof meterStanding>[2] = []) => Object.fromEntries(Object.entries(meterStanding(m, p, going)!.companies).map(([id, s]) => [id, s.held]));

  it("a company over its share, once nothing is spare; the others start", () => {
    const shares = { a: 20, b: 80 };
    // 60 of 95 used. Birch's 76 points less the days gone (28.3%) leaves 21.5 kept, so 13.5 are spare: Acme borrows.
    expect(meterStanding(busy(60), plan(shares))!.companies.a).toMatchObject({ held: null, inside: false, why: "borrowing", used: 60, line: 19 });
    expect(held(busy(74), plan(shares))).toEqual({ a: "over_share", b: null, c: "over_share" });
    expect(held(busy(60), plan(shares, { lending: false }))).toEqual({ a: "over_share", b: null, c: "over_share" });
    expect(meterStanding(busy(60), plan(shares))!.companies.b).toMatchObject({ held: null, inside: true });
  });

  it("nobody while the plan has no shares, or once the whole plan is at its hold line", () => {
    expect(held(busy(94), plan({}))).toEqual({ a: null, b: null, c: null });
    expect(held(busy(95), plan({ a: 20, b: 80 }))).toEqual({ a: null, b: null, c: null });
  });

  it("the company over its share, not the others, when only the runs going would fill the plan", () => {
    const going = [{ companyId: "a", model: "claude-opus-5-5", weight: 100e6 }];
    expect(held(busy(94), plan({ a: 50, b: 40, c: 10 }), going)).toEqual({ a: "over_share", b: null, c: null });
  });

  it("counts the runs already going, and shows the page only what the meter has seen", () => {
    const p = plan({ a: 65, b: 35 }, { lending: false });
    expect(held(busy(60), p).a).toBeNull(); // 61.75 is its share
    const s = meterStanding(busy(60), p, [{ companyId: "a", model: "claude-opus-5-5", weight: 32e6 }])!.companies.a!;
    expect(s).toMatchObject({ held: "over_share", used: 60 });
  });

  it("isn't sure enough to hold on an old reading and dear work since", () => {
    // The plan's points have cost from $1.05 up. $4.55 of work since is 4.3 points at the lowest price, about 1 at the slow rate.
    const prices = [1.05, 2, 2.6, 3, 4.55];
    let i = 0;
    const h = history(() => prices[i++ % prices.length]!);
    const p = plan({ a: 65, b: 35 }, { lending: false });
    const week = (hoursAgo: number, points: number) => withHistory({ readings: [reading(points, hoursAgo)], use: [use("a", points * 2.6, 60), use("a", 4.55, Math.min(hoursAgo, 5) - 0.05)] }, h);
    expect(shareMeter(week(6, 60))!.total).toBeGreaterThan(615); // the card's own estimate is over the line
    expect(held(week(6, 60), p).a).toBeNull();
    expect(held(week(0.1, 63), p).a).toBe("over_share"); // a fresh reading over it is enough
  });

  it("holds nobody on outside use that may have been their own", () => {
    // 30 points nobody's runs explain. Were they outside use, the plan would shrink to 65 and Acme's half to 32.5.
    const m = withHistory({ readings: [reading(35, 100), reading(65, 80), reading(65.4, 0.1)], use: [use("a", 350, 110)] });
    const p = plan({ a: 80, b: 20 }, { lending: false });
    expect(shareMeter(m)!.outside).toBeGreaterThan(250);
    expect(held(m, p).a).toBeNull();
    const half = plan({ a: 50, b: 50 }, { lending: false });
    expect(meterStanding(m, half)!.companies.a).toMatchObject({ why: "over_share", held: "over_share" });
    // The other way round: over its share only if the unexplained rise were its own.
    const wide = plan({ a: 60, b: 40 }, { lending: false });
    expect(meterStanding(m, wide)!.companies.a!.used).toBeLessThan(meterStanding(m, wide)!.companies.a!.line);
    expect(held(m, wide).a).toBeNull();
  });

  it("nobody just after the reset, with the clock the only thing that moved", () => {
    const m = busy(74);
    const p = plan({ a: 20, b: 80 }, { companies: ["a", "b"] });
    expect(held(m, p).a).toBe("over_share");
    expect(meterStanding(m, p)!.weekEndsAt).toEqual(ago(-LEFT));
    expect(held({ ...m, now: ago(-LEFT) }, p)).toEqual({ a: null, b: null });
  });
});
