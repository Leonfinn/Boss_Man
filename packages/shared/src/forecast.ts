// When a subscription window runs out at its own pace (R78, BOS-1012). Claude reports each window's
// use as a fraction (0 to 1) with when it resets; from readings in the current window, the burn rate
// gives a time it would reach 100%. The rate is taken over the whole window so far, or the last
// FORECAST_WINDOW_MS when the window is older than that, whichever is longer: one busy hour must not
// be read as a busy week (BOS-1012 saw 1.5%/h from a two-hour burst against a real 0.31%/h).

export type QuotaReading = {
  utilization: number;
  resetsAt: Date | null;
  observedAt: Date;
};
export type QuotaForecast = {
  utilization: number;
  resetsAt: Date | null;
  /** Fraction of the window used per hour, from readings across the window; null if there aren't enough. */
  perHour: number | null;
  /**
   * The rate `runsOutAt` was computed from. It's a shade below `perHour` once a floor is applied (a
   * near-zero average would otherwise predict a run-out days after the reset), so a label made from
   * it agrees with the date shown.
   */
  runsOutPerHour: number | null;
  /** When it would reach its cap (100%, or a lower sub-limit cap) at that rate; null if it isn't rising. */
  runsOutAt: Date | null;
  /** True when that's before the window resets. */
  beforeReset: boolean;
  /**
   * Set when the account's weekly limit is used up (BOS-3633): when that weekly limit resets. Every limit of the
   * account is held until then, so no limit shows a later run-out time. Filled in by `applyWeeklyUsedUp`.
   */
  usedUpUntil?: Date | null;
  /** Set on a limit that would have run out after the weekly limit does: when the weekly limit runs out first (BOS-3633). */
  weekRunsOutAt?: Date | null;
};

/** The name Claude reports the whole-account weekly limit under. */
export const WEEKLY_WINDOW = "seven_day";

/**
 * The share of its own scale a limit can use before it is out, whatever the account has left (BOS-3633): Fable
 * "can use up to 50% of your weekly limit", so it runs out at 50%, not 100%. Every other limit's cap is 100%.
 */
export function windowCap(key: string): number {
  return /fable|overage_included/.test(key) ? 0.5 : 1;
}

/**
 * The weekly limit is used up when it is at 100%, or at the owner's hold level with its hold switched on, and its
 * reset is still ahead. Returns when it resets, or null. A sub-limit can never outlast the whole account, so while
 * this is set no limit of the account has a run-out time (BOS-3633).
 */
export function weeklyUsedUntil(
  quota: Array<{ window: string; utilization: number; resetsAt: Date | null }>,
  holdAt: number,
  disabledWindows: readonly string[],
  now: Date,
): Date | null {
  const weekly = quota.find((q) => q.window === WEEKLY_WINDOW);
  if (!weekly?.resetsAt || weekly.resetsAt.getTime() <= now.getTime()) return null;
  const holds = !disabledWindows.includes(WEEKLY_WINDOW) && weekly.utilization >= holdAt;
  return weekly.utilization >= 1 || holds ? weekly.resetsAt : null;
}

/** The forecast with every run-out time taken off while the account's weekly limit is used up. */
export function applyWeeklyUsedUp(f: QuotaForecast | null, usedUpUntil: Date | null): QuotaForecast | null {
  if (!f || !usedUpUntil) return f;
  return { ...f, runsOutAt: null, runsOutPerHour: null, beforeReset: false, usedUpUntil };
}

/**
 * No limit outlasts the account's weekly limit (BOS-3633): a limit whose run-out time is later than the week's own
 * (the week is on course to run out first) shows no time of its own, only `weekRunsOutAt`, the earlier moment the account is
 * held. The weekly limit's own forecast and every earlier run-out time stay as they are.
 */
export function applyWeeklyFirst(forecasts: Record<string, QuotaForecast | null>): Record<string, QuotaForecast | null> {
  const week = forecasts[WEEKLY_WINDOW];
  if (!week?.beforeReset || !week.runsOutAt || week.usedUpUntil) return forecasts;
  const weekEnd = week.runsOutAt;
  return Object.fromEntries(
    Object.entries(forecasts).map(([w, f]) => {
      if (w === WEEKLY_WINDOW || !f?.beforeReset || !f.runsOutAt || f.runsOutAt.getTime() <= weekEnd.getTime()) return [w, f];
      return [w, { ...f, runsOutAt: null, runsOutPerHour: null, beforeReset: false, weekRunsOutAt: weekEnd }];
    }),
  );
}

/** Readings closer together than this, or fewer than two, give no rate. */
const MIN_SPAN_MS = 5 * 60_000;
/** The window a forecast looks back over, at least: a day of readings, not the last couple of hours. */
export const FORECAST_WINDOW_MS = 24 * 3_600_000;

/** Readings from the window that's running now (same reset time), oldest first. */
export function currentWindowReadings(
  readings: QuotaReading[],
  latest: QuotaReading,
): QuotaReading[] {
  const reset = latest.resetsAt?.getTime() ?? 0;
  return readings
    .filter((r) => (r.resetsAt?.getTime() ?? 0) === reset)
    .sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime());
}

export function forecastQuota(
  readings: QuotaReading[],
  now: Date,
  /** The use at which the limit is out (BOS-3633): 1, or lower for a sub-limit such as Fable's 50%. */
  cap = 1,
): QuotaForecast | null {
  if (!readings.length) return null;
  const sorted = [...readings].sort(
    (a, b) => a.observedAt.getTime() - b.observedAt.getTime(),
  );
  const latest = sorted.at(-1)!;
  const same = currentWindowReadings(sorted, latest);
  const base = { utilization: latest.utilization, resetsAt: latest.resetsAt };
  if (latest.resetsAt && latest.resetsAt.getTime() <= now.getTime())
    return {
      ...base,
      utilization: 0,
      perHour: null,
      runsOutPerHour: null,
      runsOutAt: null,
      beforeReset: false,
    };
  // The span to average over: the whole window so far, or the last day of it, whichever is longer.
  // `latest` is a reading, so the day runs back from when it was taken, not from now.
  const oldest = latest.observedAt.getTime() - FORECAST_WINDOW_MS;
  const since = latest.resetsAt
    ? Math.min(latest.resetsAt.getTime(), oldest)
    : oldest;
  // The reading to measure from is the last one at or before that boundary, so a limit that reports only now and
  // then (Fable's appears only when a run used that model) is averaged over its day or week, not over the few
  // minutes between its last two readings (BOS-3633: a 1% step in 7 minutes read as 9.1% an hour). With none that
  // old, the window's first reading.
  const older = same.filter((r) => r.observedAt.getTime() <= since);
  const first = older.at(-1) ?? same.find((r) => r.observedAt.getTime() >= since) ?? same.at(-1)!;
  const span = latest.observedAt.getTime() - first.observedAt.getTime();
  const noRate = { ...base, perHour: null, runsOutPerHour: null, runsOutAt: null, beforeReset: false };
  if (same.length < 2 || span < MIN_SPAN_MS) return noRate;
  const perHour = ((latest.utilization - first.utilization) / span) * 3_600_000;
  if (perHour <= 0)
    return {
      ...noRate,
      perHour: Math.max(0, perHour),
    };
  if (latest.utilization >= cap)
    return {
      ...base,
      perHour,
      runsOutPerHour: perHour,
      runsOutAt: latest.observedAt,
      beforeReset: true,
    };
  // A near-flat average would put the run-out days past the reset, where the exact figure doesn't
  // matter but the date would look wrong; never let it fall later than the reset itself.
  const floor = latest.resetsAt
    ? (cap - latest.utilization) / ((latest.resetsAt.getTime() - latest.observedAt.getTime()) / 3_600_000)
    : 0;
  const runsOutPerHour = Math.max(perHour, floor);
  const runsOutAt = new Date(
    latest.observedAt.getTime() + ((cap - latest.utilization) / runsOutPerHour) * 3_600_000,
  );
  return {
    ...base,
    perHour,
    runsOutPerHour,
    runsOutAt,
    beforeReset:
      !latest.resetsAt || runsOutAt.getTime() < latest.resetsAt.getTime(),
  };
}
