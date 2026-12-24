import { describe, expect, it } from "vitest";
import { shareLending, shareTotalProblem, type ShareStep, type ShareWeek } from "../src/index.js";

const HOLD = 95;
const HOURS = 168;

type Rate = (hour: number) => number;
interface Plan {
  shares: Record<string, number>;
  lending: boolean;
  /** Points an hour each company wants for routine work. */
  asks: Record<string, Rate>;
  /** Points an hour of urgent work, which shares never hold. */
  urgent?: Record<string, Rate>;
  outside?: Rate;
}

/**
 * Plays a whole week: `turns` times an hour, every company that wants to work asks the rule, and works only if it may.
 * The rule gets one step an hour, as DR-099 says a caller will pass them; with `exact`, one step a turn.
 */
function play({ shares, lending, asks, urgent = {}, outside = () => 0 }: Plan, turns: number, exact = false) {
  const companies = Object.keys(asks);
  const used: Record<string, number> = Object.fromEntries(companies.map((c) => [c, 0]));
  const waited: Record<string, number> = { ...used };
  const steps: ShareStep[] = [];
  let whole = 0;
  let fullAt: number | null = null;
  for (let hour = 0; hour < HOURS; hour++) {
    let now = { weekLeft: 1 - hour / HOURS, used: {} as Record<string, number>, outside: 0 };
    steps.push(now);
    for (let turn = 0; turn < turns; turn++) {
      const at = hour + turn / turns;
      if (exact && turn) steps.push((now = { weekLeft: 1 - at / HOURS, used: {}, outside: 0 }));
      now.outside += outside(at) / turns;
      whole += outside(at) / turns;
      for (const c of companies) {
        const want = asks[c]!(at) / turns;
        let routine = 0;
        if (want > 0) {
          const { companies: all, spare } = shareLending({ holdAt: HOLD, lending, shares, companies, steps, weekLeft: 1 - at / HOURS });
          const { mayStart, kept } = all[c]!;
          if (!mayStart) waited[c]!++;
          // A real run is about 0.02 points, so the company asks again many times in one turn: it stops where its room ends.
          else routine = Math.min(want, HOLD - whole, kept + (lending ? Math.max(0, spare) : 0));
        }
        const points = routine + (urgent[c]?.(at) ?? 0) / turns;
        now.used[c] = (now.used[c] ?? 0) + points;
        used[c]! += points;
        whole += points;
      }
      if (fullAt === null && whole >= HOLD) fullAt = at;
    }
  }
  return { used, waited, whole, fullAt };
}

describe("the six example weeks in DR-099", () => {
  const shares = { Acme: 50, Birch: 40, Cedar: 10 };
  const busy: Rate = () => 1.2;
  const idle: Rate = () => 0;
  const steady: Rate = () => 0.05;
  const between = (from: number, to: number, rate: number): Rate => (h) => (h >= from && h < to ? rate : 0);
  const weeks: Array<{ name: string; plan: Omit<Plan, "shares" | "lending">; lent: number[]; firm: number[] }> = [
    { name: "Acme is busy, the others do nothing", plan: { asks: { Acme: busy, Birch: idle, Cedar: idle } }, lent: [94, 0, 0], firm: [47.5, 0, 0] },
    { name: "Acme and Birch are busy, Cedar is steady", plan: { asks: { Acme: busy, Birch: busy, Cedar: steady } }, lent: [47.6, 38, 8.4], firm: [47.5, 38, 8.4] },
    { name: "Birch does nothing for four days, then gets busy", plan: { asks: { Acme: busy, Birch: between(96, HOURS, 1.2), Cedar: steady } }, lent: [69, 17.6, 8.4], firm: [47.5, 38, 8.4] },
    { name: "Birch wakes 12 hours before the reset", plan: { asks: { Acme: busy, Birch: between(156, HOURS, 3), Cedar: steady } }, lent: [83, 3.6, 8.4], firm: [47.5, 36, 8.4] },
    { name: "10 points of urgent work for Acme on day 6", plan: { asks: { Acme: busy, Birch: busy, Cedar: steady }, urgent: { Acme: between(120, 130, 1) } }, lent: [57.6, 38, 6.2], firm: [57.5, 38, 6.2] },
    { name: "10 points used outside Boss Man on day 2", plan: { asks: { Acme: busy, Birch: busy, Cedar: steady }, outside: between(24, 34, 1) }, lent: [42.5, 35.8, 6.7], firm: [42.5, 35.7, 6.8] },
  ];
  for (const { name, plan, lent, firm } of weeks) {
    it(name, () => {
      for (const [lending, points] of [[true, lent], [false, firm]] as const) {
        // Every 10 minutes, as DR-099 worked these weeks out.
        const { used, fullAt } = play({ ...plan, shares, lending }, 6);
        if (plan.urgent) expect(Math.floor(fullAt!)).toBe(123);
        // DR-099 gives one decimal, and passing whole hours instead of turns moves a figure by less than a tenth.
        const off = Object.values(used).map((u, i) => Math.abs(u - points[i]!));
        expect(Math.max(...off), `lending ${lending}: ${JSON.stringify(used)}`).toBeLessThan(0.15);
      }
    });
  }

  for (const { name, plan } of weeks) {
    it(`gives everyone the same week when it looks every 10 minutes and the totals are hourly: ${name}`, () => {
      const hourly = play({ ...plan, shares, lending: true }, 6).used;
      // Only with lending on: a firm limit is worked out from the week's totals, so the size of the steps can't change it.
      const exact = play({ ...plan, shares, lending: true }, 6, true).used;
      for (const c of Object.keys(shares)) expect(Math.abs(hourly[c]! - exact[c]!), c).toBeLessThan(0.1);
      // Its promised part: Cedar spreads its work inside its share, so it gets all it asks for until the plan is full.
      if (!plan.urgent && !plan.outside && plan.asks.Cedar === steady)
        for (const used of [hourly, play({ ...plan, shares, lending: false }, 6).used]) expect(used.Cedar).toBeGreaterThan(8.4 - 0.05);
    }, 60_000); // well under a second here; the limit only catches a hang, not a slow machine
  }
});

describe("random weeks", () => {
  // Fixed seed, so a failure repeats.
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;

  it("never holds a company that spreads its work inside its share, whatever the others do", () => {
    let busyWeeks = 0;
    let busyUse = 0;
    // All 3,000 of DR-099's weeks passed when this was written (23 s); 300 keep the run short.
    for (let week = 0; week < 300; week++) {
      const weights = Array.from({ length: 2 + Math.floor(random() * 5) }, () => random() + 0.05);
      const total = weights.reduce((a, b) => a + b, 0);
      const shares = Object.fromEntries(weights.map((w, i) => [i === 0 ? "steady" : `other${i}`, (w / total) * 100]));
      const asks: Record<string, Rate> = {};
      let asked = 0;
      for (const c of Object.keys(shares)) {
        if (c === "steady") {
          const rate = (((shares.steady! / 100) * HOLD) / HOURS) * 0.9;
          asks.steady = () => rate;
          asked += rate * HOURS;
          continue;
        }
        const [from, length, rate] = [random() * HOURS, random() * HOURS, random() * 3];
        asks[c] = (h) => (h >= from && h < from + length ? rate : 0);
        asked += rate * (Math.min(HOURS, from + length) - from);
      }
      // Once an hour, so the steps are exact. (Asking more often than the steps can misplace up to an hour's part of a
      // share, a few hundredths of a point, which may hold a company in the week's very last hour.)
      const { waited, whole } = play({ shares, asks, lending: true }, 1);
      expect(waited.steady, `week ${week}: ${JSON.stringify(shares)}`).toBe(0);
      expect(whole).toBeLessThan(HOLD + 0.001);
      if (asked > HOLD * 1.5) {
        busyWeeks++;
        busyUse += whole;
      }
    }
    // Lending is there so a busy week uses the plan up: DR-099 measured 94.5 points of 95.
    expect(busyWeeks).toBeGreaterThan(5);
    expect(busyUse / busyWeeks).toBeGreaterThan(93.5);
  }, 120_000); // about 2 s here; the limit only catches a hang, not a slow machine
});

describe("the odd cases", () => {
  const at = (week: Partial<ShareWeek>) => shareLending({ holdAt: HOLD, lending: true, shares: {}, companies: ["a", "b", "c"], steps: [], weekLeft: 1, ...week });
  const use = (used: Record<string, number>, outside = 0, weekLeft = 1): ShareStep => ({ weekLeft, used, outside });

  it("decides nothing while a plan has no shares, even a full one", () => {
    const { companies } = at({ steps: [use({ a: 96 })] });
    expect(Object.values(companies).map((c) => [c.mayStart, c.why])).toEqual(Array(3).fill([true, "no_shares"]));
  });

  it("starts every week afresh with the same shares", () => {
    const shares = { a: 50, b: 40, c: 10 };
    expect(at({ shares, steps: [use({ a: 95 })] }).companies.b!.why).toBe("plan_full");
    const fresh = at({ shares });
    expect(Object.values(fresh.companies).map((c) => c.why)).toEqual(["kept", "kept", "kept"]);
    expect(Object.values(fresh.companies).map((c) => c.kept)).toEqual([47.5, 38, 9.5]);
  });

  it("gives what the shares leave to the companies with none, between them, and a new company joins them", () => {
    const { companies } = at({ shares: { a: 60 }, companies: ["a", "b", "c", "new"], steps: [use({ b: 10, c: 5 })] });
    expect(companies.a).toMatchObject({ together: false, line: 57, used: 0 });
    for (const id of ["b", "c", "new"]) expect(companies[id]).toMatchObject({ mayStart: true, together: true, line: 38, used: 15 });
  });

  it("lets anyone borrow the unshared part straight away when every company has a share", () => {
    const week = { shares: { a: 50, b: 20, c: 10 }, steps: [use({ a: 47.5 })] };
    const lent = at(week);
    expect(lent.spare).toBeCloseTo(19);
    expect(lent.companies.a).toMatchObject({ mayStart: true, why: "borrowing" });
    expect(at({ ...week, lending: false }).companies.a).toMatchObject({ mayStart: false, why: "over_share" });
  });

  it("only lets a company with no share borrow when the shares come to 100%", () => {
    const shares = { a: 60, b: 40 };
    expect(at({ shares }).companies.c).toMatchObject({ mayStart: false, why: "over_share", line: 0 });
    expect(at({ shares, weekLeft: 0.9 }).companies.c).toMatchObject({ mayStart: true, why: "borrowing" });
    expect(at({ shares, weekLeft: 0.9, lending: false }).companies.c!.mayStart).toBe(false);
  });

  it("treats a 0% share the same way", () => {
    expect(at({ shares: { a: 60, b: 40, c: 0 } }).companies.c).toMatchObject({ mayStart: false, together: false });
    expect(at({ shares: { a: 60, b: 40, c: 0 }, weekLeft: 0.9 }).companies.c!.mayStart).toBe(true);
  });

  it("still counts what a deleted company used, against the companies with no share", () => {
    const { companies, spare } = at({ shares: { a: 50 }, steps: [use({ gone: 30 })] });
    expect(companies.a!.kept).toBe(47.5);
    expect(companies.b).toMatchObject({ used: 30, kept: 17.5 });
    expect(spare).toBeCloseTo(0);
    expect(companies.gone).toBeUndefined();
  });

  it("holds everyone once the whole plan is at its line, shares or not", () => {
    const { companies } = at({ shares: { a: 50 }, steps: [use({ a: 60, b: 25 }, 10)] });
    expect(Object.values(companies).map((c) => c.why)).toEqual(["plan_full", "plan_full", "plan_full"]);
  });

  it("holds a company inside its share only when its days gone by were lent and nothing is spare", () => {
    const shares = { a: 50, b: 50 };
    // Half the week gone and b idle: b keeps 23.75 of its 47.5, a borrowed the rest. Then b uses what it kept.
    const { companies } = at({ shares, companies: ["a", "b"], weekLeft: 0.5, steps: [use({ a: 71.2 }), use({ b: 23.75 }, 0, 0.5)] });
    expect(companies.b!.mayStart).toBe(true); // 0.05 points are spare, and it is inside its share
    expect(companies.b!.why).toBe("in_share");
    expect(companies.a).toMatchObject({ mayStart: false, why: "over_share" });
    // Urgent work of a's took more than was spare; c still keeps its own part, so b waits and c doesn't.
    const three = at({ shares: { a: 40, b: 40, c: 20 }, weekLeft: 0.5, steps: [use({ a: 66.5 }), use({ b: 19 }, 0, 0.5), use({ a: 1 }, 0, 0.5)] });
    expect(three.companies.b).toMatchObject({ mayStart: false, why: "share_lent" });
    expect(three.companies.c).toMatchObject({ mayStart: true, why: "kept" });
  });

  it("shrinks every share by the same proportion for use outside Boss Man, and never grows one for a reading that falls", () => {
    const shares = { a: 50, b: 40, c: 10 };
    const lines = Object.values(at({ shares, steps: [use({}, 19)] }).companies).map((c) => c.line);
    expect(lines.map((l) => Math.round(l * 10) / 10)).toEqual([38, 30.4, 7.6]);
    expect(at({ shares, steps: [use({}, -20)] }).companies.a!.line).toBe(47.5);
  });

  it("works for one company and for many", () => {
    expect(at({ shares: { a: 100 }, companies: ["a"], steps: [use({ a: 90 })] }).companies.a!.mayStart).toBe(true);
    const many = Array.from({ length: 50 }, (_, i) => `c${i}`);
    const { companies } = at({ shares: Object.fromEntries(many.map((c) => [c, 2])), companies: many });
    expect(Object.values(companies).every((c) => c.mayStart && Math.abs(c.kept - 1.9) < 0.001)).toBe(true);
  });
});

describe("shareTotalProblem", () => {
  it("allows up to 100% and says how much to take off above it", () => {
    expect(shareTotalProblem([])).toBeNull();
    expect(shareTotalProblem([60, 40])).toBeNull();
    expect(shareTotalProblem([60, 50])).toBe("These shares add up to 110%. Take off 10% so they come to 100% or less.");
  });
});
