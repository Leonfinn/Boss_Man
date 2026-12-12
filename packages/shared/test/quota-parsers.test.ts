import { describe, expect, it } from "vitest";
import { currentReportSamples, isMadeUpReading, normaliseUtilization, parseClaudeRateLimit, parseCodexRateLimits, parseOllamaBalance, parseOllamaUsage, parseOpenRouterCredits, parseOpenRouterKeyUsage, PROVIDER_USAGE_ENV, windowHasReset, toDate, windowLabel } from "../src/quota.js";

describe("OpenRouter's own usage (BOS-3337)", () => {
  it("reads the key endpoint's all-time usage and the limit only when the key has one", () => {
    expect(parseOpenRouterKeyUsage({ data: { usage: 2.75, limit: 50, limit_remaining: 47.25 } })).toEqual({ scope: "key", usedMicros: 2_750_000, limitMicros: 50_000_000 });
    expect(parseOpenRouterKeyUsage({ data: { usage: 0.4, limit: null } })).toEqual({ scope: "key", usedMicros: 400_000, limitMicros: null });
  });

  it("is null, never 0, when the response has no usage number it recognises", () => {
    expect(parseOpenRouterKeyUsage({ data: { usage: "2.75" } })).toBeNull();
    expect(parseOpenRouterKeyUsage({ data: {} })).toBeNull();
    expect(parseOpenRouterKeyUsage(null)).toBeNull();
    expect(parseOpenRouterKeyUsage({ usage: 1 })).toBeNull();
  });

  it("reads the account-wide credits endpoint as the account scope", () => {
    expect(parseOpenRouterCredits({ data: { total_credits: 60, total_usage: 2.75 } })).toEqual({ scope: "account", usedMicros: 2_750_000, limitMicros: null });
    expect(parseOpenRouterCredits({ data: { total_usage: "2.75" } })).toBeNull();
    expect(parseOpenRouterCredits({})).toBeNull();
  });
});

describe("windowHasReset (BOS-1409)", () => {
  const reset = new Date("2026-11-12T10:00:00.000Z");
  it("is true once the window's reset time has passed, at the moment of reset too", () => {
    expect(windowHasReset(reset, new Date("2026-11-12T10:00:00.000Z"))).toBe(true);
    expect(windowHasReset(reset, new Date("2026-11-12T10:00:01.000Z"))).toBe(true);
  });

  it("is false while the window is still running, and for a window with no reset time", () => {
    expect(windowHasReset(reset, new Date("2026-11-12T09:59:59.000Z"))).toBe(false);
    expect(windowHasReset(reset, new Date("2026-11-11T09:00:00.000Z"))).toBe(false);
    expect(windowHasReset(null, new Date("2026-11-12T10:00:01.000Z"))).toBe(false);
  });
});

describe("toDate", () => {
  it("reads unix seconds and unix milliseconds as the same instant", () => {
    const seconds = toDate(1792177800);
    const millis = toDate(1792177800000);
    expect(seconds).toBeInstanceOf(Date);
    expect(millis).toBeInstanceOf(Date);
    expect(seconds!.getTime()).toBe(millis!.getTime());
  });

  it("reads an ISO string", () => {
    expect(toDate("2026-10-17T14:00:00.000Z")?.toISOString()).toBe("2026-10-17T14:00:00.000Z");
  });

  it("gives null for unreadable values", () => {
    expect(toDate("")).toBeNull();
    expect(toDate("nope")).toBeNull();
    expect(toDate(Number.NaN)).toBeNull();
    expect(toDate(Number.POSITIVE_INFINITY)).toBeNull();
  });
});

describe("normaliseUtilization", () => {
  it("keeps fractions at or below 1", () => {
    expect(normaliseUtilization(0.5)).toBe(0.5);
    expect(normaliseUtilization(1)).toBe(1);
    expect(normaliseUtilization(1.4)).toBe(1);
  });

  it("reads values above 1.5 as percentages, capped at 1", () => {
    expect(normaliseUtilization(80)).toBe(0.8);
    expect(normaliseUtilization(150)).toBe(1);
  });

  it("gives null for values it cannot read", () => {
    expect(normaliseUtilization(-1)).toBeNull();
    expect(normaliseUtilization(Number.NaN)).toBeNull();
    expect(normaliseUtilization("0.5")).toBeNull();
  });
});

describe("parseClaudeRateLimit", () => {
  const rateLimit = (overrides: Record<string, unknown> = {}) => ({
    "_claude/rateLimit": {
      status: "allowed",
      rateLimitType: "five_hour",
      unifiedWindows: {
        five_hour: { utilization: 0.25, resetsAt: 1792177800 },
        seven_day: { utilization: 0.5, resetsAt: 1792245600 },
      },
      ...overrides,
    },
  });

  it("reads every window", () => {
    const samples = parseClaudeRateLimit(rateLimit());
    expect(samples.map((s) => s.window)).toEqual(["five_hour", "seven_day"]);
    expect(samples.map((s) => s.utilization)).toEqual([0.25, 0.5]);
    expect(samples.every((s) => s.provider === "anthropic")).toBe(true);
  });

  it("puts the top-level status only on the window named by rateLimitType", () => {
    const samples = parseClaudeRateLimit(rateLimit({ rateLimitType: "seven_day", status: "rejected" }));
    expect(samples.find((s) => s.window === "seven_day")?.status).toBe("rejected");
    expect(samples.find((s) => s.window === "five_hour")?.status).toBeNull();
  });

  it("reads overage in use from either flag", () => {
    const viaOverageInUse = parseClaudeRateLimit(rateLimit({ overageInUse: true }));
    const viaIsUsingOverage = parseClaudeRateLimit(rateLimit({ isUsingOverage: true }));
    expect(viaOverageInUse.every((s) => s.overageInUse)).toBe(true);
    expect(viaIsUsingOverage.every((s) => s.overageInUse)).toBe(true);
  });

  it("skips a window whose utilisation cannot be read", () => {
    const samples = parseClaudeRateLimit(
      rateLimit({
        unifiedWindows: {
          five_hour: { utilization: "nope" },
          seven_day: { utilization: 0.5 },
        },
      }),
    );
    expect(samples.map((s) => s.window)).toEqual(["seven_day"]);
  });

  it("gives an empty list for a non-object", () => {
    expect(parseClaudeRateLimit(42)).toEqual([]);
    expect(parseClaudeRateLimit("nope")).toEqual([]);
  });
});

describe("parseCodexRateLimits", () => {
  const primary = { usedPercent: 40, windowDurationMins: 300, resetsAt: 1792177800 };
  const secondary = { usedPercent: 60, windowDurationMins: 10080, resetsAt: 1792245600 };

  it("reads the same windows with and without the rateLimits wrapper", () => {
    const wrapped = parseCodexRateLimits({ rateLimits: { primary, secondary } });
    const bare = parseCodexRateLimits({ primary, secondary });
    expect(bare).toEqual(wrapped);
  });

  it("names the known and custom window lengths", () => {
    expect(parseCodexRateLimits({ primary })[0]!.window).toBe("five_hour");
    expect(parseCodexRateLimits({ primary: secondary })[0]!.window).toBe("seven_day");
    expect(parseCodexRateLimits({ primary: { usedPercent: 10, windowDurationMins: 60 } })[0]!.window).toBe("60_min");
  });

  it("falls back to the primary and secondary names when no duration is sent", () => {
    const samples = parseCodexRateLimits({
      primary: { usedPercent: 10 },
      secondary: { usedPercent: 20 },
    });
    expect(samples.map((s) => s.window)).toEqual(["primary", "secondary"]);
  });

  it("reads usedPercent as a fraction", () => {
    expect(parseCodexRateLimits({ primary })[0]!.utilization).toBe(0.4);
  });

  it("skips an entry with no usedPercent", () => {
    const samples = parseCodexRateLimits({ primary: { windowDurationMins: 300 }, secondary });
    expect(samples.map((s) => s.window)).toEqual(["seven_day"]);
  });
});

describe("windowLabel", () => {
  it("names the known windows", () => {
    expect(windowLabel("five_hour").name).toBe("5-hour window");
    expect(windowLabel("seven_day").name).toBe("This week");
    expect(windowLabel("synthetic_weekly").name).toBe("Weekly credit allowance");
    expect(windowLabel("synthetic_requests").name).toBe("Synthetic request window");
  });

  it("names a Fable key with its note", () => {
    for (const key of ["seven_day_fable", "overage_included", "fable_overage_included"]) {
      const label = windowLabel(key);
      expect(label.name).toBe("Fable (this week)");
      expect(label.note).toContain("50%");
    }
  });

  it("names a minute window", () => {
    expect(windowLabel("30_min").name).toBe("30-minute window");
  });

  it("turns an unknown key into a readable name", () => {
    expect(windowLabel("some_new_thing").name).toBe("Some new thing limit");
  });

  it("falls back to Other limit for an empty key", () => {
    expect(windowLabel("_").name).toBe("Other limit");
  });
});

describe("currentReportSamples (BOS-1916, BOS-2676)", () => {
  const NOW = new Date("2026-11-21T09:00:00.000Z");
  const at = (iso: string, window: string, resetsAt: string | null = null) => ({ window, observedAt: new Date(iso), resetsAt: resetsAt ? new Date(resetsAt) : null });

  it("keeps nothing when there are no samples", () => {
    expect(currentReportSamples([], NOW)).toEqual([]);
  });

  it("keeps a single sample, which is always the newest report", () => {
    const one = at("2026-11-21T08:00:00.000Z", "five_hour");
    expect(currentReportSamples([one], NOW)).toEqual([one]);
  });

  it("keeps every sample when they all came from the same report", () => {
    const samples = [at("2026-11-21T08:00:00.000Z", "five_hour"), at("2026-11-21T08:00:00.000Z", "seven_day")];
    expect(currentReportSamples(samples, NOW)).toEqual(samples);
  });

  it("drops a window left out of the newest report once its own reset has passed", () => {
    const current = [at("2026-11-21T08:00:00.000Z", "five_hour"), at("2026-11-21T08:00:00.000Z", "seven_day")];
    const old = at("2026-11-21T07:00:00.000Z", "fable", "2026-11-21T08:30:00.000Z");
    expect(currentReportSamples([old, ...current], NOW)).toEqual(current);
  });

  it("drops a left-out window that had no reset time", () => {
    const current = at("2026-11-21T08:00:00.000Z", "seven_day");
    expect(currentReportSamples([at("2026-11-21T07:00:00.000Z", "fable"), current], NOW)).toEqual([current]);
  });

  it("keeps a window left out of the newest report until its own reset", () => {
    const current = at("2026-11-21T08:00:00.000Z", "seven_day");
    const fable = at("2026-11-21T07:00:00.000Z", "fable", "2026-11-28T14:00:00.000Z");
    expect(currentReportSamples([fable, current], NOW)).toEqual([fable, current]);
    // After its reset, with no report bringing it back, it goes.
    expect(currentReportSamples([fable, current], new Date("2026-11-28T14:00:00.000Z"))).toEqual([current]);
  });

  // BOS-2670: a weekly-limit stop writes one made-up reading (resets exactly an hour on); it must not hide Fable.
  it("keeps Fable when a Boss-Man-written weekly reading follows a real report", () => {
    const real = (w: string) => ({ window: w, observedAt: new Date("2026-11-21T08:00:00.000Z"), resetsAt: new Date("2026-11-28T14:00:00.000Z") });
    const madeUp = { window: "seven_day", observedAt: new Date("2026-11-22T08:00:00.000Z"), resetsAt: new Date("2026-11-22T09:00:00.000Z") };
    const out = currentReportSamples([real("five_hour"), real("fable"), madeUp]);
    expect(out.map((s) => s.window)).toEqual(["five_hour", "fable", "seven_day"]);
    expect(isMadeUpReading(madeUp)).toBe(true);
    expect(isMadeUpReading(real("fable"))).toBe(false);
  });

  it("keeps a made-up reading when it is all there is", () => {
    const madeUp = { window: "seven_day", observedAt: new Date("2026-11-22T08:00:00.000Z"), resetsAt: new Date("2026-11-22T09:00:00.000Z") };
    expect(currentReportSamples([madeUp])).toEqual([madeUp]);
  });

  it("keeps a whole newer batch even when an older one had more windows", () => {
    const older = [at("2026-11-21T07:00:00.000Z", "five_hour"), at("2026-11-21T07:00:00.000Z", "seven_day")];
    const newest = at("2026-11-21T08:00:00.000Z", "five_hour");
    expect(currentReportSamples([...older, newest], NOW)).toEqual([newest]);
  });
});

describe("Ollama Cloud's own balance and usage (BOS-4260)", () => {
  // The examples are the documented responses at docs.ollama.com/api/balance.md and /api/cloud-usage.md, read 12 Dec 2026.
  const balance = {
    included: { balance_usd: 72.5, allowance_usd: 100, period: { from: "2026-09-15T09:30:00Z", until: "2026-10-15T09:30:00Z" } },
    purchased: { balance_usd: 25 },
  };
  const usage = {
    range: "7d",
    scope: "self",
    granularity: "day",
    from: "2026-09-24T00:00:00Z",
    until: "2026-10-01T02:30:00Z",
    totals: { request_count: 540, usage_usd: 26.99, input_tokens: 59_500_000, cached_input_tokens: 0, output_tokens: 269_500 },
    buckets: [],
  };

  it("reads the included balance, the allowance, the spent figure and the plan's period", () => {
    expect(parseOllamaBalance(balance)).toEqual({
      remainingMicros: 72_500_000,
      allowanceMicros: 100_000_000,
      spentMicros: 27_500_000,
      periodStart: "2026-09-15T09:30:00Z",
      periodEnd: "2026-10-15T09:30:00Z",
      purchasedMicros: 25_000_000,
    });
  });

  it("reads the account's own spend in the range from totals.usage_usd", () => {
    expect(parseOllamaUsage(usage)).toEqual({ usageMicros: 26_990_000, requestCount: 540, from: "2026-09-24T00:00:00Z", until: "2026-10-01T02:30:00Z" });
  });

  it("gives up (null, never 0) on a legacy plan, a bad number and anything unrecognised", () => {
    // A legacy plan's included has only session/weekly percentages: no dollar balance to guess.
    expect(parseOllamaBalance({ included: { session: { remaining_percent: 75, resets_at: "2026-10-01T07:00:00Z" }, weekly: { remaining_percent: 40, resets_at: "2026-10-05T00:00:00Z" } }, purchased: { balance_usd: 25 } })).toMatchObject({ remainingMicros: null, allowanceMicros: null, spentMicros: null, purchasedMicros: 25_000_000 });
    // A number it can't read is dropped rather than guessed: the allowance still reads, the balance and spend stay unknown.
    expect(parseOllamaBalance({ included: { balance_usd: "72.5", allowance_usd: 100 } })).toMatchObject({ remainingMicros: null, allowanceMicros: 100_000_000, spentMicros: null });
    // Nothing it can read at all is null.
    expect(parseOllamaBalance({ included: {} })).toBeNull();
    expect(parseOllamaBalance({})).toBeNull();
    expect(parseOllamaBalance(null)).toBeNull();
    expect(parseOllamaUsage({ totals: { usage_usd: "26.99" } })).toBeNull();
    expect(parseOllamaUsage({})).toBeNull();
  });

  it("finds the key in the same env name the runs use", () => {
    expect(PROVIDER_USAGE_ENV["ollama"]).toBe("OLLAMA_API_KEY");
  });
});
