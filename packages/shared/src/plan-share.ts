// BOS-4674 (DR-099): each company's part of a subscription's own weekly reading. The providers report one figure for the
// whole account; this splits it by what each company's runs would have cost at list price since the window started. Pure
// (no database): the Funding card and the scheduler both read it through apps/server/src/services/plan-share.ts, so the page
// and a hold start from the same figures.
import { antigravityModelGroup, isInfiniteModel } from "./funding.js";
import { standardCostMicros, type RunTokens } from "./list-price.js";
import { isMadeUpReading, windowHasReset } from "./quota.js";
import type { ShareStep } from "./share-lending.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const WEEK_MS = 7 * DAY;

/** One level of a meter: `at` is when it was first seen, `lastAt` when it was last seen (a level is reported many times). */
export type PlanReading = { utilization: number; resetsAt: Date | null; at: Date; lastAt: Date };
/** Work done on the plan: `weight` is micro-dollars at list price. `companyId` null: a company that has been deleted. */
export type PlanUse = { at: Date; companyId: string | null; model: string | null; weight: number };

/** The length a provider's own key states ("300_min", "seven_day_…", "gemini.weekly"), or null when it states none. */
function statedLengthMs(key: string): number | null {
  const m = /(?:^|[._])(\d+|five|seven)_(min|hour|day)/.exec(key);
  if (m) return (m[1] === "five" ? 5 : m[1] === "seven" ? 7 : Number(m[1])) * (m[2] === "min" ? 60_000 : m[2] === "hour" ? HOUR : DAY);
  return /(?:^|[._])week(?:ly)?(?:$|[._])/.test(key) ? WEEK_MS : null;
}

/**
 * How long a usage window is, or null while it can't be told. The key may state it; a key that doesn't is measured from the
 * readings: a reset seen N days ahead means the window is at least N days long. So a plan nobody has met yet works too.
 */
export function windowLengthMs(key: string, readings: readonly PlanReading[]): number | null {
  const lead = readings.reduce((n, r) => (r.resetsAt && !isMadeUpReading({ observedAt: r.at, resetsAt: r.resetsAt }) ? Math.max(n, r.resetsAt.getTime() - r.at.getTime()) : n), 0);
  const stated = statedLengthMs(key);
  // An hour of room: the provider's clock and ours differ a little.
  if (stated !== null && lead <= stated + HOUR) return stated;
  if (lead > WEEK_MS + HOUR) return lead;
  return lead > 5 * DAY ? WEEK_MS : null;
}

export const isWeeklyMeter = (key: string, readings: readonly PlanReading[]): boolean => windowLengthMs(key, readings) === WEEK_MS;

const googleGroupOf = (key: string) => /^([a-z0-9_]+)\.(?:five_hour|weekly)$/.exec(key)?.[1];

/**
 * Whether a run on this model counts on this meter: a per-model week counts that model's runs, a Google group its own (a
 * group Google adds later too). The scheduler's hold asks this too, so a page and a hold agree. A model whose Google group
 * isn't known counts on every group, and so does one whose group is not among `reported`, the limits in the account's latest
 * report: Google may have renamed it, or an older runner left it out, and a run must never go uncounted (BOS-4098).
 */
export function countsOnMeter(key: string, model: string | null, reported: readonly string[]): boolean {
  if (isInfiniteModel(model)) return false; // spends none of the plan (BOS-279)
  const group = googleGroupOf(key);
  if (group) {
    const own = antigravityModelGroup(model);
    return own === null || own === group || !reported.some((k) => googleGroupOf(k) === own);
  }
  const family = /overage_included/.test(key) ? "fable" : /fable|opus|sonnet|haiku/.exec(key)?.[0];
  return !family || !!model?.toLowerCase().includes(family);
}

export type UseRow = { at: Date; companyId: string | null; model: string | null; costMicros: number | null; tokens: RunTokens };

const kindWeight = (t: RunTokens) => t.input + 0.1 * t.cacheRead + 1.25 * t.cacheWrite + 5 * t.output;

/**
 * What each piece of work weighs: its recorded list-price cost, else its tokens at the model's price, else its tokens
 * weighted by kind. The last has no money in it, so it is brought to the scale of the plan's priced tokens.
 */
export function weighUse(rows: readonly UseRow[], provider: string | null): PlanUse[] {
  let priced = 0;
  let pricedKinds = 0;
  const cost = rows.map((r) => {
    if (r.costMicros) return r.costMicros;
    const c = standardCostMicros(r.model, r.tokens, provider);
    if (c) {
      priced += c;
      pricedKinds += kindWeight(r.tokens);
    }
    return c;
  });
  // With nothing priced to compare with: $3 per million input tokens, a mid-range model.
  const perKind = pricedKinds > 0 ? priced / pricedKinds : 3;
  return rows.map((r, i) => ({ at: r.at, companyId: r.companyId, model: r.model, weight: cost[i] ?? kindWeight(r.tokens) * perKind }));
}

/** A rise of the meter between two readings and what our own runs spent meanwhile. */
type Rise = { rise: number; weight: number; at: number };
/** The meter reports whole points, so a smaller rise is mostly rounding. */
const RISE_STEP = 0.05;
const ROUNDING = 0.01;

/** Our use in time order with its running total, so what was spent between two moments doesn't walk a month of runs each time. */
type Ledger = { times: number[]; sums: number[] };
function ledgerOf(use: readonly PlanUse[]): Ledger {
  const sorted = [...use].sort((a, b) => a.at.getTime() - b.at.getTime());
  let sum = 0;
  return { times: sorted.map((u) => u.at.getTime()), sums: [0, ...sorted.map((u) => (sum += u.weight))] };
}
/** How many pieces of work were done up to and including this moment. */
function countUpTo({ times }: Ledger, t: number): number {
  let lo = 0;
  let hi = times.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
/** What was spent after `from`, up to and including `to`. */
function spent(l: Ledger, from: number, to: number): number {
  const [a, b] = [countUpTo(l, from), countUpTo(l, to)];
  return b > a ? l.sums[b]! - l.sums[a]! : 0;
}

/** One window's rises of at least 5 points. `from` null: our use isn't kept back to the window's start, so the first reading is the base. */
function risesOf(readings: readonly PlanReading[], use: Ledger, from: Date | null): Rise[] {
  const out: Rise[] = [];
  let base = from ? { at: from.getTime(), u: 0 } : null;
  for (const r of readings) {
    // A fall is the provider giving some of the week back: count on from there.
    if (!base || base.u - r.utilization >= RISE_STEP) base = { at: r.at.getTime(), u: r.utilization };
    else if (r.utilization - base.u >= RISE_STEP - 1e-6) {
      out.push({ rise: r.utilization - base.u, weight: Math.max(0, spent(use, base.at, r.at.getTime())), at: r.at.getTime() });
      base = { at: r.at.getTime(), u: r.utilization };
    }
  }
  return out;
}

const quantile = (values: readonly number[], q: number): number => {
  const v = [...values].sort((a, b) => a - b);
  const i = (v.length - 1) * q;
  const lo = Math.floor(i);
  return v[lo]! + (v[Math.min(lo + 1, v.length - 1)]! - v[lo]!) * (i - lo);
};

/**
 * What the plan normally does: `perMicro` is the rise per micro-dollar, `level` how many times that counts as outside use.
 * `slowPerMicro` is a rate the plan is rarely slower than: what work the meter hasn't shown yet has surely used.
 */
export type PlanNorm = { perMicro: number; level: number; slowPerMicro: number; rises: number };
const MIN_RISES = 5;
/**
 * The least that counts as "well above". Claude Max 2 cost $8.41 per point one week and $13.26 the next with no outside use
 * known (BOS-4672): 1.58 times. A smaller level would call our own use outside use.
 */
export const OUTSIDE_LEVEL_MIN = 1.6;
const OUTSIDE_LEVEL_MAX = 4;

/** The normal rise per dollar (the median) and the plan's own swing (9 rises in 10 are within `level` times it); null: too few rises. */
export function learnNorm(rises: ReadonlyArray<Omit<Rise, "at">>): PlanNorm | null {
  const per = rises.filter((r) => r.weight > 0).map((r) => r.rise / r.weight);
  if (per.length < MIN_RISES) return null;
  const perMicro = quantile(per, 0.5);
  const level = Math.min(OUTSIDE_LEVEL_MAX, Math.max(OUTSIDE_LEVEL_MIN, quantile(per, 0.9) / perMicro));
  return { perMicro, level, slowPerMicro: Math.min(quantile(per, 0.1), perMicro / level), rises: per.length };
}

/**
 * Before the norm is known: no plan gives a whole week for under $10 at list price, so a rise our runs could only explain
 * above that rate is outside use. It keeps a plan that was half used when it was added from being counted as ours.
 */
const BEFORE_NORM = { perMicro: 1 / 10_000_000, level: 1 };

/**
 * The readings by window, oldest window first, each in the order its levels were seen. Resets close together are one
 * window: a provider's reset time wobbles by seconds, and an idle plan's slides forward until its first use.
 */
function byWindow(readings: readonly PlanReading[]): Array<{ end: Date; readings: PlanReading[] }> {
  const out: Array<{ end: Date; readings: PlanReading[] }> = [];
  for (const r of readings.filter((x) => x.resetsAt).sort((a, b) => a.resetsAt!.getTime() - b.resetsAt!.getTime())) {
    const last = out[out.length - 1];
    if (last && r.resetsAt!.getTime() - last.end.getTime() <= 12 * HOUR) {
      last.end = r.resetsAt!;
      last.readings.push(r);
    } else out.push({ end: r.resetsAt!, readings: [r] });
  }
  for (const w of out) w.readings.sort((a, b) => a.at.getTime() - b.at.getTime());
  return out;
}

export type MeterInput = {
  window: string;
  provider: string | null;
  /** Every level seen, all windows. Readings Boss Man wrote itself (BOS-463) are left out by the caller or here. */
  readings: readonly PlanReading[];
  use: readonly PlanUse[];
  /** `use` is complete from here on. */
  since: Date;
  now: Date;
  /** Every limit in the account's latest report, this one included or not: see `countsOnMeter`. */
  reported: readonly string[];
};

/** Synthetic's credits come back a little at a time: no reset, so no weeks to compare. */
const isRolling = (provider: string | null) => provider === "synthetic";

function prepare(m: MeterInput) {
  const readings = m.readings.filter((r) => !isMadeUpReading({ observedAt: r.at, resetsAt: r.resetsAt }));
  const use = m.use.filter((u) => u.at <= m.now && countsOnMeter(m.window, u.model, m.reported));
  const ledger = ledgerOf(use);
  const windows = isRolling(m.provider)
    ? []
    : byWindow(readings).map((g) => {
        const start = new Date(g.end.getTime() - WEEK_MS);
        const kept = start >= m.since;
        return { ...g, start, rises: risesOf(kept ? g.readings : g.readings.filter((r) => r.at >= m.since), ledger, kept ? start : null) };
      });
  return { readings, use, ledger, windows };
}

/** Shares in tenths of a point that add up to `total` exactly: the largest remainders take what rounding leaves. */
function tenths(weights: readonly number[], total: number): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  const exact = weights.map((w) => (sum > 0 ? (w / sum) * total : 0));
  const out = exact.map(Math.floor);
  const order = exact.map((e, i) => [e - Math.floor(e), i] as const).sort((a, b) => b[0] - a[0]);
  let left = sum > 0 ? total - out.reduce((a, b) => a + b, 0) : 0;
  for (const [, i] of order) if (left-- > 0) out[i]!++;
  return out;
}

export type MeterShare = {
  window: string;
  /** "estimated": the reading is old and was moved forward by the runs since. "reset": the week has reset since the reading. */
  state: "read" | "estimated" | "reset";
  readAt: string;
  resetsAt: string | null;
  /** Every figure is in tenths of a point of the plan's own scale, so the parts plus `outside` are `total` exactly. */
  total: number;
  parts: Array<{ companyId: string | null; share: number }>;
  outside: number;
  /** Too few readings yet to tell outside use from our own. */
  learning: boolean;
};

/** A reading older than this, with runs since, is moved forward. */
export const OLD_READING_MS = HOUR;

/** Outside use and when it was seen. */
type OutsidePart = { at: number; u: number };

/** One meter's current week as its latest reading gives it: what `shareMeter` and `shareMeterWeek` both start from. */
function currentWeek(m: MeterInput) {
  if (!isWeeklyMeter(m.window, m.readings)) return null;
  const { readings, use, ledger, windows } = prepare(m);
  if (!readings.length) return null;
  const latest = readings.reduce((a, b) => (b.lastAt > a.lastAt ? b : a));
  const rolling = isRolling(m.provider);
  const start = (rolling || !latest.resetsAt ? latest.lastAt : latest.resetsAt).getTime() - WEEK_MS;
  const readAt = latest.lastAt.getTime();
  const own = Math.max(0, spent(ledger, start, readAt));
  const norm = learnNorm(windows.flatMap((w) => w.rises));
  // Outside use: the rises well above what our runs explain. Never more than the whole week leaves unexplained, so a long
  // run whose cost is only recorded when it ends doesn't count as outside use.
  const current = windows.find((w) => w.readings.includes(latest));
  const { perMicro: normal, level } = norm ?? BEFORE_NORM;
  let outside = current && own > 0 ? 0 : latest.utilization;
  const outsideAt: OutsidePart[] = [];
  if (current && own > 0)
    for (const r of current.rises) {
      const expected = r.weight * normal;
      if (r.rise > expected * level + ROUNDING) {
        outside += r.rise - expected;
        outsideAt.push({ at: r.at, u: r.rise - expected });
      }
    }
  const spotted = outside;
  outside = Math.min(outside, Math.max(0, latest.utilization - own * normal));
  if (spotted > 0) for (const p of outsideAt) p.u *= outside / spotted;
  // A plan added part way through its week: what the first reading ever already showed, less our runs before it, was used
  // elsewhere, however much our own runs have spent since.
  const first = readings.reduce((a, b) => (b.at < a.at ? b : a));
  if (current?.readings.includes(first) && first.utilization >= RISE_STEP) {
    const before = first.utilization - Math.max(0, spent(ledger, start, first.at.getTime())) * normal;
    if (before > outside) outsideAt.push({ at: first.at.getTime(), u: before - outside });
    outside = Math.min(latest.utilization, Math.max(outside, before));
  }
  return { latest, readAt, start, use, ledger, current, own, norm, outside, outsideAt, rolling, reset: !rolling && windowHasReset(latest.resetsAt, m.now) };
}

/** `total` divided by cost between the companies that worked after `start`, up to and including `until`, after what was used outside. */
function divide(use: readonly PlanUse[], start: number, until: number, total: number, outside: number) {
  const byCompany = new Map<string | null, number>(); // not state: a local built and returned within this call
  for (const u of use) if (u.at.getTime() > start && u.at.getTime() <= until) byCompany.set(u.companyId, (byCompany.get(u.companyId) ?? 0) + u.weight);
  // A correction to a run from before the window can leave a company below nothing: it has used none.
  const rows = [...byCompany.entries()].filter(([, w]) => w > 0).sort((a, b) => b[1] - a[1]);
  const totalTenths = Math.round(total * 1000);
  const outsideTenths = rows.length ? Math.min(totalTenths, Math.round(outside * 1000)) : totalTenths;
  const shares = tenths(rows.map(([, w]) => w), totalTenths - outsideTenths);
  return { total: totalTenths, outside: outsideTenths, parts: rows.map(([companyId, weight], i) => ({ companyId, weight, share: shares[i]! })) };
}

/** Each company's part of one weekly meter now; null when it isn't a weekly meter or has never been read. */
export function shareMeter(m: MeterInput): MeterShare | null {
  const w = currentWeek(m);
  if (!w) return null;
  const { latest, readAt, start, use, ledger, own, norm, outside } = w;
  const base = { window: m.window, readAt: latest.lastAt.toISOString(), resetsAt: latest.resetsAt?.toISOString() ?? null };
  if (w.reset) return { ...base, state: "reset", total: 0, parts: [], outside: 0, learning: false };

  const since = Math.max(0, spent(ledger, readAt, m.now.getTime()));
  const perMicro = norm?.perMicro ?? (own > 0 ? (latest.utilization - outside) / own : 0);
  const forward = !w.rolling && m.now.getTime() - readAt > OLD_READING_MS && since > 0 && perMicro > 0;
  const total = Math.max(latest.utilization, forward ? Math.min(1, latest.utilization + since * perMicro) : 0);
  const d = divide(use, start, forward ? m.now.getTime() : readAt, total, outside);
  return { ...base, state: forward ? "estimated" : "read", total: d.total, parts: d.parts.map(({ companyId, share }) => ({ companyId, share })), outside: d.outside, learning: !norm && own > 0 };
}

/** A key no company's id can be: a deleted company's use, which counts with the companies that have no share. */
const DELETED_KEY = "(deleted)";

/** What a hold also has to count, or to leave out, beside what the meter has reported. */
export type WeekCase = {
  /** Work under way that has no cost recorded yet: its likely `weight` in micro-dollars at list price. */
  going?: ReadonlyArray<Omit<PlanUse, "at">>;
  /** Count what looks like outside use as our companies' own, in case it was wrongly spotted. */
  outsideIsOurs?: boolean;
};

/** One weekly meter's week so far, as `shareLending` takes it. */
export type MeterShareWeek = {
  window: string;
  /** The latest reading in points; 0 once the week has reset since. */
  readPoints: number;
  /** When this week ends. */
  weekEndsAt: Date;
  weekLeft: number;
  /** An hour each from the week's start, the last one up to now. */
  steps: ShareStep[];
};

/**
 * The week so far, hour by hour, for deciding who waits. Up to the latest reading the steps add up to exactly the parts and
 * the outside use `shareMeter` gives for that reading. Work the meter hasn't shown yet (runs going, and runs since an old
 * reading) is added to the company that did it, at the plan's slow rate, and never divides again what was already read: a
 * guess must not put a company over its share. With too few readings to know a rate it counts as nothing.
 * Null for a meter with no weekly reset to count from.
 */
export function shareMeterWeek(m: MeterInput, how: WeekCase = {}): MeterShareWeek | null {
  const w = currentWeek(m);
  if (!w || w.rolling || !w.latest.resetsAt) return null;
  const now = m.now.getTime();
  const resetsAt = w.latest.resetsAt.getTime();
  const end = w.reset ? resetsAt + (Math.floor((now - resetsAt) / WEEK_MS) + 1) * WEEK_MS : resetsAt;
  const start = end - WEEK_MS;
  const weekLeft = (t: number) => Math.max(0, Math.min(1, (end - t) / WEEK_MS));
  const steps = Array.from({ length: Math.max(1, Math.ceil((now - start) / HOUR)) }, (_, i) => ({ weekLeft: weekLeft(start + i * HOUR), used: {} as Record<string, number>, outside: 0 }));
  const stepAt = (t: number) => steps[Math.max(0, Math.min(steps.length - 1, Math.floor((t - start) / HOUR)))]!;
  const add = (t: number, companyId: string | null, points: number) => {
    const { used } = stepAt(t);
    const key = companyId ?? DELETED_KEY;
    used[key] = (used[key] ?? 0) + points;
  };

  if (!w.reset) {
    const d = divide(w.use, start, w.readAt, w.latest.utilization, how.outsideIsOurs ? 0 : w.outside);
    const perWeight = new Map(d.parts.map((p) => [p.companyId, p.share / 10 / p.weight]));
    for (const u of w.use) if (u.at.getTime() > start && u.at.getTime() <= w.readAt) add(u.at.getTime(), u.companyId, u.weight * (perWeight.get(u.companyId) ?? 0));
    // None of our work to go by: it was all used elsewhere, as the meter rose.
    let level = 0;
    const seen = w.outsideAt.length ? w.outsideAt : (w.current?.readings ?? []).map((r) => ({ at: r.at.getTime(), u: Math.max(0, r.utilization - level), next: (level = Math.max(level, r.utilization)) }));
    const all = seen.reduce((sum, p) => sum + p.u, 0);
    if (all > 0) for (const p of seen) stepAt(p.at).outside += (p.u / all) * (d.outside / 10);
    else stepAt(w.readAt).outside += d.outside / 10;
  }
  const slow = 100 * (w.norm?.slowPerMicro ?? 0);
  const from = Math.max(start, w.readAt);
  if (now - w.readAt > OLD_READING_MS) for (const u of w.use) if (u.at.getTime() > from) add(u.at.getTime(), u.companyId, u.weight * slow);
  for (const g of how.going ?? []) if (countsOnMeter(m.window, g.model, m.reported)) add(now, g.companyId, Math.max(0, g.weight) * slow);
  return { window: m.window, readPoints: w.reset ? 0 : w.latest.utilization * 100, weekEndsAt: new Date(end), weekLeft: weekLeft(now), steps };
}

export type WeekAccuracy = {
  start: string;
  end: string;
  /** How many readings the error is measured at: see `meterAccuracy` for the ones left out. */
  readings: number;
  /** The plan's highest reading that week, in points, and our own list-price cost up to it. */
  peakPoints: number;
  costUsd: number;
  usdPerPoint: number | null;
  /** How far a company's part can be from the plan's own meter, in points: see `meterAccuracy`. Null: no reading to measure it at. */
  typical: number | null;
  within95: number | null;
  worst: number | null;
  /** How far the peak was from what the other weeks' normal rate gives for the same cost, in points; null with too few rises. */
  rateMiss: number | null;
};
export type MeterAccuracy = {
  window: string;
  weeks: WeekAccuracy[];
  typical: number | null;
  worst: number | null;
  /** The normal cost of a point, and how many times the normal rise counts as outside use. */
  norm: { usdPerPoint: number; outsideLevel: number; rises: number } | null;
};

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * The split's error against the plan's own meter, for every full week the readings still cover. At each reading, the week
 * is cut in two: the split says the work up to then used "cost so far / the week's cost" of the peak; the meter says how
 * much it really used. The gap is the error two companies would see if one worked before that moment and the other after.
 */
export function meterAccuracy(m: MeterInput): MeterAccuracy | null {
  if (isRolling(m.provider) || !isWeeklyMeter(m.window, m.readings)) return null;
  const { ledger, windows } = prepare(m);
  const all: number[] = [];
  const weeks: WeekAccuracy[] = [];
  const firstRead = Math.min(...m.readings.map((r) => r.at.getTime()));
  for (const w of windows) {
    if (w.end > m.now || w.start < m.since || w.start.getTime() < firstRead) continue; // not over yet, partly pruned, or the plan was added during it
    const peak = w.readings.reduce((a, b) => (b.utilization > a.utilization ? b : a));
    const cost = spent(ledger, w.start.getTime(), peak.at.getTime());
    if (peak.utilization < RISE_STEP || cost <= 0) continue; // nothing to compare
    // Two kinds of reading are 0 out whatever the split does, and would make it look better than it is: the peak itself, and
    // 0% before our first run of the week. A 0% after we had spent stays: that gap is real.
    const errors = w.readings
      .filter((r) => r.at < peak.at)
      .map((r) => ({ u: r.utilization, used: spent(ledger, w.start.getTime(), r.at.getTime()) }))
      .filter((r) => r.u > 0 || r.used > 0)
      .map((r) => 100 * Math.abs(peak.utilization * (r.used / cost) - r.u));
    all.push(...errors);
    const others = learnNorm(windows.filter((o) => o !== w).flatMap((o) => o.rises));
    weeks.push({
      start: w.start.toISOString(),
      end: w.end.toISOString(),
      readings: errors.length,
      peakPoints: round1(peak.utilization * 100),
      costUsd: Math.round(cost / 1e4) / 100,
      usdPerPoint: Math.round(cost / (peak.utilization * 100) / 1e4) / 100,
      typical: errors.length ? round1(quantile(errors, 0.5)) : null,
      within95: errors.length ? round1(quantile(errors, 0.95)) : null,
      worst: errors.length ? round1(Math.max(...errors)) : null,
      rateMiss: others ? round1(100 * Math.abs(cost * others.perMicro - peak.utilization)) : null,
    });
  }
  const norm = learnNorm(windows.flatMap((w) => w.rises));
  return {
    window: m.window,
    weeks,
    typical: all.length ? round1(quantile(all, 0.5)) : null,
    worst: all.length ? round1(Math.max(...all)) : null,
    norm: norm ? { usdPerPoint: Math.round(1 / norm.perMicro / 1e6) / 100, outsideLevel: Math.round(norm.level * 100) / 100, rises: norm.rises } : null,
  };
}
