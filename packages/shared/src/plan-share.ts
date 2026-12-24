// BOS-4674 (DR-099): each company's part of a subscription's own weekly reading. The providers report one figure for the
// whole account; this splits it by what each company's runs would have cost at list price since the window started. Pure
// (no database): the Funding card reads it through apps/server/src/services/plan-share.ts, and the scheduler is to use the
// same function, so the page and a hold can never disagree.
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

/** Whether a run on this model counts on this meter: a per-model week counts that model's runs, a Google group its own. */
export function countsOnMeter(key: string, model: string | null): boolean {
  if (isInfiniteModel(model)) return false; // spends none of the plan (BOS-279)
  const group = /^(gemini|partner)\./.exec(key)?.[1];
  if (group) return antigravityModelGroup(model) === group;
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
type Rise = { rise: number; weight: number; /** When the rise was read (milliseconds). */ at?: number };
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

/** What the plan normally does: `perMicro` is the rise per micro-dollar, `level` how many times that counts as outside use. */
export type PlanNorm = { perMicro: number; level: number; rises: number };
const MIN_RISES = 5;
/**
 * The least that counts as "well above". Claude Max 2 cost $8.41 per point one week and $13.26 the next with no outside use
 * known (BOS-4672): 1.58 times. A smaller level would call our own use outside use.
 */
export const OUTSIDE_LEVEL_MIN = 1.6;
const OUTSIDE_LEVEL_MAX = 4;

/** The normal rise per dollar (the median) and the plan's own swing (9 rises in 10 are within `level` times it); null: too few rises. */
export function learnNorm(rises: readonly Rise[]): PlanNorm | null {
  const per = rises.filter((r) => r.weight > 0).map((r) => r.rise / r.weight);
  if (per.length < MIN_RISES) return null;
  const perMicro = quantile(per, 0.5);
  return { perMicro, level: Math.min(OUTSIDE_LEVEL_MAX, Math.max(OUTSIDE_LEVEL_MIN, quantile(per, 0.9) / perMicro)), rises: per.length };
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
};

/** Synthetic's credits come back a little at a time: no reset, so no weeks to compare. */
const isRolling = (provider: string | null) => provider === "synthetic";

function prepare(m: MeterInput) {
  const readings = m.readings.filter((r) => !isMadeUpReading({ observedAt: r.at, resetsAt: r.resetsAt }));
  const use = m.use.filter((u) => u.at <= m.now && countsOnMeter(m.window, u.model));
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

/** A weekly meter's split plus the hourly stretches the shares rule (shareLending) reads (DR-099, BOS-4677). */
export type MeterShareWeek = MeterShare & {
  /** Hourly stretches of the current week so far, oldest first, in points of the whole plan (0 to 100). */
  steps: ShareStep[];
  /** The part of the week still to come now, 0 to 1. */
  weekLeft: number;
  /** When the current week ends (its reset; after a reset, the next one). */
  weekEndsAt: string;
};

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;
/** A key no company id can have: what a deleted company used counts with the companies that have no share. */
const DELETED_KEY = "\u0000deleted";

/**
 * The hourly stretches of one weekly meter so far, in points of the whole plan. Each company's part is spread over the
 * hours by the cost of its runs there; outside use is placed at the rises it came from, else spread over the week so far.
 */
function shareSteps(input: {
  use: readonly PlanUse[];
  start: number;
  until: number;
  weekEnd: number;
  parts: Array<{ companyId: string | null; share: number }>;
  outsideTenths: number;
  rises: readonly Rise[];
  normal: number;
}): ShareStep[] {
  const { use, start, until, weekEnd, parts, outsideTenths, rises, normal } = input;
  if (until <= start) return [];
  const n = Math.min(168, Math.max(1, Math.ceil((until - start) / HOUR)));
  const steps: Array<{ weekLeft: number; used: Record<string, number>; outside: number }> = Array.from({ length: n }, (_, i) => ({
    weekLeft: round4(clamp01((weekEnd - (start + i * HOUR)) / WEEK_MS)),
    used: {},
    outside: 0,
  }));
  const bucketOf = (t: number) => Math.max(0, Math.min(n - 1, Math.floor((t - start) / HOUR)));
  const weights = new Map<string, { total: number; byBucket: Map<number, number> }>();
  for (const u of use) {
    const t = u.at.getTime();
    if (!(t > start && t <= until)) continue;
    const key = u.companyId ?? DELETED_KEY;
    const w = weights.get(key) ?? { total: 0, byBucket: new Map<number, number>() };
    const b = bucketOf(t);
    w.total += u.weight;
    w.byBucket.set(b, (w.byBucket.get(b) ?? 0) + u.weight);
    weights.set(key, w);
  }
  for (const part of parts) {
    const points = part.share / 10;
    if (points <= 0) continue;
    const key = part.companyId ?? DELETED_KEY;
    const w = weights.get(key);
    if (!w || w.total <= 0) {
      // No run time to place it by: put it all at the last stretch so it is still counted.
      steps[n - 1]!.used[key] = round6((steps[n - 1]!.used[key] ?? 0) + points);
      continue;
    }
    for (const [b, weight] of w.byBucket) {
      const p = round6(points * (weight / w.total));
      if (p > 0) steps[b]!.used[key] = round6((steps[b]!.used[key] ?? 0) + p);
    }
  }
  const outsidePoints = outsideTenths / 10;
  if (outsidePoints > 0) {
    const ow = new Map<number, number>();
    for (const r of rises) {
      const out = Math.max(0, r.rise - r.weight * normal);
      if (out > 0) {
        const b = bucketOf(r.at ?? until);
        ow.set(b, (ow.get(b) ?? 0) + out);
      }
    }
    let sum = [...ow.values()].reduce((a, b) => a + b, 0);
    if (sum <= 0) {
      for (let b = 0; b < n; b++) ow.set(b, 1);
      sum = n;
    }
    for (const [b, weight] of ow) {
      const p = round6(outsidePoints * (weight / sum));
      if (p > 0) steps[b]!.outside = round6((steps[b]!.outside ?? 0) + p);
    }
  }
  return steps;
}

function splitMeter(m: MeterInput): MeterShareWeek | null {
  if (!isWeeklyMeter(m.window, m.readings)) return null;
  const { readings, use, ledger, windows } = prepare(m);
  if (!readings.length) return null;
  const latest = readings.reduce((a, b) => (b.lastAt > a.lastAt ? b : a));
  const base = { window: m.window, readAt: latest.lastAt.toISOString(), resetsAt: latest.resetsAt?.toISOString() ?? null };
  const rolling = isRolling(m.provider);
  if (!rolling && windowHasReset(latest.resetsAt, m.now)) {
    const weekEnd = latest.resetsAt!.getTime() + WEEK_MS;
    return {
      ...base,
      state: "reset",
      total: 0,
      parts: [],
      outside: 0,
      learning: false,
      steps: [],
      weekLeft: round4(clamp01((weekEnd - m.now.getTime()) / WEEK_MS)),
      weekEndsAt: new Date(weekEnd).toISOString(),
    };
  }

  const start = (rolling || !latest.resetsAt ? latest.lastAt : latest.resetsAt).getTime() - WEEK_MS;
  const readAt = latest.lastAt.getTime();
  const own = Math.max(0, spent(ledger, start, readAt));
  const norm = learnNorm(windows.flatMap((w) => w.rises));
  // Outside use: the rises well above what our runs explain. Never more than the whole week leaves unexplained, so a long
  // run whose cost is only recorded when it ends doesn't count as outside use.
  const current = windows.find((w) => w.readings.includes(latest));
  const { perMicro: normal, level } = norm ?? BEFORE_NORM;
  let outside = current && own > 0 ? 0 : latest.utilization;
  if (current && own > 0)
    for (const r of current.rises) {
      const expected = r.weight * normal;
      if (r.rise > expected * level + ROUNDING) outside += r.rise - expected;
    }
  outside = Math.min(outside, Math.max(0, latest.utilization - own * normal));
  // A plan added part way through its week: what the first reading ever already showed, less our runs before it, was used
  // elsewhere, however much our own runs have spent since.
  const first = readings.reduce((a, b) => (b.at < a.at ? b : a));
  if (current?.readings.includes(first) && first.utilization >= RISE_STEP) outside = Math.min(latest.utilization, Math.max(outside, first.utilization - Math.max(0, spent(ledger, start, first.at.getTime())) * normal));

  const since = Math.max(0, spent(ledger, readAt, m.now.getTime()));
  const perMicro = norm?.perMicro ?? (own > 0 ? (latest.utilization - outside) / own : 0);
  const forward = !rolling && m.now.getTime() - readAt > OLD_READING_MS && since > 0 && perMicro > 0;
  const total = Math.max(latest.utilization, forward ? Math.min(1, latest.utilization + since * perMicro) : 0);
  const until = forward ? m.now.getTime() : readAt;

  const byCompany = new Map<string | null, number>(); // not state: a local built and returned within this call
  for (const u of use) if (u.at.getTime() > start && u.at.getTime() <= until) byCompany.set(u.companyId, (byCompany.get(u.companyId) ?? 0) + u.weight);
  // A correction to a run from before the window can leave a company below nothing: it has used none.
  const rows = [...byCompany.entries()].filter(([, w]) => w > 0).sort((a, b) => b[1] - a[1]);
  const totalTenths = Math.round(total * 1000);
  const outsideTenths = rows.length ? Math.min(totalTenths, Math.round(outside * 1000)) : totalTenths;
  const shares = tenths(rows.map(([, w]) => w), totalTenths - outsideTenths);
  const parts = rows.map(([companyId], i) => ({ companyId, share: shares[i]! }));
  const weekEnd = start + WEEK_MS;
  return {
    ...base,
    state: forward ? "estimated" : "read",
    total: totalTenths,
    parts,
    outside: outsideTenths,
    learning: !norm && own > 0,
    steps: shareSteps({ use, start, until, weekEnd, parts, outsideTenths, rises: current?.rises ?? [], normal }),
    weekLeft: round4(clamp01((weekEnd - m.now.getTime()) / WEEK_MS)),
    weekEndsAt: new Date(weekEnd).toISOString(),
  };
}

/** Each company's part of one weekly meter now; null when it isn't a weekly meter or has never been read. */
export function shareMeter(m: MeterInput): MeterShare | null {
  const split = splitMeter(m);
  if (!split) return null;
  const { steps: _steps, weekLeft: _weekLeft, weekEndsAt: _weekEndsAt, ...share } = split;
  return share;
}

/** The same split plus the hourly stretches `shareLending` needs (DR-099), so a hold and the card read one set of figures. */
export function shareMeterWeek(m: MeterInput): MeterShareWeek | null {
  return splitMeter(m);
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
