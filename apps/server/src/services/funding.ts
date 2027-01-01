import { and, count, desc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, notInArray, sql, type SQL } from "drizzle-orm";
import {
  billingCycle,
  bossCallerLabel,
  boundsAsEpoch,
  budgetStatus,
  creditStatus,
  dateIn,
  currentReportSamples,
  forecastQuota,
  applyWeeklyFirst,
  applyWeeklyUsedUp,
  weeklyUsedUntil,
  windowCap,
  FORECAST_WINDOW_MS,
  formatDate,
  parseClaudeRateLimit,
  parseCodexRateLimits,
  parseOllamaBalance,
  parseOllamaUsage,
  parseOpenRouterCredits,
  parseOllamaUsageDay,
  parseOpenRouterKeyUsage,
  parseSyntheticQuota,
  NO_OUTSIDE_FIGURE,
  PROVIDER_ACCOUNT_SOURCES,
  PROVIDER_USAGE_ENV,
  providerLabel,
  readbackFor,
  type ProviderUsage,
  windowBounds,
  agyGroupLabel,
  agyRealResetDate,
  agyWindowKey,
  antigravityModelGroup,
  compareAgyWindowKeys,
  type BudgetWindow,
  type QuotaSample,
  type SyntheticQuota,
} from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { isUnpricedCheck, NO_LIST_PRICE_CHECK, pricedCoverage } from "./cost-check.js";
import { notRecorded, servedBy } from "./served-account.js";
import { lastCompleteDay, type ReadbackReading } from "./stuck-ledger-funding.js";
import { weeklyMeters, weeklyShares } from "./plan-share.js";
import { readFundingShares } from "./funding-shares.js";
import { shareStandings } from "./share-holds.js";
import { agentsOutsideShares } from "./unshared-agents.js";
import { majorAt, opencodeStoreTransitions, opencodeTransitions, storeCountedAt, type OpencodeStoreTransition, type OpencodeTransition } from "./opencode-version.js";
import { endUsedUpOnReading } from "./account-used-up.js";
import { currentAgents } from "./agents.js";
import { agents, budgetPolicies, companies, costEvents, engagements, fundingQuotaHolds, fundingReadbacks, fundingSources, fundingWindowSummaries, projects, providerQuotaReadings, providerQuotaWarnings, providerUsageReadings, quotaSamples, runners, runs, secretGrants, settings, tickets } from "../db/schema.js";

type FundingRow = typeof fundingSources.$inferSelect;
/** One row of provider_usage_readings. */
type UsageReadingRow = typeof providerUsageReadings.$inferSelect;
type PolicyRow = typeof budgetPolicies.$inferSelect;

/**
 * The one window every "last 7 days" figure on a Funding card reads (BOS-3593): the chart's calendar days in the owner's
 * zone, oldest first, and the instant the oldest of them starts. The header, the chart, "by company", "Who used it", the
 * "not recorded" line and the unpriced-runs line all count runs that started in `[start, now)`, so they add up. Before,
 * the chart and header counted from local midnight 6 days back while "by company" and "Who used it" counted a rolling
 * 7 x 24 hours, up to a day more, so a company's runs could exceed the card's own total.
 */
export function usageWindow(now: Date, timeZone: string, days = 7): { dates: string[]; start: Date } {
  const [y, m, d] = dateIn(now, timeZone).split("-").map(Number) as [number, number, number];
  const dates = Array.from({ length: days }, (_, i) => new Date(Date.UTC(y, m - 1, d - (days - 1 - i))).toISOString().slice(0, 10));
  // The first instant whose local date is the oldest chart day, found by bisection on the date (a 23- or 25-hour DST day
  // and half-hour zones come out right). `now - (days + 1)` days is always an earlier date; `now` is on or after it.
  let lo = Math.floor((now.getTime() - (days + 1) * 86_400_000) / 1000) * 1000;
  let hi = Math.floor(now.getTime() / 1000) * 1000;
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (dateIn(new Date(mid), timeZone) < dates[0]!) lo = mid;
    else hi = mid;
  }
  return { dates, start: new Date(hi) };
}

/**
 * A run's tokens, all four kinds (BOS-3425). A card's token figure must include cache reads and cache writes, or it
 * shows only the few thousand input+output tokens a run spends and reads about 100 times too low next to the plan's
 * usage % and list price. On a Claude run the cache read alone is more than 99% of the tokens. `total` is the sum of
 * the four; a figure the source leaves out is 0.
 */
export type TokenBreakdown = { total: number; input: number; output: number; cacheRead: number; cacheWrite: number };

const ZERO_TOKENS = (): TokenBreakdown => ({ total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const addTokens = (b: TokenBreakdown, t: TokenBreakdown) => {
  b.input += t.input;
  b.output += t.output;
  b.cacheRead += t.cacheRead;
  b.cacheWrite += t.cacheWrite;
  b.total += t.total;
};
/** The four kinds summed, as one `TokenBreakdown`. */
const makeTokens = (input: number, output: number, cacheRead: number, cacheWrite: number): TokenBreakdown => ({ input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite });

/** A `select` of a run's four token kinds summed (BOS-3425), for one card's totals. Nulls count as 0. */
const runTokensExpr = () => ({
  input: sql<number>`coalesce(sum(${runs.inputTokens}), 0)::float8`,
  output: sql<number>`coalesce(sum(${runs.outputTokens}), 0)::float8`,
  cacheRead: sql<number>`coalesce(sum(${runs.cachedReadTokens}), 0)::float8`,
  cacheWrite: sql<number>`coalesce(sum(${runs.cachedWriteTokens}), 0)::float8`,
});

/** A `select` of a cost row's four token kinds summed (BOS-3425); a cost row carries tokens only for Boss Man's own calls. */
const costTokensExpr = () => ({
  input: sql<number>`coalesce(sum(${costEvents.inputTokens}), 0)::float8`,
  output: sql<number>`coalesce(sum(${costEvents.outputTokens}), 0)::float8`,
  cacheRead: sql<number>`coalesce(sum(${costEvents.cacheReadTokens}), 0)::float8`,
  cacheWrite: sql<number>`coalesce(sum(${costEvents.cacheWriteTokens}), 0)::float8`,
});

type TokensRow = { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null };
const tokensFromRow = (r: TokensRow | undefined): TokenBreakdown => makeTokens(Number(r?.input ?? 0), Number(r?.output ?? 0), Number(r?.cacheRead ?? 0), Number(r?.cacheWrite ?? 0));
/** Used and limit for a provider's own quota endpoint; null used/limit means the reading is unknown. */
export type ProviderQuota = { used: number | null; limit: number | null; renewsAt: string | null; measure: "weekly" | "requests" };

/**
 * The weekly plan's percentage-left reading is stored in the existing used/limit pair, so no new
 * columns and no migration: the week is 10,000 "units", used is the credits already spent and
 * limit is 10,000 (BOS-260). Readings taken at or above this limit were stored before that change
 * and are the old request window, not weekly credits.
 */
export const SYNTHETIC_WEEKLY_LIMIT = 10_000;

const weeklyReading = (q: Extract<SyntheticQuota, { weekly: unknown }>) => ({
  used: Math.round(((100 - q.weekly!.percentRemaining) / 100) * SYNTHETIC_WEEKLY_LIMIT),
  limit: SYNTHETIC_WEEKLY_LIMIT,
  // The warning period keys on the renewal, so a regeneration time that moves every reading would warn
  // again each time. The week is 49.9 ticks long, so the tick number names the same week all day.
  renewsAt: (q.weekly!.nextRegenAt ?? new Date()).toISOString(),
  measure: "weekly" as const,
});

/** How long the newest Synthetic reading is served before asking Synthetic again (BOS-239). */
export const PROVIDER_QUOTA_REFRESH_MS = 5 * 60_000;
/**
 * How long a Synthetic reading keeps counting towards the quota hold when no newer one comes (BOS-852):
 * three refreshes, so one missed sweep doesn't drop a hold, but an outage at Synthetic can't hold the plan
 * on an old reading for long (an unknown reading never blocks a run).
 */
export const SYNTHETIC_HOLD_SAMPLE_MS = 3 * 5 * 60_000;
/** The quota_samples windows a Synthetic reading is fed into, so the scheduler's hold sees it (BOS-852). */
export const SYNTHETIC_WINDOWS = { weekly: "synthetic_weekly", requests: "synthetic_requests" } as const;
/** Readings older than this are pruned; the history is for the trend, not forever (BOS-239). */
export const PROVIDER_QUOTA_HISTORY_MS = 30 * 86_400_000;
/** The newest readings returned as the trend, count and age. */
const PROVIDER_QUOTA_HISTORY = 20;
/**
 * The percentages of the weekly credits the owner hears about, each once per period (BOS-260):
 * credits come back 2% at a time, so these are the warning points the owner asked for.
 */
export const PROVIDER_QUOTA_THRESHOLDS = [60, 80, 92] as const;
/** The old request-window reading warned at these; kept only for accounts that report no weekly credits. */
export const PROVIDER_QUOTA_REQUEST_THRESHOLDS = [80, 100] as const;
/** The warning key for "the weekly allowance is used up and work now draws on top-up credit" (BOS-934). */
export const TOP_UP_NOTICE = 100;

/**
 * Whether work on a Synthetic plan keeps running once its reading reaches 100%, so Synthetic spends
 * the account's top-up credit (BOS-934): the owner chose "keep urgent" or "keep all work" under
 * "I have top-up credit", switched the reading off as a hold trigger, or the plan isn't a subscription
 * (the scheduler holds subscriptions only).
 */
function carriesOnPastLimit(source: FundingRow, measure: "weekly" | "requests") {
  return source.kind !== "subscription" || source.quotaOverage !== "pause" || (source.quotaDisabledWindows ?? []).includes(SYNTHETIC_WINDOWS[measure]);
}

/**
 * What the scheduler will do about this Synthetic reading, in the owner's words, for the warnings. They
 * used to say "Boss Man won't pause any runs", which stopped being true when BOS-852 fed the reading
 * into the hold.
 */
function holdWords(source: FundingRow, measure: "weekly" | "requests") {
  const off = source.kind !== "subscription" || (source.quotaDisabledWindows ?? []).includes(SYNTHETIC_WINDOWS[measure]);
  if (off || source.quotaOverage === "all")
    return "Boss Man won't pause runs for it (your Funding page settings), so once it's used up Synthetic draws on any top-up credit the account has.";
  const at = Math.round((source.quotaHoldAt ?? 0.95) * 100);
  return source.quotaOverage === "urgent"
    ? `Boss Man pauses routine work at ${at}%. Chats and reviews keep running, and urgent tickets carry on past the limit on any top-up credit.`
    : `Boss Man pauses routine work at ${at}%. Chats and reviews keep running, and urgent tickets run until the limit. Infinite-mode agents are never paused.`;
}

/** Credits come back 2% every 202 minutes, so a week is about 49.9 of those ticks. */
const WEEKLY_REGEN_TICK_MS = 202 * 60_000;
const WEEKLY_REGEN_TICKS = 50;

/**
 * The key that groups warnings by renewal period, so the owner hears each threshold once per period
 * and again in the next. For the request window that is the renewal rounded down to the hour. For
 * weekly credits the time is the *next* regeneration, which moves every tick, so the key is which of
 * the week's (about 50) regeneration ticks it falls in, counted from the epoch: it stays the same all
 * week and changes when the week does.
 */
export function providerQuotaPeriod(renewsAt: string | null, weekly = false): string {
  if (!renewsAt) return "";
  const ms = Date.parse(renewsAt);
  if (Number.isNaN(ms)) return "";
  if (weekly) return `week-${Math.floor(ms / (WEEKLY_REGEN_TICK_MS * WEEKLY_REGEN_TICKS))}`;
  return new Date(Math.floor(ms / 3_600_000) * 3_600_000).toISOString();
}

/**
 * The provider's own usage figure beside Boss Man's own count (BOS-3337): what it measures, the figure,
 * how old the reading is. It is cached like Synthetic's; null for a provider with no read-only endpoint
 * or with no key, so the card shows nothing rather than a wrong number.
 */
export type ProviderUsageView = {
  /** "key" (one API key, all time) or "account" (whole account, all time): never the same period as Boss Man's. */
  scope: "key" | "account";
  usedMicros: number;
  limitMicros: number | null;
  /** Seconds since the reading was taken from the provider. */
  ageSeconds: number;
};

/**
 * The provider's own figure for this cycle when its plan resets on a period (BOS-4260, Ollama Cloud): its
 * remaining included credits and allowance, what it says was spent, and the period those cover. Read from
 * readable spend for the 7-day window as Ollama's own report: `spentMicros` is the balance-derived figure
 * (allowance − remaining) that covers the whole period, and `windowSpentMicros` is what the account says it
 * spent in the same 7 days as the card's chart. Null when no key is readable, so the card falls back to
 * Boss Man's estimate rather than show a guessed balance.
 */
export type ProviderAccountView = {
  /** What is left of the plan's included credits for the period, in micro-dollars; null when unknown. */
  remainingMicros: number | null;
  /** The period's whole included allowance, in micro-dollars; null when unknown. */
  allowanceMicros: number | null;
  /** Spent of the included allowance this period (allowance − remaining), in micro-dollars; null when unknown. */
  spentMicros: number | null;
  /** The period's start and end, as the provider reports them; null when not sent. */
  periodStart: string | null;
  periodEnd: string | null;
  /** Remaining unexpired purchased (top-up) credits, in micro-dollars; null when not sent. */
  purchasedMicros: number | null;
  /** The account's own spend in the same 7 days as the card's chart, in micro-dollars; null when unknown. */
  windowSpentMicros: number | null;
  /** The number of requests the account recorded in that window; null when not sent. */
  windowRequests: number | null;
  /** Seconds since the balance was read from the provider. */
  ageSeconds: number;
};

export type ProviderQuotaView = {
  /** The current reading, or null counts when there is none and Synthetic couldn't be reached. */
  used: number | null;
  limit: number | null;
  renewsAt: string | null;
  /**
   * Which measure `used / limit` is: the plan's weekly credits (the real one, BOS-260) or the old
   * request window, which the plan often doesn't spend and must never be shown as total usage.
   */
  measure: "weekly" | "requests";
  /** Why no single key can be chosen, in plain words that name no company (BOS-4715): no request is made, so the hold and the warnings are off. */
  noKey?: string;
  /** Seconds since the reading was taken from Synthetic; null when there is no reading. */
  ageSeconds: number | null;
  history: Array<{ used: number; limit: number; renewsAt: string | null; takenAt: string }>;
  /** The warnings the owner has already had in this period (60, 80, 92 for weekly credits). */
  warned: number[];
};

/** Readings at or above this limit are the weekly credits stored in the used/limit pair (BOS-260). */
const isWeeklyReading = (limit: number) => limit >= SYNTHETIC_WEEKLY_LIMIT;

type FundingDeps = { reveal?: (secretId: string) => Promise<string | null>; fetch?: typeof fetch; now?: () => Date };

function toWindow(p: PolicyRow, source: FundingRow | undefined): BudgetWindow {
  switch (p.windowKind) {
    case "lifetime":
      return { kind: "lifetime" };
    case "calendar_month":
      return { kind: "calendar_month" };
    case "rolling_days":
      return { kind: "rolling_days", days: p.rollingDays ?? 30 };
    case "billing_cycle":
      // A billing-cycle budget follows its funding source's cycle; without one it falls back to calendar months.
      return source?.cycleAnchor ? { kind: "billing_cycle", anchor: source.cycleAnchor } : { kind: "calendar_month" };
  }
}

/**
 * Runs inside a budget policy's window whose model has no price, so their cost is not counted (BOS-3382). A cap that
 * only sums priced runs would otherwise read "ok" for an agent on an unpriced model, which can never trip it. A run is
 * unpriced when its own end check is the shared no-list-price marker (`isUnpricedCheck`, BOS-3381; the same rule the
 * Funding card's `unpricedRuns` uses, BOS-3377). Scope follows the policy: company by the run's company, project by the run's ticket's project, agent by the
 * run's agent, instance by every run. A policy tied to a funding source counts only that source's runs, by the account the
 * run itself records (`servedBy`: its own account, else its cost rows), the same reader every money figure uses (BOS-3390),
 * not the agent's "Paid from" setting, which is where its NEXT run goes.
 */
export async function unpricedRunsInScope(db: Db, p: PolicyRow, window: BudgetWindow, now: Date): Promise<{ runs: number; models: string[] }> {
  const bounds = windowBounds(window, now);
  const after = bounds.start ? gte(runs.startedAt, bounds.start) : undefined;
  const before = bounds.end ? lt(runs.startedAt, bounds.end) : undefined;
  const scope =
    p.scopeKind === "instance"
      ? undefined
      : p.scopeKind === "company"
        ? eq(runs.companyId, p.scopeId)
        : p.scopeKind === "project"
          ? eq(tickets.projectId, p.scopeId)
          : eq(runs.agentId, p.scopeId);
  const rows = await db
    .select({ model: runs.model })
    .from(runs)
    .leftJoin(tickets, eq(tickets.id, runs.ticketId))
    .where(
      and(
        ...(after ? [after] : []),
        ...(before ? [before] : []),
        eq(runs.costCheck, NO_LIST_PRICE_CHECK),
        ...(scope ? [scope] : []),
        ...(p.fundingSourceId ? [servedBy(p.fundingSourceId)] : []),
      ),
    );
  if (!rows.length) return { runs: 0, models: [] };
  return { runs: rows.length, models: [...new Set(rows.map((r) => r.model ?? "unknown model"))].sort() };
}

export function fundingService(db: Db, deps: FundingDeps = {}) {
  const http = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());
  const unknown: ProviderQuota = { used: null, limit: null, renewsAt: null, measure: "weekly" };
  /** A refresh already under way per source, so two loads at once ask Synthetic once.
   * shortcut: lost on restart, harmless because the stored reading survives and is read again after 5 minutes. */
  const refreshing = new Map<string, Promise<ProviderQuota | null>>();
  /** When a refresh last failed per source, so an outage isn't retried on every Funding load or
   * server_status: a failed call stores nothing, so without this each load would wait 10s again.
   * shortcut: lost on restart, harmless because a restart is a fresh reason to try once. */
  const lastFailed = new Map<string, number>();
  /** BOS-4729: bumped when a source's key or provider changes, so a refresh that started on the old account
   * cannot store its reading or failure backoff after the change.
   * shortcut: lost on restart, harmless because a restart also clears any refresh still under way, and the stored
   * accountChangedAt timestamp carries the same boundary across restarts for run events. */
  const readingsVersion = new Map<string, number>();
  /** The env names through which a source without an attached key reads its provider key (BOS-4729). */
  const PROVIDER_KEY_ENV: Record<string, string> = { ...PROVIDER_USAGE_ENV, synthetic: "SYNTHETIC_API_KEY" };
  type AccountMark = { id: string; version: number; accountChangedAt: Date | null; secretId: string | null; provider: FundingRow["provider"] };

  /** Don't re-ask Synthetic within this window after a failed call (BOS-239, review round 2). */
  const PROVIDER_QUOTA_FAIL_BACKOFF_MS = 60_000;

  /** How long a provider's own usage figure is served before it is read again, the same 5 minutes as Synthetic's. */
  const PROVIDER_USAGE_REFRESH_MS = PROVIDER_QUOTA_REFRESH_MS;

  /** How old a stored account balance may be before it stops being shown as the current balance (BOS-4260). */
  const PROVIDER_ACCOUNT_MAX_AGE_MS = 24 * 60 * 60_000;

  /** Drops in-process guards for an account change; called before and after the database write so a refresh can't slip through the gap. */
  function bumpReadings(id: string) {
    readingsVersion.set(id, (readingsVersion.get(id) ?? 0) + 1);
    for (const key of refreshing.keys()) if (key.startsWith(`${id}:`)) refreshing.delete(key);
    lastFailed.delete(id);
    lastFailed.delete(usageFailedKey(id));
    lastFailed.delete(accountFailedKey(id));
  }

  async function readSource(id: string) {
    const [row] = await db.select().from(fundingSources).where(eq(fundingSources.id, id));
    return row ?? null;
  }

  function accountMark(source: FundingRow): AccountMark {
    return { id: source.id, version: readingsVersion.get(source.id) ?? 0, accountChangedAt: source.accountChangedAt, secretId: source.secretId, provider: source.provider };
  }

  const stillCurrent = (mark: AccountMark) => (readingsVersion.get(mark.id) ?? 0) === mark.version;
  const sameTime = (a: Date | null, b: Date | null) => (a?.getTime() ?? null) === (b?.getTime() ?? null);
  const rowMatches = (row: { accountChangedAt: Date | null; secretId: string | null; provider: string }, mark: AccountMark) =>
    row.provider === mark.provider && row.secretId === mark.secretId && sameTime(row.accountChangedAt, mark.accountChangedAt);

  /** Checks the revision and the stored source row, so a stale refresh can't send its old key after a change. */
  async function stillCurrentInDb(mark: AccountMark): Promise<boolean> {
    if (!stillCurrent(mark)) return false;
    const [row] = await db.select({ accountChangedAt: fundingSources.accountChangedAt, secretId: fundingSources.secretId, provider: fundingSources.provider }).from(fundingSources).where(eq(fundingSources.id, mark.id));
    return !!row && rowMatches(row, mark) && stillCurrent(mark);
  }

  /** Locks the source row inside a write transaction and checks it is still the account the call started on. */
  async function lockMatches(tx: Db, mark: AccountMark): Promise<boolean> {
    if (!stillCurrent(mark)) return false;
    const [row] = await tx
      .select({ accountChangedAt: fundingSources.accountChangedAt, secretId: fundingSources.secretId, provider: fundingSources.provider })
      .from(fundingSources)
      .where(eq(fundingSources.id, mark.id))
      .for("update");
    return !!row && rowMatches(row, mark) && stillCurrent(mark);
  }

  /**
   * BOS-4729: a source's key or provider changed, so it now points at a different account. Drop every reading saved
   * from the old one — Ollama/OpenRouter usage, Synthetic's quota readings and warnings, hold samples, window history
   * and hold records — plus its failure backoffs, the old account's used-up hold and the owner-notified flags, and
   * record when the account changed so late run events for the old account are ignored.
   */
  async function clearAccountReadings(id: string, tx: Db, changedAt: Date) {
    await tx
      .update(fundingSources)
      .set({
        usedUpUntil: null,
        usedUpSince: null,
        usedUpResetKnown: false,
        usedUpWindow: null,
        quotaHeldNotified: false,
        quotaOverageNotified: false,
        accountChangedAt: changedAt,
      })
      .where(eq(fundingSources.id, id));
    await tx.delete(providerUsageReadings).where(eq(providerUsageReadings.fundingSourceId, id));
    await tx.delete(providerQuotaReadings).where(eq(providerQuotaReadings.fundingSourceId, id));
    await tx.delete(providerQuotaWarnings).where(eq(providerQuotaWarnings.fundingSourceId, id));
    await tx.delete(quotaSamples).where(eq(quotaSamples.fundingSourceId, id));
    await tx.delete(fundingWindowSummaries).where(eq(fundingWindowSummaries.fundingSourceId, id));
    await tx.delete(fundingQuotaHolds).where(eq(fundingQuotaHolds.fundingSourceId, id));
  }

  /** The split between companies, or none when it can't be read: it must not take the card's balances and limits down with it. */
  async function weekByCompany(source: FundingRow, at: Date) {
    try {
      // Read the month of runs once; the split and the share standings below both use these meters.
      const meters = await weeklyMeters(db, source, at);
      return { weekly: await weeklyShares(db, source, at, meters), meters };
    } catch (err) {
      // drizzle's own message holds the whole query; the reason is its cause.
      const why = err instanceof Error && err.cause instanceof Error ? err.cause : err;
      console.warn(`Funding: the week by company could not be read for source ${source.id}: ${why instanceof Error ? why.message : String(why)}`);
      return { weekly: [], meters: [] };
    }
  }

  /** The saved shares between companies (DR-099, BOS-4677); null when they can't be read, so the card still loads. */
  async function sharesOf(source: FundingRow) {
    if (source.kind !== "subscription") return null;
    try {
      return await readFundingShares(db, source.id);
    } catch (err) {
      const why = err instanceof Error && err.cause instanceof Error ? err.cause : err;
      console.warn(`Funding: the shares between companies could not be read for source ${source.id}: ${why instanceof Error ? why.message : String(why)}`);
      return null;
    }
  }

  /** The agents the shares don't cover because no account is chosen for them (BOS-4727); null when they can't be read, so the card still loads and says so. */
  async function outsideOf(source: FundingRow) {
    try {
      return await agentsOutsideShares(db, source);
    } catch (err) {
      const why = err instanceof Error && err.cause instanceof Error ? err.cause : err;
      console.warn(`Funding: the agents outside the shares could not be read for source ${source.id}: ${why instanceof Error ? why.message : String(why)}`);
      return null;
    }
  }

  /** The saved-share rows take their figures and "held" from the hold's own rule (BOS-4676); if that fails the card still loads. */
  async function withShareStandings(
    source: FundingRow,
    weekly: Awaited<ReturnType<typeof weekByCompany>>["weekly"],
    shares: Awaited<ReturnType<typeof sharesOf>>,
    at: Date,
    meters: Awaited<ReturnType<typeof weekByCompany>>["meters"],
  ) {
    if (!shares?.shares.length || !weekly.length) return weekly;
    try {
      const standings = await shareStandings(db, source, shares, at, meters);
      const byWindow = new Map(standings.map((s) => [s.window, s]));
      return weekly.map((w) => {
        const standing = byWindow.get(w.window);
        return standing ? { ...w, standing: standing.companies } : w;
      });
    } catch (err) {
      const why = err instanceof Error && err.cause instanceof Error ? err.cause : err;
      console.warn(`Funding: the share standings could not be read for source ${source.id}: ${why instanceof Error ? why.message : String(why)}`);
      return weekly;
    }
  }

  type ProviderGrant = { secretId: string; companyId: string; envName: string; deployTargetId: string | null };

  /** Every company grant under one provider-key env name, so a before/after comparison can see which key a source resolved to. */
  async function grantsForEnv(envName: string): Promise<ProviderGrant[]> {
    return db
      .select({ secretId: secretGrants.secretId, companyId: secretGrants.companyId, envName: secretGrants.envName, deployTargetId: secretGrants.deployTargetId })
      .from(secretGrants)
      .where(eq(secretGrants.envName, envName));
  }

  /**
   * The secret that holds this source's provider key: the one attached to the source, else the one granted under the
   * provider's env name (Settings → Secrets) to the companies whose runs used this source in the last 7 days, which is the
   * key those runs were given. Never another company's (BOS-3545): its account is not this source's. With no such key, or
   * when the companies hold different ones, there is no single account to read, and `why` says so for the card.
   * Synthetic's quota also feeds the hold on new runs, so for it the companies whose agents are set to pay from the source
   * always count too: the hold works before the first run and after a quiet week, and a company that hasn't run yet is
   * never held on another's account, which would keep it from ever running (BOS-4715).
   */
  async function providerSecret(source: FundingRow, at: Date): Promise<{ secretId: string } | { why: string }> {
    if (source.secretId) return { secretId: source.secretId };
    const envName = PROVIDER_USAGE_ENV[source.provider];
    const label = providerLabel(source.provider);
    if (!envName) return { why: `Boss Man reads no usage figure from ${label}` };
    const since = new Date(at.getTime() - 7 * 86_400_000);
    const booked = await db.selectDistinct({ id: costEvents.companyId }).from(costEvents).where(and(eq(costEvents.fundingSourceId, source.id), gte(costEvents.occurredAt, since)));
    const ran = await db.selectDistinct({ id: runs.companyId }).from(runs).where(and(eq(runs.fundingSourceId, source.id), gte(runs.endedAt, since)));
    // A deleted company's cost rows are kept with no company (BOS-3869): it has no key left to read with.
    const users = new Set([...booked, ...ran].map((r) => r.id).filter((id): id is string => id !== null));
    const synthetic = source.provider === "synthetic";
    const payers = [...new Set([...users, ...(await companiesSetToPay(source))])];
    if (!payers.length && synthetic) return { why: `no agent is set to pay from this source and no run used it in the last 7 days, so there is no ${label} key to read it with. This only matters once an agent pays from it` };
    if (!payers.length) return { why: `no run has used this source in the last 7 days, so there is no ${label} key to read its usage with` };
    const grants = await db.select({ secretId: secretGrants.secretId, companyId: secretGrants.companyId }).from(secretGrants).where(and(eq(secretGrants.envName, envName), inArray(secretGrants.companyId, payers), isNull(secretGrants.deployTargetId)));
    const aKey = `${/^[aeiou]/i.test(label) ? "an" : "a"} ${label} API key (add it as ${envName} in Settings → Secrets)`;
    const using = synthetic ? "using this source or set to pay from it" : "using this source";
    if (!grants.length) return { why: `no company ${using} has ${aKey}` };
    // A company that has only been set to pay from it and has no key can't spend on it, so it doesn't make the key unclear.
    const keyed = new Set(grants.map((g) => g.companyId));
    if ([...users].some((id) => !keyed.has(id))) return { why: `not every company using this source has ${aKey}` };
    if (new Set(grants.map((g) => g.secretId)).size > 1) {
      const differ = `the companies ${using} have different ${label} API keys, so`;
      if (!synthetic) return { why: `${differ} no one account's usage covers it` };
      return { why: `${differ} Boss Man can't tell which account to read. The key you pick counts for all of them. If they have separate ${label} accounts, give each company its own funding source and pick its key there` };
    }
    return { secretId: grants[0]!.secretId };
  }

  async function providerKey(source: FundingRow): Promise<string | null> {
    if (!deps.reveal) return null;
    const found = await providerSecret(source, now());
    return "secretId" in found ? deps.reveal(found.secretId) : null;
  }

  /** The companies that count for a source's key by being set to pay from it now: only Synthetic's, whose reading feeds the hold (BOS-4715). */
  async function companiesSetToPay(source: FundingRow): Promise<string[]> {
    if (source.provider !== "synthetic") return [];
    const rows = await db.selectDistinct({ id: agents.companyId }).from(agents).where(and(eq(agents.fundingSourceId, source.id), isNull(agents.retiredAt)));
    return rows.map((r) => r.id);
  }

  /** Every company that ever used this source, skipping kept cost rows whose company has gone (BOS-3869). */
  async function companiesThatUsed(sourceId: string): Promise<Set<string>> {
    const booked = await db.selectDistinct({ id: costEvents.companyId }).from(costEvents).where(eq(costEvents.fundingSourceId, sourceId));
    const ran = await db.selectDistinct({ id: runs.companyId }).from(runs).where(eq(runs.fundingSourceId, sourceId));
    return new Set([...booked, ...ran].map((r) => r.id).filter((id): id is string => id !== null));
  }

  /** The companies whose grant a source's key can resolve to: its users, plus Synthetic's agents set to pay from it (BOS-4715). */
  async function keyUsersFor(source: FundingRow): Promise<Set<string>> {
    const used = await companiesThatUsed(source.id);
    if (source.provider !== "synthetic") return used;
    return new Set([...used, ...(await companiesSetToPay(source))]);
  }

  /**
   * The distinct company-wide secret ids a no-key source's provider key can come from, for a before/after comparison.
   * Companies that used the source count (BOS-3869), and for Synthetic so do companies whose agents are set to pay from
   * it (BOS-4715). Comparing these sets detects real key changes even when a source has no single resolved key, while a
   * same-key second-company, deploy-target or unrelated-company change leaves the set unchanged (and keeps the source's
   * history and hold).
   */
  function resolvedKeyIds(source: FundingRow, grants: ProviderGrant[], users: Set<string>): Set<string> {
    if (source.secretId) return new Set([source.secretId]);
    const envName = PROVIDER_KEY_ENV[source.provider];
    if (!envName) return new Set();
    return new Set(grants.filter((g) => g.envName === envName && !g.deployTargetId && users.has(g.companyId)).map((g) => g.secretId));
  }

  const sameKeyIds = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((id) => b.has(id));

  /**
   * One read-only call to the provider's own usage endpoint (BOS-3337). Only OpenRouter has a read-only
   * figure a plain API key may read: its key endpoint reports the key's all-time usage, and its credits
   * endpoint the account's all-time usage, used only when the key endpoint sends no usage. OpenAI needs an
   * admin key and Anthropic an Admin key, so those stay hidden rather than guess. Never throws, never logs.
   */
  async function callProviderUsage(source: FundingRow, mark: AccountMark): Promise<ProviderUsage | null> {
    if (source.provider !== "openrouter") return null;
    try {
      const key = await providerKey(source);
      if (!key || !(await stillCurrentInDb(mark))) return null;
      const headers = { authorization: `Bearer ${key}` };
      const get = async (url: string) => {
        if (!(await stillCurrentInDb(mark))) return null;
        const res = await http(url, { headers, signal: AbortSignal.timeout(10_000) });
        return res.ok ? res.json() : null;
      };
      const fromKey = parseOpenRouterKeyUsage(await get("https://openrouter.ai/api/v1/key"));
      if (fromKey) return fromKey;
      return parseOpenRouterCredits(await get("https://openrouter.ai/api/v1/credits"));
    } catch {
      return null;
    }
  }

  /** A source's failure entry for the provider-usage path, kept apart from Synthetic's own. */
  const usageFailedKey = (id: string) => `usage:${id}`;

  /** The newest stored usage reading for a source. */
  async function newestUsage(fundingSourceId: string): Promise<UsageReadingRow | null> {
    const [row] = await db.select().from(providerUsageReadings).where(eq(providerUsageReadings.fundingSourceId, fundingSourceId)).orderBy(desc(providerUsageReadings.takenAt)).limit(1);
    return row ?? null;
  }

  /** Reads the provider again when the stored reading is stale, keeping the last good one when a call fails. */
  async function refreshProviderUsage(source: FundingRow): Promise<void> {
    const fresh = await readSource(source.id);
    if (!fresh || fresh.provider !== "openrouter") return;
    const mark = accountMark(fresh);
    const takenAt = now();
    const reading = await callProviderUsage(fresh, mark);
    if (!stillCurrent(mark)) return;
    if (!reading || reading.usedMicros === null) {
      // Store nothing on failure, so remember the attempt: the next few loads reuse the old reading
      // instead of each waiting on the provider again (BOS-3337, review).
      lastFailed.set(usageFailedKey(fresh.id), takenAt.getTime());
      return;
    }
    const usedMicros = reading.usedMicros;
    const wrote = await db.transaction(async (tx) => {
      if (!(await lockMatches(tx, mark))) return false;
      await tx.insert(providerUsageReadings).values({ fundingSourceId: fresh.id, scope: reading.scope, usedMicros, limitMicros: reading.limitMicros, takenAt });
      await tx.delete(providerUsageReadings).where(and(eq(providerUsageReadings.fundingSourceId, fresh.id), lt(providerUsageReadings.takenAt, new Date(takenAt.getTime() - PROVIDER_QUOTA_HISTORY_MS))));
      return true;
    });
    if (wrote) lastFailed.delete(usageFailedKey(fresh.id));
  }

  /**
   * The cached provider figure to show beside Boss Man's own count, or null when there is no endpoint, no
   * key, or no reading yet (a failed call keeps the last good one, marked with its age).
   */
  async function providerUsage(source: FundingRow): Promise<ProviderUsageView | null> {
    const fresh = await readSource(source.id);
    if (!fresh || fresh.provider !== "openrouter") return null;
    const latest = await newestUsage(fresh.id);
    const stale = !latest || now().getTime() - latest.takenAt.getTime() >= PROVIDER_USAGE_REFRESH_MS;
    // As with Synthetic, don't make every load wait on the provider again during an outage: reuse the
    // old reading until the backoff passes. With no reading to fall back on, still try.
    const failedAt = lastFailed.get(usageFailedKey(fresh.id));
    const backingOff = !!latest && failedAt !== undefined && now().getTime() - failedAt < PROVIDER_QUOTA_FAIL_BACKOFF_MS;
    if (stale && !backingOff) await refreshProviderUsage(fresh);
    const at = (await newestUsage(fresh.id)) ?? null;
    if (!at) return null;
    return {
      scope: at.scope === "account" ? "account" : "key",
      usedMicros: Number(at.usedMicros),
      limitMicros: at.limitMicros === null ? null : Number(at.limitMicros),
      ageSeconds: Math.max(0, Math.round((now().getTime() - at.takenAt.getTime()) / 1000)),
    };
  }

  /** The total-delta reading needs two readings at least this far apart, so "a day's use" is close to a day. */
  const READBACK_MIN_SPAN_MS = 20 * 3_600_000;

  /**
   * BOS-3545: the provider's own figure for the daily readback of one source, for the last complete UTC day before `at`.
   * Ollama: its usage endpoint's daily bucket for that day (tokens and dollars). OpenRouter: a fresh all-time reading less the
   * newest one at least 20 hours older (the period is those two times, said in the words). Never throws; never logs the key.
   */
  async function readbackReading(sourceId: string, at: Date): Promise<ReadbackReading> {
    const [source] = await db.select().from(fundingSources).where(eq(fundingSources.id, sourceId));
    if (!source) return { ok: false, why: "the source is no longer on record" };
    const mark = readbackFor(source.provider, source.kind);
    if (mark.figure === null) return { ok: false, why: mark.why };
    const { start, end, label } = lastCompleteDay(at);
    // BOS-4729: never send the old provider's key after the source's key or provider changed, and never keep a
    // reading taken from the old account.
    const acct = accountMark(source);
    const gone = { ok: false as const, why: "the source's key or provider changed while its figure was being read" };
    if (!(await stillCurrentInDb(acct))) return gone;
    const found = await providerSecret(source, at);
    if ("why" in found) return { ok: false, why: found.why };
    const account = found.secretId;
    try {
      if (source.provider === "ollama") {
        const key = deps.reveal ? await deps.reveal(account) : null;
        if (!key) return { ok: false, why: "the Ollama API key could not be read", account };
        if (!(await stillCurrentInDb(acct))) return gone;
        const res = await http("https://ollama.com/api/usage?range=7d", { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
        if (!(await stillCurrentInDb(acct))) return gone;
        if (!res.ok) return { ok: false, why: `Ollama's usage figure answered ${res.status}`, account };
        const d = parseOllamaUsageDay(await res.json(), label);
        if (!d) return { ok: false, why: `Ollama's reply had no complete figure for ${label}`, account };
        // Its dollars alone can't be compared: they are half of what Boss Man books for some models off-peak.
        if (d.tokens === null) return { ok: false, why: `Ollama's reply gave no token count for ${label}${d.requests === null ? "" : `, only ${d.requests.toLocaleString("en-GB")} requests`}`, account };
        return { ok: true, from: start, until: end, usedMicros: d.usedMicros, tokens: d.tokens, period: `${label} (UTC)`, account };
      }
      if (source.provider === "openrouter") {
        const before = await db
          .select()
          .from(providerUsageReadings)
          .where(and(eq(providerUsageReadings.fundingSourceId, source.id), lt(providerUsageReadings.takenAt, new Date(at.getTime() - READBACK_MIN_SPAN_MS))))
          .orderBy(desc(providerUsageReadings.takenAt))
          .limit(1);
        const reading = await callProviderUsage(source, acct);
        if (!(await stillCurrentInDb(acct))) return gone;
        if (!reading || reading.usedMicros === null) return { ok: false, why: "OpenRouter's usage figure could not be read", account };
        // Kept like the card's own reading, so tomorrow's check has this one to start from.
        const [kept] = await db.insert(providerUsageReadings).values({ fundingSourceId: source.id, scope: reading.scope, usedMicros: reading.usedMicros, limitMicros: reading.limitMicros, takenAt: at }).returning({ id: providerUsageReadings.id });
        if (!(await stillCurrentInDb(acct))) {
          await db.delete(providerUsageReadings).where(eq(providerUsageReadings.id, kept!.id));
          return gone;
        }
        const prev = before[0];
        if (!prev) return { ok: false, why: "this is OpenRouter's first daily reading; the comparison starts tomorrow", account };
        if (prev.scope !== reading.scope) return { ok: false, why: "OpenRouter's figure changed from the key's to the account's; the comparison starts tomorrow", account };
        // An all-time total never falls, so a lower one is another key's: the difference would say nothing.
        if (reading.usedMicros < Number(prev.usedMicros)) return { ok: false, why: "OpenRouter's all-time total is lower than last time, as after a change of key; the comparison starts again tomorrow", account };
        const iso = (d: Date) => `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
        return { ok: true, from: prev.takenAt, until: at, usedMicros: reading.usedMicros - Number(prev.usedMicros), tokens: null, oneSided: reading.scope === "account", period: `${iso(prev.takenAt)} to ${iso(at)}`, account };
      }
      return { ok: false, why: `Boss Man has no reader for ${mark.what}`, account };
    } catch {
      return { ok: false, why: `${source.provider === "ollama" ? "Ollama" : "the provider"} could not be reached`, account };
    }
  }

  /** What the Funding card says about the daily readback (BOS-3545): what the source is checked against, or why nothing, and the newest result. */
  async function readbackView(source: FundingRow): Promise<{ against: string | null; none: string | null; last: { day: string; verdict: string; words: string } | null }> {
    const mark = readbackFor(source.provider, source.kind);
    const none = (why: string) => ({ against: null, none: `${NO_OUTSIDE_FIGURE}: ${why}.`, last: null });
    if (mark.figure === null) return none(mark.why);
    // A figure read with a key: no key of its own is no figure, said as soon as it is so and gone as soon as one is added.
    if (PROVIDER_USAGE_ENV[source.provider]) {
      const found = await providerSecret(source, now());
      // Synthetic's card gives the whole reason above this line, beside the hold it switches off (BOS-4715).
      if ("why" in found) return none(source.provider === "synthetic" ? "no key is picked to read this plan with" : found.why);
    }
    const [last] = await db.select({ day: fundingReadbacks.day, verdict: fundingReadbacks.verdict, words: fundingReadbacks.words }).from(fundingReadbacks).where(eq(fundingReadbacks.fundingSourceId, source.id)).orderBy(desc(fundingReadbacks.day)).limit(1);
    return { against: mark.what, none: null, last: last ?? null };
  }

  /** The newest stored account reading for a source (BOS-4260). */
  async function newestAccountReading(fundingSourceId: string): Promise<UsageReadingRow | null> {
    const [row] = await db
      .select()
      .from(providerUsageReadings)
      .where(and(eq(providerUsageReadings.fundingSourceId, fundingSourceId), eq(providerUsageReadings.scope, "account")))
      .orderBy(desc(providerUsageReadings.takenAt))
      .limit(1);
    return row ?? null;
  }

  /**
   * One read-only call to a provider that reports this cycle's balance (BOS-4260): Ollama Cloud's
   * `/api/balance` (remaining and allowance of the plan's period) and `/api/usage?range=7d` (the account's own
   * spend in the same 7 days as the card's chart). A plain API key reads both, so no admin key is needed. Never
   * throws and never logs the request or the key: a failed call is null and the card keeps its last good reading
   * or falls back to Boss Man's estimate.
   */
  async function callProviderAccount(source: FundingRow, mark: AccountMark): Promise<(ProviderAccountView & { takenAt: Date }) | null> {
    if (!PROVIDER_ACCOUNT_SOURCES.includes(source.provider as (typeof PROVIDER_ACCOUNT_SOURCES)[number])) return null;
    try {
      const key = await providerKey(source);
      if (!key || !(await stillCurrentInDb(mark))) return null;
      const headers = { authorization: `Bearer ${key}` };
      const get = async (url: string) => {
        if (!(await stillCurrentInDb(mark))) return null;
        const res = await http(url, { headers, signal: AbortSignal.timeout(10_000) });
        return res.ok ? res.json() : null;
      };
      const balance = parseOllamaBalance(await get("https://ollama.com/api/balance"));
      // With no dollar allowance (a legacy plan with percentages, or a failed read) there is no headline balance to
      // show, so the card keeps Boss Man's estimate rather than present a purchased-only figure as the plan's balance.
      if (!balance || (balance.remainingMicros === null && balance.allowanceMicros === null)) return null;
      const usage = parseOllamaUsage(await get("https://ollama.com/api/usage?range=7d"));
      return {
        takenAt: now(),
        remainingMicros: balance.remainingMicros,
        allowanceMicros: balance.allowanceMicros,
        spentMicros: balance.spentMicros,
        periodStart: balance.periodStart,
        periodEnd: balance.periodEnd,
        purchasedMicros: balance.purchasedMicros,
        windowSpentMicros: usage?.usageMicros ?? null,
        windowRequests: usage?.requestCount ?? null,
        ageSeconds: 0,
      };
    } catch {
      return null;
    }
  }

  /** A source's failure entry for the provider-account path, kept apart from the other two. */
  const accountFailedKey = (id: string) => `account:${id}`;

  /**
   * The provider's own figure for this cycle, cached like the others, or null for a provider with no
   * such endpoint, no readable key, or no reading yet (BOS-4260). The stored row keeps the whole reading in
   * `detail`, so a cached load shows the same period, purchased credit and 7-day usage as the first, and a real
   * $0 spent is not confused with an unknown one. `usedMicros`/`limitMicros` mirror spent/allowance for older
   * rows. A reading from a period that has ended, or one too old to trust, is not shown as the current balance.
   */
  async function providerAccount(source: FundingRow): Promise<ProviderAccountView | null> {
    const fresh = await readSource(source.id);
    if (!fresh || !PROVIDER_ACCOUNT_SOURCES.includes(fresh.provider as (typeof PROVIDER_ACCOUNT_SOURCES)[number])) return null;
    const latest = await newestAccountReading(fresh.id);
    const stale = !latest || now().getTime() - latest.takenAt.getTime() >= PROVIDER_USAGE_REFRESH_MS;
    const failedAt = lastFailed.get(accountFailedKey(fresh.id));
    const backingOff = failedAt !== undefined && now().getTime() - failedAt < PROVIDER_QUOTA_FAIL_BACKOFF_MS;
    if (stale && !backingOff) {
      const mark = accountMark(fresh);
      const reading = await callProviderAccount(fresh, mark);
      if (!stillCurrent(mark)) return null;
      if (!reading) {
        // Keep the old reading for a failed call, the same rule the other provider figures use.
        lastFailed.set(accountFailedKey(fresh.id), now().getTime());
      } else {
        const wrote = await db.transaction(async (tx) => {
          if (!(await lockMatches(tx, mark))) return false;
          await tx.insert(providerUsageReadings).values({
            fundingSourceId: fresh.id,
            scope: "account",
            usedMicros: reading.spentMicros ?? 0,
            limitMicros: reading.allowanceMicros,
            detail: {
              remainingMicros: reading.remainingMicros,
              allowanceMicros: reading.allowanceMicros,
              spentMicros: reading.spentMicros,
              periodStart: reading.periodStart,
              periodEnd: reading.periodEnd,
              purchasedMicros: reading.purchasedMicros,
              windowSpentMicros: reading.windowSpentMicros,
              windowRequests: reading.windowRequests,
            },
            takenAt: reading.takenAt,
          });
          await tx.delete(providerUsageReadings).where(and(eq(providerUsageReadings.fundingSourceId, fresh.id), lt(providerUsageReadings.takenAt, new Date(reading.takenAt.getTime() - PROVIDER_QUOTA_HISTORY_MS))));
          return true;
        });
        if (!wrote) return null;
        lastFailed.delete(accountFailedKey(fresh.id));
        return reading;
      }
    }
    const at = await newestAccountReading(fresh.id);
    if (!at) return null;
    const ageMs = Math.max(0, now().getTime() - at.takenAt.getTime());
    if (ageMs > PROVIDER_ACCOUNT_MAX_AGE_MS) return null;
    const d = at.detail;
    const spent = d ? d.spentMicros : Number(at.usedMicros);
    const allowance = d ? d.allowanceMicros : at.limitMicros === null ? null : Number(at.limitMicros);
    const remaining = d
      ? d.remainingMicros
      : allowance !== null && spent !== null
        ? Math.max(0, allowance - spent)
        : null;
    const periodEnd = d ? d.periodEnd : null;
    // An old period's balance is not this cycle's: hide it until a fresh read arrives.
    if (periodEnd && Number.isFinite(Date.parse(periodEnd)) && Date.parse(periodEnd) <= now().getTime()) return null;
    return {
      remainingMicros: remaining,
      allowanceMicros: allowance,
      spentMicros: spent,
      periodStart: d ? d.periodStart : null,
      periodEnd,
      purchasedMicros: d ? d.purchasedMicros : null,
      windowSpentMicros: d ? d.windowSpentMicros : null,
      windowRequests: d ? d.windowRequests : null,
      ageSeconds: Math.round(ageMs / 1000),
    };
  }

  /** One call to Synthetic with the key `providerSecret` chose; never throws and never logs the request or the key. */
  async function callProviderQuota(secretId: string, mark: AccountMark): Promise<ProviderQuota> {
    // A failed or missing reading is unknown, never an error: it must not block a run.
    if (!deps.reveal) return unknown;
    try {
      const key = await deps.reveal(secretId);
      if (!key || !(await stillCurrentInDb(mark))) return unknown;
      // Synthetic's quota endpoint is free and doesn't count against the plan's limits.
      const res = await http("https://api.synthetic.new/v2/quotas", { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) return unknown;
      const q = parseSyntheticQuota(await res.json());
      if (!q) return unknown;
      // Weekly credits are what the plan spends; the request window is only a fallback when Synthetic
      // sends nothing weekly, so an account that doesn't spend it never reads a bare "0 of 500" (BOS-260).
      if (q.weekly) return weeklyReading(q);
      const r = q.requests!;
      return { used: r.used, limit: r.limit, renewsAt: r.renewsAt?.toISOString() ?? null, measure: "requests" };
    } catch {
      return unknown;
    }
  }

  /**
   * Keeps the highest use seen in a usage window for the "Last 8 weeks" history. The reset time is rounded
   * to the hour so jitter in the reported time stays one window.
   */
  async function noteWindowPeak(fundingSourceId: string, window: string, resetsAt: Date, utilization: number, limitValue: number | null = null, tx: Db = db) {
    const end = new Date(Math.round(resetsAt.getTime() / 3_600_000) * 3_600_000);
    await tx
      .insert(fundingWindowSummaries)
      .values({ fundingSourceId, window, resetsAt: end, peakUtilization: utilization, limitValue })
      .onConflictDoUpdate({
        target: [fundingWindowSummaries.fundingSourceId, fundingWindowSummaries.window, fundingWindowSummaries.resetsAt],
        set: { peakUtilization: sql`greatest(${fundingWindowSummaries.peakUtilization}, ${utilization})`, limitValue: sql`coalesce(${limitValue}, ${fundingWindowSummaries.limitValue})` },
      });
  }

  /** The newest stored reading for a source: taken with this key, or with any key when none is given (BOS-4715). */
  async function newestReading(fundingSourceId: string, secretId?: string, tx: Db = db) {
    const [row] = await tx
      .select()
      .from(providerQuotaReadings)
      .where(and(eq(providerQuotaReadings.fundingSourceId, fundingSourceId), ...(secretId ? [eq(providerQuotaReadings.secretId, secretId)] : [])))
      .orderBy(desc(providerQuotaReadings.takenAt))
      .limit(1);
    return row ?? null;
  }

  /**
   * Ends any hold resting on a reading that isn't this source's account (BOS-4715). The samples are ended, not deleted:
   * the scheduler sends its "running again" notice only while a source still has samples.
   */
  async function endHoldSamples(fundingSourceId: string) {
    const at = now();
    await db
      .update(quotaSamples)
      .set({ resetsAt: at })
      .where(and(eq(quotaSamples.fundingSourceId, fundingSourceId), inArray(quotaSamples.window, Object.values(SYNTHETIC_WINDOWS)), gt(quotaSamples.resetsAt, at)));
  }

  /**
   * Feeds a good Synthetic reading into quota_samples, the only table the scheduler's quota hold reads
   * (BOS-852), so a Synthetic plan is held at its hold level like a Claude one (Infinite-mode agents stay
   * exempt in the scheduler). resetsAt is the renewal (for weekly credits the next regeneration, which is
   * when the share used drops), but never less than SYNTHETIC_HOLD_SAMPLE_MS after the reading: each
   * 5-minute refresh then replaces the sample before it lapses, and when Synthetic stops answering the
   * hold lifts on its own instead of sticking on a stale number. An unchanged reading moves the newest
   * row forward instead of adding one, so the table only grows when usage changes.
   */
  async function holdSample(fundingSourceId: string, q: ProviderQuota, takenAt: Date, tx: Db = db) {
    if (q.used === null || q.limit === null || q.limit <= 0) return;
    const window = SYNTHETIC_WINDOWS[q.measure];
    const utilization = q.used / q.limit;
    const renews = q.renewsAt ? Date.parse(q.renewsAt) : NaN;
    // The history row: a weekly plan's window ends at the end of its renewal week (the stored time moves
    // every tick), the request window at its renewal.
    if (!Number.isNaN(renews)) {
      const weekMs = WEEKLY_REGEN_TICK_MS * WEEKLY_REGEN_TICKS;
      const end = q.measure === "weekly" ? new Date((Math.floor(renews / weekMs) + 1) * weekMs) : new Date(renews);
      await noteWindowPeak(fundingSourceId, window, end, utilization, q.limit, tx);
    }
    const resetsAt = new Date(Math.max(Number.isNaN(renews) ? 0 : renews, takenAt.getTime() + SYNTHETIC_HOLD_SAMPLE_MS));
    const [last] = await tx
      .select({ id: quotaSamples.id, utilization: quotaSamples.utilization })
      .from(quotaSamples)
      .where(and(eq(quotaSamples.fundingSourceId, fundingSourceId), eq(quotaSamples.window, window)))
      .orderBy(desc(quotaSamples.observedAt))
      .limit(1);
    // utilization is a 4-byte real, so it never reads back exactly equal to the JS number.
    if (last && Math.abs(last.utilization - utilization) < 1e-6) await tx.update(quotaSamples).set({ observedAt: takenAt, resetsAt }).where(eq(quotaSamples.id, last.id));
    else await tx.insert(quotaSamples).values({ fundingSourceId, window, utilization, resetsAt, observedAt: takenAt });
  }

  async function refreshProviderQuota(source: FundingRow, secretId: string): Promise<ProviderQuota | null> {
    // Per key too: a refresh still under way with the old key must not answer for the new one.
    const refreshKey = `${source.id}:${secretId}`;
    const running = refreshing.get(refreshKey);
    if (running) return running;
    const id = source.id;
    let p!: Promise<ProviderQuota | null>;
    p = (async () => {
      // Re-read the source before its call: refreshSynthetic loaded every source up front, and an earlier slow
      // source may have let this one's key or provider change in the meantime (BOS-4729 security review).
      const fresh = await readSource(id);
      if (!fresh || fresh.provider !== "synthetic") return null;
      const mark = accountMark(fresh);
      const takenAt = now();
      // The last reading was another account's (the key changed, or it was read with another company's): its hold ends
      // and its readings and warnings go, whether or not this call answers. Removing the readings makes this happen once:
      // left there through an outage, they would clear the warnings, and send them again, at every refresh.
      const last = await newestReading(fresh.id);
      if (last && last.secretId !== secretId) {
        if (!(await stillCurrentInDb(mark))) return null;
        await endHoldSamples(fresh.id);
        await db.delete(providerQuotaWarnings).where(eq(providerQuotaWarnings.fundingSourceId, fresh.id));
        await db.delete(providerQuotaReadings).where(eq(providerQuotaReadings.fundingSourceId, fresh.id));
      }
      const q = await callProviderQuota(secretId, mark);
      if (!stillCurrent(mark)) return null;
      // A failure keeps the last good reading: nothing new is stored, so the age shows how old it is.
      if (q.used !== null && q.limit !== null) {
        const used = q.used;
        const limit = q.limit;
        const wrote = await db.transaction(async (tx) => {
          if (!(await lockMatches(tx, mark))) return false;
          const previous = await newestReading(fresh.id, secretId, tx);
          await tx.insert(providerQuotaReadings).values({ fundingSourceId: fresh.id, secretId, used, limit, renewsAt: q.renewsAt ? new Date(q.renewsAt) : null, takenAt });
          // Prune the history to the last 30 days (BOS-239).
          await tx.delete(providerQuotaReadings).where(and(eq(providerQuotaReadings.fundingSourceId, fresh.id), lt(providerQuotaReadings.takenAt, new Date(takenAt.getTime() - PROVIDER_QUOTA_HISTORY_MS))));
          // Weekly credits move 2% at a time, so a refresh between ticks repeats the same point; drop the
          // older copy so the trend counts real changes, not how often the page was refreshed (BOS-260).
          if (previous && previous.used === used && previous.limit === limit) await tx.delete(providerQuotaReadings).where(eq(providerQuotaReadings.id, previous.id));
          await holdSample(fresh.id, q, takenAt, tx);
          return true;
        });
        if (!wrote) return null;
        lastFailed.delete(fresh.id);
      } else {
        // Store nothing on failure, so remember the attempt: the next few loads reuse the old reading
        // instead of each waiting on Synthetic again (BOS-239, review round 2).
        lastFailed.set(fresh.id, takenAt.getTime());
      }
      return q;
    })().finally(() => {
      if (refreshing.get(refreshKey) === p) refreshing.delete(refreshKey);
    });
    refreshing.set(refreshKey, p);
    return p;
  }

  /**
   * The reading to show: the stored one when it's younger than the refresh interval, otherwise a
   * fresh one; and a failed refresh falls back to the last good reading, marked with its age.
   */
  async function providerQuota(source: FundingRow): Promise<ProviderQuotaView | null> {
    const fresh = await readSource(source.id);
    if (!fresh || fresh.provider !== "synthetic") return null;
    const found = await providerSecret(fresh, now());
    if ("why" in found) {
      // No key means no account to read: nothing is asked, nothing saved earlier is shown, and nothing is held on it (BOS-4715).
      await endHoldSamples(fresh.id);
      return { ...unknown, noKey: found.why, ageSeconds: null, history: [], warned: [] };
    }
    const { secretId } = found;
    const latest = await newestReading(fresh.id, secretId);
    const stale = !latest || now().getTime() - latest.takenAt.getTime() >= PROVIDER_QUOTA_REFRESH_MS;
    // During an outage, don't make every load wait on Synthetic again: reuse the old reading until
    // the backoff passes. With no reading to fall back on, still try, so the card turns known
    // again as soon as Synthetic answers (BOS-239, review round 2).
    const failedAt = lastFailed.get(fresh.id);
    const backingOff = !!latest && failedAt !== undefined && now().getTime() - failedAt < PROVIDER_QUOTA_FAIL_BACKOFF_MS;
    if (stale && !backingOff) await refreshProviderQuota(fresh, secretId);
    const after = await readSource(fresh.id);
    if (!after || after.provider !== "synthetic") return null;
    const at = await newestReading(fresh.id, secretId);
    if (!at) return { ...unknown, ageSeconds: null, history: [], warned: [] };
    const history = await db
      .select()
      .from(providerQuotaReadings)
      .where(and(eq(providerQuotaReadings.fundingSourceId, fresh.id), eq(providerQuotaReadings.secretId, secretId)))
      .orderBy(desc(providerQuotaReadings.takenAt))
      .limit(PROVIDER_QUOTA_HISTORY);
    const measure = isWeeklyReading(at.limit) ? ("weekly" as const) : ("requests" as const);
    const weekly = measure === "weekly";
    // On the weekly measure the renewal is the next regeneration, not when the plan ends, so it is
    // not "when it renews": the card says so in words instead of showing a time that would mislead.
    const renewsAt = weekly ? null : at.renewsAt?.toISOString() ?? null;
    const warned = await db
      .select({ threshold: providerQuotaWarnings.threshold })
      .from(providerQuotaWarnings)
      .where(and(eq(providerQuotaWarnings.fundingSourceId, fresh.id), eq(providerQuotaWarnings.period, providerQuotaPeriod(at.renewsAt?.toISOString() ?? null, weekly))));
    return {
      used: at.used,
      limit: at.limit,
      renewsAt,
      measure,
      ageSeconds: Math.max(0, Math.round((now().getTime() - at.takenAt.getTime()) / 1000)),
      history: history.map((h) => ({ used: h.used, limit: h.limit, renewsAt: h.renewsAt?.toISOString() ?? null, takenAt: h.takenAt.toISOString() })),
      warned: warned.map((w) => w.threshold).sort((a, b) => a - b),
    };
  }

  /**
   * Tell the owner once per period when the plan's weekly credits pass 60%, 80% and 92% used (BOS-260).
   * The period is the stored week, so the next week warns again; nothing is sent twice. On an account
   * that reports no weekly credits, the old request window warns at 80% and 100% as before.
   */
  async function providerQuotaNotices(source: FundingRow, notify: (n: { title: string; body: string }) => Promise<unknown>, timeZone = "Europe/London") {
    if (source.provider !== "synthetic") return [];
    const view = await providerQuota(source);
    if (!view || view.used === null || view.limit === null || view.limit <= 0) return [];
    const weekly = view.measure === "weekly";
    // The stored time is the next regeneration for weekly credits (it names the week), the renewal otherwise.
    const period = providerQuotaPeriod(view.history[0]?.renewsAt ?? view.renewsAt, weekly);
    const percent = (view.used / view.limit) * 100;
    const paid = (
      await Promise.all(
        (await db.select({ id: companies.id, name: companies.name }).from(companies)).map(async (c) =>
          (await currentAgents(db, c.id)).filter((a) => a.fundingSourceId === source.id).map((a) => ({ name: a.name, company: c.name })),
        ),
      )
    )
      .flat()
      .sort((a, b) => a.name.localeCompare(b.name));
    const when = (iso: string | null) =>
      iso
        ? `${formatDate("en-GB", new Date(iso), { weekday: "short", day: "numeric", month: "short", timeZone })} at ${formatDate("en-GB", new Date(iso), { hour: "2-digit", minute: "2-digit", timeZone })}`
        : "Synthetic doesn't say";
    // The card says "about X% used": the stored count is the percentage rounded to 0.01 points.
    const usedPercent = Math.floor(percent);
    const leftPercent = 100 - usedPercent;
    const regenAt = view.history[0]?.renewsAt ?? null;
    const thresholds = weekly ? PROVIDER_QUOTA_THRESHOLDS : PROVIDER_QUOTA_REQUEST_THRESHOLDS;
    const sent: number[] = [];
    for (const threshold of thresholds) {
      if (percent < threshold) continue;
      const told = await db.insert(providerQuotaWarnings).values({ fundingSourceId: source.id, period, threshold, warnedAt: now() }).onConflictDoNothing().returning();
      if (!told.length) continue;
      const who = paid.length ? paid.map((a) => `${a.name} (${a.company})`).join(", ") : "no agents right now";
      const title = weekly
        ? leftPercent <= 0
          ? `${source.name}: the weekly Synthetic credits are used up`
          : `${source.name}: about ${usedPercent}% of this week's Synthetic credits are used`
        : threshold >= 100
          ? `${source.name}: the Synthetic request allowance is used up`
          : `${source.name}: ${threshold}% of the Synthetic request allowance is used`;
      const body = weekly
        ? `About ${usedPercent}% of this week's credits are used, ${leftPercent}% left. Credits come back 2% at a time${regenAt ? ` (next about ${when(regenAt)})` : ""}. Paid from it: ${who}. ${holdWords(source, view.measure)}`
        : `${view.used.toLocaleString()} of ${view.limit.toLocaleString()} requests used (${Math.round(percent)}%). It renews ${when(view.renewsAt)}. Paid from it: ${who}. ${holdWords(source, view.measure)}`;
      try {
        await notify({ title, body });
      } catch {
        // The warning never reached the owner: drop the row so the next reading tries again.
        await db.delete(providerQuotaWarnings).where(and(eq(providerQuotaWarnings.fundingSourceId, source.id), eq(providerQuotaWarnings.period, period), eq(providerQuotaWarnings.threshold, threshold)));
        continue;
      }
      sent.push(threshold);
    }
    // Once the allowance is used up and the owner lets work carry on, Synthetic spends the account's
    // paid top-up credit (BOS-934). Synthetic doesn't report that balance, so this once-a-week note is
    // the nearest Boss Man can get to "warn when it runs low". Kept under its own key, 100, so it never
    // displaces the 60/80/92 points; an account held at the limit (the default) never gets it.
    if (weekly && percent >= 100 && carriesOnPastLimit(source, view.measure)) {
      const told = await db.insert(providerQuotaWarnings).values({ fundingSourceId: source.id, period, threshold: TOP_UP_NOTICE, warnedAt: now() }).onConflictDoNothing().returning();
      if (told.length) {
        const urgentOnly = source.kind === "subscription" && source.quotaOverage === "urgent" && !(source.quotaDisabledWindows ?? []).includes(SYNTHETIC_WINDOWS.weekly);
        try {
          await notify({
            title: `${source.name}: the weekly allowance is used up, so work now draws on top-up credit`,
            body: `${urgentOnly ? "Urgent tickets, chats and reviews on this plan keep" : "Work on this plan keeps"} running${regenAt ? ` (credits start coming back about ${when(regenAt)})` : ""}, paid from your Synthetic top-up credit. Synthetic doesn't tell Boss Man the balance, so check it at synthetic.new; when it runs out, Synthetic refuses the runs. To stop spending it, set "I have top-up credit" to hold on the Funding page.`,
          });
          sent.push(TOP_UP_NOTICE);
        } catch {
          await db.delete(providerQuotaWarnings).where(and(eq(providerQuotaWarnings.fundingSourceId, source.id), eq(providerQuotaWarnings.period, period), eq(providerQuotaWarnings.threshold, TOP_UP_NOTICE)));
        }
      }
    }
    return sent;
  }

  /**
   * What a scope spent: all of it, and inside each `[after, before)` range (epoch milliseconds, null
   * for no bound: `after` inclusive, `before` exclusive) asked for. One statement, so a source with
   * 50k cost events costs a scan of the `(funding_source_id, occurred_at)` index, not 50k rows read
   * into JS (BOS-671).
   */
  async function spendFor(where: SQL | undefined, ranges: Array<{ after: number | null; before: number | null }>) {
    const inRange = (r: { after: number | null; before: number | null }) =>
      and(
        r.after !== null ? gte(costEvents.occurredAt, new Date(r.after)) : undefined,
        r.before !== null ? lt(costEvents.occurredAt, new Date(r.before)) : undefined,
      );
    const sumExpr = sql`sum(${costEvents.costMicros})`;
    const sums: Record<string, SQL> = { total: sql<string>`coalesce(${sumExpr}, 0)::text` };
    ranges.forEach((r, i) => {
      const range = inRange(r);
      // An unbounded range is the all-time total; only a bounded one needs the filter. `filter` binds
      // to the aggregate itself, so it sits inside `coalesce` (before the zero fallback).
      sums[`r${i}`] = range
        ? sql<string>`coalesce(${sumExpr} filter (where ${range}), 0)::text`
        : sql<string>`coalesce(${sumExpr}, 0)::text`;
    });
    const [row] = await db.select(sums).from(costEvents).where(where);
    const total = Number(row?.total ?? 0);
    return { total, ranges: ranges.map((_, i) => Number(row?.[`r${i}`] ?? 0)) };
  }

  /**
   * Runs of the last `days` days with no record of which account served them (served-account.ts: "not recorded")
   * whose agent is set to pay from this source: the card says so rather than counting them on the agent's setting.
   * The one place a run query reads the agent's setting, and only to say "these may be yours, nobody recorded it".
   */
  async function notRecordedRuns(id: string, since: Date, now: Date, companyId?: string) {
    const [row] = await db
      .select({ runs: count(), ...runTokensExpr() })
      .from(runs)
      .innerJoin(agents, eq(agents.id, runs.agentId))
      .leftJoin(engagements, eq(engagements.id, runs.engagementId))
      .where(
        and(
          gte(runs.startedAt, since),
          lte(runs.startedAt, now),
          notRecorded(),
          eq(agents.fundingSourceId, id),
          companyId ? sql`coalesce(${engagements.requesterCompanyId}, ${runs.companyId}) = ${companyId}` : undefined,
        ),
      );
    return { runs: Number(row?.runs ?? 0), tokens: tokensFromRow(row) };
  }

  /**
   * How far back a forecast must read a window's samples to see the whole window so far: a day
   * (FORECAST_WINDOW_MS), or longer when the window has more of it left than that (a week's reset).
   */
  function lookbackFor(quota: (typeof quotaSamples.$inferSelect)[], now: Date) {
    const left = Math.max(0, ...quota.filter((q) => q.resetsAt && q.resetsAt.getTime() > now.getTime()).map((q) => q.resetsAt!.getTime() - now.getTime()));
    return Math.max(FORECAST_WINDOW_MS, left);
  }

  async function latestQuota(source: typeof fundingSources.$inferSelect, now: Date) {
    // The newest sample per window, limited to the windows the latest report included (BOS-1916).
    const rows = await db
      .selectDistinctOn([quotaSamples.window])
      .from(quotaSamples)
      .where(eq(quotaSamples.fundingSourceId, source.id))
      .orderBy(quotaSamples.window, desc(quotaSamples.observedAt));
    const current = source.provider === "synthetic" || !rows.length ? rows : currentReportSamples(rows, now);
    return source.provider === "google" ? [...current].sort((a, b) => compareAgyWindowKeys(a.window, b.window)) : current;
  }

  /**
   * The latest reading per window and when each runs out at its own pace (R78, BOS-1012). The rate
   * averages over the whole window so far, or its last day, whichever is longer, so one busy hour
   * can't swing it; the lookback here is wider than that rate's floor so a window starting earlier
   * still has its first reading to average from.
   */
  async function quotaForecasts(source: typeof fundingSources.$inferSelect, now: Date) {
    const fundingSourceId = source.id;
    const quota = source.kind === "subscription" ? await latestQuota(source, now) : [];
    const since = new Date(now.getTime() - lookbackFor(quota, now));
    const recent = quota.length ? await db.select().from(quotaSamples).where(and(eq(quotaSamples.fundingSourceId, fundingSourceId), gte(quotaSamples.observedAt, since))) : [];
    // Each limit runs out at its own cap (Fable's is 50%), and none outlasts the account's weekly limit (BOS-3633).
    const usedUpUntil = weeklyUsedUntil(quota, source.quotaHoldAt ?? 0.95, source.quotaDisabledWindows ?? [], now);
    return {
      quota,
      forecasts: applyWeeklyFirst(Object.fromEntries(quota.map((q) => [q.window, applyWeeklyUsedUp(forecastQuota(recent.filter((r) => r.window === q.window), now, windowCap(q.window)), usedUpUntil)]))),
    };
  }

  return {
    readbackReading,
    async create(input: typeof fundingSources.$inferInsert) {
      const [row] = await db.insert(fundingSources).values(input).returning();
      return row!;
    },

    async update(id: string, patch: Partial<typeof fundingSources.$inferInsert>) {
      // A changed key or provider belongs to a different account: update the source and drop every reading, hold
      // and backoff saved from the old account in one transaction, so a failure can't leave them behind (BOS-4729).
      let changed = false;
      if (patch.secretId !== undefined || patch.provider !== undefined) bumpReadings(id);
      const row = await db.transaction(async (tx) => {
        const [prev] = await tx.select({ secretId: fundingSources.secretId, provider: fundingSources.provider }).from(fundingSources).where(eq(fundingSources.id, id)).for("update");
        const keyChanged = patch.secretId !== undefined && patch.secretId !== prev?.secretId;
        const providerChanged = patch.provider !== undefined && patch.provider !== prev?.provider;
        changed = keyChanged || providerChanged;
        const [updated] = await tx.update(fundingSources).set(patch).where(eq(fundingSources.id, id)).returning();
        if (updated && changed) {
          const changedAt = now();
          await clearAccountReadings(id, tx, changedAt);
        }
        return updated;
      });
      if (changed) bumpReadings(id);
      return row!;
    },

    /**
     * BOS-3379: one Google source (Antigravity terms 6(c)). A save that would make a source Google (a create, or an
     * edit to provider google) takes one lock, re-checks under it and writes in the same transaction, so two saves at
     * once give one source and one refusal. A partial unique index can't do it: Postgres refuses to name an enum value
     * in the release that adds it. Returns the existing source's name when it refuses, else the saved row.
     */
    async saveGoogle(
      save: { create: typeof fundingSources.$inferInsert } | { id: string; patch: Partial<typeof fundingSources.$inferInsert> },
    ): Promise<{ other: string } | { row: typeof fundingSources.$inferSelect }> {
      let changed = false;
      if ("id" in save && (save.patch.secretId !== undefined || save.patch.provider !== undefined)) bumpReadings(save.id);
      const result = await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"funding_sources_one_google"}))`);
        const others = await tx.select({ id: fundingSources.id, name: fundingSources.name }).from(fundingSources).where(eq(fundingSources.provider, "google"));
        const other = others.find((o) => !("id" in save) || o.id !== save.id);
        if (other) return { other: other.name } as const;
        if ("create" in save) {
          const [row] = await tx.insert(fundingSources).values(save.create).returning();
          return { row: row! } as const;
        }
        const [prev] = await tx.select({ secretId: fundingSources.secretId, provider: fundingSources.provider }).from(fundingSources).where(eq(fundingSources.id, save.id)).for("update");
        const keyChanged = save.patch.secretId !== undefined && save.patch.secretId !== prev?.secretId;
        const providerChanged = save.patch.provider !== undefined && save.patch.provider !== prev?.provider;
        changed = keyChanged || providerChanged;
        const [row] = await tx.update(fundingSources).set(save.patch).where(eq(fundingSources.id, save.id)).returning();
        if (row && changed) {
          const changedAt = now();
          await clearAccountReadings(save.id, tx, changedAt);
        }
        return { row: row! } as const;
      });
      // Bump again after commit: a refresh that read the old row while the transaction was running must not pass.
      if (changed && "id" in save) bumpReadings(save.id);
      return result;
    },

    /** Deletes a source with no history; agents on it fall back to none. Null: unknown id. */
    async remove(id: string) {
      const [source] = await db.select({ id: fundingSources.id, provider: fundingSources.provider }).from(fundingSources).where(eq(fundingSources.id, id));
      if (!source) return null;
      // Both tables cascade, so deleting would silently erase them.
      const [costs] = await db.select({ n: count() }).from(costEvents).where(eq(costEvents.fundingSourceId, id));
      // Synthetic's hold samples (BOS-852) are copies of readings Synthetic still has, not history only Boss Man holds.
      // So are Google's (BOS-3379): agy's usage report keeps them, and removing the source is how the owner turns it off.
      const [samples] =
        source.provider === "google"
          ? [{ n: 0 }]
          : await db
              .select({ n: count() })
              .from(quotaSamples)
              .where(and(eq(quotaSamples.fundingSourceId, id), notInArray(quotaSamples.window, Object.values(SYNTHETIC_WINDOWS))));
      if (costs!.n + samples!.n > 0) return "has_history" as const;
      const [agentsOn] = await db.select({ n: count() }).from(agents).where(eq(agents.fundingSourceId, id));
      await db.delete(fundingSources).where(eq(fundingSources.id, id));
      return { agentsUnlinked: agentsOn!.n };
    },

    /**
     * BOS-4729: the value behind a secret was replaced or the secret was deleted. Every source whose provider key
     * comes from it — one attached to the source, or one read through the company-wide grant under its provider's
     * env name — now points at a different account, so clear its readings, holds and backoffs. Returns their ids
     * so callers can also forget cached model lists. `sourceIds` and `grants` are for a delete: the FK has already
     * nulled `secretId` and cascaded the grants away, so the caller passes what it read before deleting.
     * A grant-resolved source is cleared only when its set of granted keys changed (or holds this replaced key), so
     * replacing one company's secret leaves a source on another company's key alone.
     */
    async secretChanged(
      secretId: string,
      info: {
        removed?: boolean;
        grants?: Array<{ envName: string; deployTargetId?: string | null; companyId?: string; secretId?: string }>;
        sourceIds?: string[];
      } = {},
    ) {
      const ids = new Set(info.sourceIds ?? []);
      const direct = await db.select({ id: fundingSources.id }).from(fundingSources).where(eq(fundingSources.secretId, secretId));
      for (const r of direct) ids.add(r.id);
      const grants =
        info.grants ??
        (await db
          .select({ envName: secretGrants.envName, deployTargetId: secretGrants.deployTargetId, companyId: secretGrants.companyId, secretId: secretGrants.secretId })
          .from(secretGrants)
          .where(eq(secretGrants.secretId, secretId)));
      const envNames = new Set(grants.filter((g) => !g.deployTargetId).map((g) => g.envName));
      const providers = Object.entries(PROVIDER_KEY_ENV)
        .filter(([, env]) => envNames.has(env))
        .map(([provider]) => provider) as FundingRow["provider"][];
      for (const provider of providers) {
        const envName = PROVIDER_KEY_ENV[provider]!;
        const current = await grantsForEnv(envName);
        // On a delete the secret's grants are already gone from the table; put them back to know what each source used before.
        const gone: ProviderGrant[] = info.removed
          ? grants
              .filter((g) => g.envName === envName && !g.deployTargetId && g.companyId)
              .map((g) => ({ secretId: g.secretId ?? secretId, companyId: g.companyId!, envName, deployTargetId: null }))
          : [];
        const before = info.removed ? [...current, ...gone] : current;
        const rows = await db
          .select()
          .from(fundingSources)
          .where(and(isNull(fundingSources.secretId), eq(fundingSources.provider, provider)));
        for (const source of rows) {
          const users = await keyUsersFor(source);
          const beforeIds = resolvedKeyIds(source, before, users);
          const afterIds = resolvedKeyIds(source, current, users);
          // Clear when the set of keys changed, or when this replaced or deleted secret is one of the source's keys.
          if (sameKeyIds(beforeIds, afterIds) && !beforeIds.has(secretId) && !afterIds.has(secretId)) continue;
          ids.add(source.id);
        }
      }
      for (const id of ids) {
        bumpReadings(id);
        const changedAt = now();
        await db.transaction(async (tx) => clearAccountReadings(id, tx, changedAt));
        bumpReadings(id);
      }
      return [...ids];
    },

    /**
     * A provider grant under a usage env name changed (granted or revoked). Clear a no-key source of that provider only
     * when its set of granted keys is different before and after, so granting the same key to another company, adding a
     * deploy-target grant or changing an unrelated company's key keeps its readings, history and hold (BOS-4729
     * reviews). Rotation and deletion are handled by `secretChanged`, where the value change is known.
     */
    async providerGrantChanged(change: {
      companyId?: string;
      envName: string;
      secretId?: string;
      deployTargetId?: string | null;
      action?: "grant" | "revoke" | "rotate" | "remove";
    }) {
      if (change.action !== "grant" && change.action !== "revoke") return [];
      // A deploy-target grant is never the key providerSecret resolves to.
      if (change.deployTargetId) return [];
      const provider = Object.entries(PROVIDER_KEY_ENV).find(([, env]) => env === change.envName)?.[0] as FundingRow["provider"] | undefined;
      if (!provider || !change.companyId || !change.secretId) return [];
      const current = await grantsForEnv(change.envName);
      const changedRow: ProviderGrant = { secretId: change.secretId, companyId: change.companyId, envName: change.envName, deployTargetId: null };
      const before =
        change.action === "grant"
          ? (() => {
              const i = current.findIndex((g) => g.secretId === changedRow.secretId && g.companyId === changedRow.companyId && !g.deployTargetId);
              return i === -1 ? current : [...current.slice(0, i), ...current.slice(i + 1)];
            })()
          : [...current, changedRow];
      const rows = await db
        .select()
        .from(fundingSources)
        .where(and(isNull(fundingSources.secretId), eq(fundingSources.provider, provider)));
      const changed: string[] = [];
      for (const source of rows) {
        const users = await keyUsersFor(source);
        const beforeIds = resolvedKeyIds(source, before, users);
        const afterIds = resolvedKeyIds(source, current, users);
        if (sameKeyIds(beforeIds, afterIds)) continue;
        changed.push(source.id);
        bumpReadings(source.id);
        const changedAt = now();
        await db.transaction(async (tx) => clearAccountReadings(source.id, tx, changedAt));
        bumpReadings(source.id);
      }
      return changed;
    },

    /**
     * BOS-3869: a deleted company's secret grants went with it (cascade), and its runs and cost rows too. A no-key
     * source that read its provider key from those grants must forget the old account's readings and hold whenever
     * the set of keys it can read changes. The deleted company counts as a user before the delete only for the sources
     * it really used (recorded before the delete removed its runs and cleared its cost rows' company), and kept cost
     * rows with no company are ignored. For Synthetic the companies whose agents are set to pay from the source count
     * too, as they do when its key is chosen (`providerSecret`, BOS-4715).
     * BOS-4729: the clear uses the same whole-account cleanup as any key change (recorded account change time and
     * revision bump), so late run events and refreshes from the old account cannot write it back.
     */
    async companyGrantsRemoved(change: {
      companyId: string;
      grants: Array<{ secretId: string; companyId: string; envName: string; deployTargetId?: string | null }>;
      usedSourceIds: string[];
      /** The sources its agents were set to pay from. */
      setSourceIds: string[];
    }) {
      const removed = change.grants.filter((g) => g.companyId === change.companyId && !g.deployTargetId);
      const usedSources = new Set(change.usedSourceIds);
      const envNames = new Set(removed.map((g) => g.envName));
      const providers = Object.entries(PROVIDER_USAGE_ENV)
        .filter(([, env]) => env !== undefined && envNames.has(env))
        .map(([provider]) => provider) as FundingRow["provider"][];
      const changed: string[] = [];
      for (const provider of providers) {
        const envName = PROVIDER_USAGE_ENV[provider]!;
        const current = await grantsForEnv(envName);
        const gone: ProviderGrant[] = removed.filter((g) => g.envName === envName).map((g) => ({ secretId: g.secretId, companyId: g.companyId, envName, deployTargetId: null }));
        const before = [...current, ...gone];
        const rows = await db.select().from(fundingSources).where(and(isNull(fundingSources.secretId), eq(fundingSources.provider, provider)));
        for (const source of rows) {
          const afterUsers = await keyUsersFor(source);
          const counted = usedSources.has(source.id) || (source.provider === "synthetic" && change.setSourceIds.includes(source.id));
          const beforeUsers = new Set([...afterUsers, ...(counted ? [change.companyId] : [])]);
          const beforeKeys = resolvedKeyIds(source, before, beforeUsers);
          const afterKeys = resolvedKeyIds(source, current, afterUsers);
          if (sameKeyIds(beforeKeys, afterKeys)) continue;
          changed.push(source.id);
          bumpReadings(source.id);
          const changedAt = now();
          await db.transaction(async (tx) => clearAccountReadings(source.id, tx, changedAt));
          bumpReadings(source.id);
        }
      }
      return changed;
    },

    async list() {
      return db.select().from(fundingSources).orderBy(fundingSources.name);
    },

    async notRecorded(id: string, since: Date, now: Date, companyId?: string) {
      return notRecordedRuns(id, since, now, companyId);
    },

    async status(id: string, now = new Date(), timeZone = "Europe/London") {
      const [source] = await db.select().from(fundingSources).where(eq(fundingSources.id, id));
      if (!source) return null;
      // The credit card reads this cycle's spend; the window is known before any row is read.
      const cycle = source.kind === "api_credit" && source.monthlyGrantMicros != null && source.cycleAnchor ? billingCycle(source.cycleAnchor, now) : null;
      const spend = await spendFor(eq(costEvents.fundingSourceId, id), [boundsAsEpoch(cycle ?? { start: null, end: null })]);
      const credit =
        cycle && source.cycleAnchor && source.monthlyGrantMicros != null
          ? creditStatus({ grantMicros: source.monthlyGrantMicros, anchor: source.cycleAnchor }, [], now, spend.ranges[0])
          : null;
      const { quota, forecasts } = await quotaForecasts(source, now);
      // The window names the latest report includes, so the owner can switch each one on or off (BOS-227). A limit
      // the account stopped reporting leaves the list; its saved on/off choice stays in quotaDisabledWindows (BOS-1916).
      // Synthetic keeps every name it has fed in, as before.
      const windowsSeen =
        source.kind !== "subscription"
          ? []
          : source.provider === "synthetic"
            ? [...new Set((await db.selectDistinct({ window: quotaSamples.window }).from(quotaSamples).where(eq(quotaSamples.fundingSourceId, id))).map((r) => r.window))].sort()
            : source.provider === "google"
              ? quota.map((q) => q.window).sort(compareAgyWindowKeys)
              : quota.map((q) => q.window).sort();
      const low = await this.opencodeLowSince(id, now, 7, timeZone);
      const shares = await sharesOf(source);
      const week = source.kind === "subscription" ? await weekByCompany(source, now) : { weekly: [], meters: [] };
      const weekly = week.weekly.filter((w) => quota.some((q) => q.window === w.window));
      return {
        source,
        credit,
        quota,
        windowsSeen,
        claudeActive: ((await db.select().from(settings).where(eq(settings.key, "claude-active-account")))[0]?.value ?? null) === id,
        forecasts,
        /** Synthetic's own used/limit reading, its age and its history; null for other providers. */
        providerQuota: await providerQuota(source),
        /** The provider's own read-only usage figure beside Boss Man's count (BOS-3337); null when it has no endpoint or key. */
        providerUsage: await providerUsage(source),
        /** BOS-3545: what the daily readback checks this source against (or why nothing), and its newest result. */
        readback: await readbackView(source),
        /** A provider that reports this cycle's balance (Ollama Cloud, BOS-4260); null for other providers, no key, or no reading. */
        providerAccount: await providerAccount(source),
        daily: await this.daily(id, now, timeZone),
        /** For a Google subscription, the last 7 days' tokens and runs split by allowance model group (BOS-4098). */
        ...(source.provider === "google" ? { byGroup: await this.byGroup(id, now, 7, timeZone) } : {}),
        /** The zone the day bars are cut in (BOS-3385), so the page can say so. */
        timeZone,
        /** BOS-3590: agents currently set to be paid from this account, by name with a link, before any run has been charged. */
        assignedAgents: (
          await Promise.all(
            (await db.select({ id: companies.id, name: companies.name }).from(companies)).map(async (c) =>
              (await currentAgents(db, c.id)).filter((a) => a.fundingSourceId === id).map((a) => ({ id: a.id, name: a.name, companyId: c.id, companyName: c.name })),
            ),
          )
        )
          .flat()
          .sort((a, b) => a.name.localeCompare(b.name)),
        /** Runs of the last 7 days that no record ties to an account and whose agents are set to this source: shown apart, never in the bars (BOS-3385). */
        notRecorded: await notRecordedRuns(id, usageWindow(now, timeZone).start, now),
        weeks: await this.weeklyHistory(id, now),
        byCompany: await this.byCompany(id, now, 7, timeZone),
        /** Each company's part of the plan's own weekly reading (BOS-4674), for the weekly limits shown above it. */
        weeklyShares: await withShareStandings(source, weekly, shares, now, week.meters),
        /** The saved shares between companies and the lending switch (DR-099, BOS-4677). */
        shares,
        /** Agents with no account chosen, by company: the shares don't count or hold their work (BOS-4727). */
        outside: await outsideOf(source),
        whoUsedIt: await this.whoUsedIt(id, now, 7, 5, timeZone),
        unpricedRuns: await this.unpricedRuns(id, now, 7, timeZone),
        /**
         * BOS-3540: on OpenCode 1.x an OpenCode run records only its last model call's tokens (and, for a tokens-priced
         * source, too little cost), and that can't be re-costed. This is the earliest such run in the chart's window, or
         * null when every OpenCode run in it was served by OpenCode 2.x (every call counted) or none is OpenCode; see
         * `incompleteSince`.
         */
        incompleteSince: low.incompleteSince,
        /** BOS-4508: the latest last-call-only OpenCode run in the window, so the old note can bound itself to its runs. */
        incompleteUntil: low.incompleteUntil,
        /** BOS-4508: the earliest OpenCode 1.x run counted completely from OpenCode's own store; normally misses only the one title call per session. */
        titleCallLowSince: low.titleCallLowSince,
        /** BOS-4508: the latest complete store-counted OpenCode run in the window, so the title-call note can bound itself to its runs. */
        titleCallLowUntil: low.titleCallLowUntil,
        /** BOS-4618: the earliest OpenCode 1.x run that read low by more than the title call: the store read failed, a reopened session had no starting reading, or the run was cut off before its last turn was counted. */
        fallbackLowSince: low.fallbackLowSince,
        /** BOS-4618: the latest such fallback run in the window, so its note can bound itself to its runs. */
        fallbackLowUntil: low.fallbackLowUntil,
        totalSpentMicros: spend.total,
        // Boss Man only sees its own runs (spike S3: no Admin API on individual accounts).
        coverage: "boss_man_runs_only" as const,
      };
    },

    /**
     * Just the source and its window forecasts, for the quota alert on every `run.quota` event.
     * status() also adds up a week of runs and every cost event, which the alert never reads
     * (BOS-604/BOS-649 T1: that roll-up on each event was what froze the server).
     */
    async forecasts(id: string, now = new Date()) {
      const [source] = await db.select().from(fundingSources).where(eq(fundingSources.id, id));
      if (!source) return null;
      return { source, ...(await quotaForecasts(source, now)) };
    },

    /**
     * Runs this source paid for in the last `days` whose model has no price, so their cost is not counted (BOS-3377).
     * The card says so ("78 runs, no price known for kimi-k3.1-pro: cost not counted") instead of a bare $0.00 and a full
     * bar (BOS-3208 never guesses a price). Read from the one `pricedCoverage` rule (BOS-3381), so the card can't hold a
     * copy of "which runs are unpriced" that disagrees with the spend page: the source is the account that served the run
     * (`servedBy`), the same rule the daily bars use.
     */
    async unpricedRuns(id: string, now = new Date(), days = 7, timeZone = "Europe/London") {
      const since = usageWindow(now, timeZone, days).start; // the chart's window (BOS-3593)
      const c = await pricedCoverage(db, and(gte(runs.startedAt, since), lte(runs.startedAt, now), servedBy(id)));
      // BOS-3485: the models whose price is being looked up now are named apart, so the card says "price being looked up".
      return { runs: c.unpricedRuns, models: c.unpricedModels, tokens: c.unpricedTokens, ...(c.lookingUp ? { lookingUp: c.lookingUp } : {}) };
    },

    /**
     * BOS-3540: on OpenCode 1.x a run normally records only its last model call's tokens (the ACP prompt reply carries
     * one step, and 1.x sends no per-call token figure the runner could sum), so an OpenCode run's tokens — and, for a
     * source priced from tokens (Ollama Cloud), its money — read low by about the number of calls in the turn. Those
     * figures were never stored apart from the low reply and cannot be re-costed. A runner moving to OpenCode 2.x, or
     * counting from OpenCode's own store (BOS-4505), counts every call; this ticket makes the card say which runs read
     * low instead of quietly claiming the low days are complete.
     *
     * Each run is judged by the OpenCode version that actually served it, from the runner's version history
     * (`opencode-version.ts`), not by what the runner reports now (Rex and Dougal: judging by the current runner hid
     * the note the moment a 2.x runner replaced a 1.x one, while up to a week of 1.x runs still read low, and a rollback
     * falsely flagged 2.x runs). A run whose version is unknown reads low. The window is the same `usageWindow` the
     * day bars and totals use (BOS-3593). A Claude or Codex run is unaffected (their reply already adds up every step).
     */
    /**
     * BOS-4508: splits the low-reading OpenCode runs in the window into the two reasons they read low and gives the
     * first and last run of each kind, so the card can bound each note to the runs it is about even in a week of
     * change or after a rollback:
     *  - `incompleteSince`/`incompleteUntil`: 1.x (or unknown) runs not counted from OpenCode's store, which hold only
     *    the last model call;
     *  - `titleCallLowSince`/`titleCallLowUntil`: 1.x (or unknown) runs counted completely from the store (BOS-4505),
     *    which hold every call except the one small title call OpenCode makes for each new session;
     *  - `fallbackLowSince`/`fallbackLowUntil`: BOS-4618 1.x runs on a store-counting runner whose store read failed or
     *    had no starting reading, so they fell back to the reply's last-call figure, or that were cut off before their
     *    last turn was counted; they read low by more than the title call.
     * 2.x runs count every call and are never flagged. Each run's per-run `storeCounted` mark decides; an older runner
     * that sent no mark falls back to its store-use history at the run's start.
     */
    async opencodeLowSince(
      id: string,
      now = new Date(),
      days = 7,
      timeZone = "Europe/London",
    ): Promise<{
      incompleteSince: Date | null;
      incompleteUntil: Date | null;
      titleCallLowSince: Date | null;
      titleCallLowUntil: Date | null;
      fallbackLowSince: Date | null;
      fallbackLowUntil: Date | null;
    }> {
      const since = usageWindow(now, timeZone, days).start; // the chart's window (BOS-3593)
      // A funding source is shared across companies and a runner is per company, so each OpenCode run is judged by the
      // histories of the runner of the company it ran for. `runners.company_id` is unique, so the join is one row.
      const rows = await db
        .select({ startedAt: runs.startedAt, runnerId: runners.id, storeCounted: runs.opencodeStoreCounted })
        .from(runs)
        .innerJoin(agents, eq(agents.id, runs.agentId))
        .leftJoin(runners, eq(runners.companyId, runs.companyId))
        .where(and(gte(runs.startedAt, since), lte(runs.startedAt, now), eq(agents.agentKind, "opencode"), servedBy(id)))
        .orderBy(runs.startedAt);
      const histories = new Map<string, OpencodeTransition[]>();
      const storeHistories = new Map<string, OpencodeStoreTransition[]>();
      const historyOf = async (runnerId: string | null) => {
        if (!runnerId) return { versions: [], stores: [] }; // no runner row: version and store count unknown, so it reads low
        let versions = histories.get(runnerId);
        if (!versions) {
          versions = await opencodeTransitions(db, runnerId);
          histories.set(runnerId, versions);
        }
        let stores = storeHistories.get(runnerId);
        if (!stores) {
          stores = await opencodeStoreTransitions(db, runnerId);
          storeHistories.set(runnerId, stores);
        }
        return { versions, stores };
      };
      let incompleteSince: Date | null = null;
      let incompleteUntil: Date | null = null;
      let titleCallLowSince: Date | null = null;
      let titleCallLowUntil: Date | null = null;
      let fallbackLowSince: Date | null = null;
      let fallbackLowUntil: Date | null = null;
      for (const r of rows) {
        const h = await historyOf(r.runnerId);
        if (majorAt(h.versions, r.startedAt) >= 2) continue;
        // BOS-4618: a runner that sends the per-run mark decides (false = fell back to the last-call figure or was cut
        // off before its last turn was counted); an older runner sent none, so fall back to whether it was counting from
        // the store when the run started.
        if (r.storeCounted === false) {
          fallbackLowSince ??= r.startedAt;
          fallbackLowUntil = r.startedAt;
        } else if (r.storeCounted === true || storeCountedAt(h.stores, r.startedAt)) {
          titleCallLowSince ??= r.startedAt;
          titleCallLowUntil = r.startedAt;
        } else {
          incompleteSince ??= r.startedAt;
          incompleteUntil = r.startedAt;
        }
      }
      return { incompleteSince, incompleteUntil, titleCallLowSince, titleCallLowUntil, fallbackLowSince, fallbackLowUntil };
    },

    /**
     * Use per day for the last 7 days, oldest first (R78): tokens for runs paid from this source
     * (a subscription's real measure) and the money its cost events add up to. Days are the
     * owner's local days (e.g. BST in a UK summer), since that's how Claude's limits are shown.
     */
    async daily(id: string, now = new Date(), timeZone = "Europe/London", days = 7, companyId?: string) {
      // Calendar dates in that zone and the instant the oldest starts: the one window all the card's figures read (BOS-3593).
      const { dates, start: since } = usageWindow(now, timeZone, days);
      const runsHere = await db
        .select({ startedAt: runs.startedAt, input: runs.inputTokens, output: runs.outputTokens, cacheRead: runs.cachedReadTokens, cacheWrite: runs.cachedWriteTokens })
        .from(runs)
        .leftJoin(engagements, eq(engagements.id, runs.engagementId))
        .where(and(gte(runs.startedAt, since), lte(runs.startedAt, now), servedBy(id), companyId ? sql`coalesce(${engagements.requesterCompanyId}, ${runs.companyId}) = ${companyId}` : undefined));
      const moneyWhere = companyId
        ? and(eq(costEvents.fundingSourceId, id), gte(costEvents.occurredAt, since), lte(costEvents.occurredAt, now), sql`coalesce(${costEvents.chargedCompanyId}, ${costEvents.companyId}) = ${companyId}`)
        : and(eq(costEvents.fundingSourceId, id), gte(costEvents.occurredAt, since), lte(costEvents.occurredAt, now));
      const money = await db.select({ occurredAt: costEvents.occurredAt, costMicros: costEvents.costMicros }).from(costEvents).where(moneyWhere);
      // One pass per row, not one per row per day (BOS-643: a week of runs froze the server).
      // `tokens` is all four kinds (BOS-3425); `inputTokens`/`outputTokens` are kept for older readers.
      const byDay = new Map(dates.map((d) => [d, { day: d, runs: 0, tokens: ZERO_TOKENS(), inputTokens: 0, outputTokens: 0, costMicros: 0 }]));
      for (const r of runsHere) {
        const b = byDay.get(dateIn(r.startedAt, timeZone));
        if (!b) continue;
        b.runs++;
        const t = makeTokens(r.input ?? 0, r.output ?? 0, r.cacheRead ?? 0, r.cacheWrite ?? 0);
        addTokens(b.tokens, t);
        b.inputTokens += t.input;
        b.outputTokens += t.output;
      }
      for (const m of money) {
        const b = byDay.get(dateIn(m.occurredAt, timeZone));
        if (b) b.costMicros += m.costMicros;
      }
      return [...byDay.values()];
    },

    /**
     * A Google subscription's last 7 days' runs and tokens split by Antigravity allowance group (BOS-4098),
     * reading the same `usageWindow` and `servedBy` rule as the card's header and daily bars so totals agree.
     */
    async byGroup(id: string, now = new Date(), days = 7, timeZone = "Europe/London") {
      const since = usageWindow(now, timeZone, days).start;
      const rows = await db
        .select({ model: runs.model, runs: count(), ...runTokensExpr() })
        .from(runs)
        .where(and(gte(runs.startedAt, since), lte(runs.startedAt, now), servedBy(id)))
        .groupBy(runs.model);
      const grouped = new Map<string, { group: string; label: string; runs: number; tokens: TokenBreakdown }>();
      for (const r of rows) {
        const group = antigravityModelGroup(r.model) ?? "other";
        const label = agyGroupLabel(group);
        const cur = grouped.get(group) ?? { group, label, runs: 0, tokens: ZERO_TOKENS() };
        cur.runs += Number(r.runs ?? 0);
        addTokens(cur.tokens, tokensFromRow(r));
        grouped.set(group, cur);
      }
      const order = (g: string) => (g === "gemini" ? 0 : g === "partner" ? 1 : 2);
      return [...grouped.values()].sort((a, b) => order(a.group) - order(b.group) || a.group.localeCompare(b.group));
    },

    /**
     * This source's use over the last 7 days, per company: runs and tokens (a subscription's measure)
     * and money from its cost events. The company is the one whose agent did the work.
     */
    async byCompany(id: string, now = new Date(), days = 7, timeZone = "Europe/London") {
      const since = usageWindow(now, timeZone, days).start; // the chart's window, so the companies add up to the header (BOS-3593)
      const used = await db
        .select({ companyId: runs.companyId, runs: count(), ...runTokensExpr() })
        .from(runs)
        .where(and(gte(runs.startedAt, since), lte(runs.startedAt, now), servedBy(id)))
        .groupBy(runs.companyId);
      const money = await db
        .select({ companyId: costEvents.companyId, micros: sql<number>`coalesce(sum(${costEvents.costMicros}), 0)` })
        .from(costEvents)
        .where(and(eq(costEvents.fundingSourceId, id), gte(costEvents.occurredAt, since), lte(costEvents.occurredAt, now)))
        .groupBy(costEvents.companyId);
      const ids = [...new Set([...used.map((u) => u.companyId), ...money.map((m) => m.companyId)])];
      const names = ids.length ? await db.select({ id: companies.id, name: companies.name }).from(companies) : [];
      return ids
        .map((companyId) => {
          const u = used.find((x) => x.companyId === companyId);
          const tokens = tokensFromRow(u);
          return {
            companyId,
            name: names.find((n) => n.id === companyId)?.name ?? "Deleted company",
            runs: Number(u?.runs ?? 0),
            tokens, // all four kinds (BOS-3425); `tokens.total` is the card's figure
            costMicros: Number(money.find((m) => m.companyId === companyId)?.micros ?? 0),
          };
        })
        .sort((a, b) => b.costMicros - a.costMicros || b.tokens.total - a.tokens.total);
    },

    /**
     * "Who used it": this source's last 7 days, split by agent and by project. The run token figures come from the
     * runs themselves (all four kinds, BOS-3425), through `servedBy` so each run is counted on the account that served
     * it (BOS-3385) — a run's cost row carries no token counts, so reading them from cost rows left every agent at 0
     * tokens and left Synthetic/Ollama agents (no cost rows since BOS-3208) out entirely (Brains's trace). Pay-as-you-go
     * spend still comes from the cost rows. Engagement work counts under the charged company and project (R26). Boss
     * Man's own calls outside an agent run (BOS-3334) are held apart in `bossCalls`, from their cost rows, by what made
     * the call, and kept out of the agent and project splits so no agent looks like it spent them.
     */
    async whoUsedIt(id: string, now = new Date(), days = 7, top = 5, timeZone = "Europe/London", companyId?: string) {
      const since = usageWindow(now, timeZone, days).start; // the chart's window (BOS-3593)
      const micros = sql<number>`coalesce(sum(${costEvents.costMicros}), 0)::float8`;
      const costWhere = and(
        eq(costEvents.fundingSourceId, id),
        gte(costEvents.occurredAt, since),
        lte(costEvents.occurredAt, now),
        companyId ? sql`coalesce(${costEvents.chargedCompanyId}, ${costEvents.companyId}) = ${companyId}` : undefined,
      );
      const runWhere = and(
        gte(runs.startedAt, since),
        lte(runs.startedAt, now),
        servedBy(id),
        companyId ? sql`coalesce(${engagements.requesterCompanyId}, ${runs.companyId}) = ${companyId}` : undefined,
      );
      // Spend as before: every cost row on the source, Boss Man's own calls included (they are part of the total).
      const [spend] = await db.select({ micros }).from(costEvents).where(costWhere);
      const totalMicros = Number(spend?.micros ?? 0);
      // Boss Man's own calls (BOS-3334): held apart from the agent and project splits, grouped by what made them.
      const bossRows = await db
        .select({ caller: costEvents.caller, ...costTokensExpr(), micros })
        .from(costEvents)
        .where(and(costWhere, isNotNull(costEvents.caller)))
        .groupBy(costEvents.caller);
      // Tokens from the runner's own runs (all four kinds) plus Boss Man's own calls, so the total is everything the
      // source used and the shares add to 100%. The agent and project splits read only the runs.
      const [runTotals] = await db.select(runTokensExpr()).from(runs).leftJoin(engagements, eq(engagements.id, runs.engagementId)).where(runWhere);
      const totalTokens = bossRows.reduce((acc, r) => (addTokens(acc, tokensFromRow(r)), acc), tokensFromRow(runTotals));
      if (totalTokens.total <= 0 && totalMicros <= 0) return { days, totalTokens: ZERO_TOKENS(), totalMicros: 0, agents: [], projects: [], bossCalls: [] };
      // Spend per agent and per project, from the agent-run cost rows (a caller row would otherwise land under "No project").
      const runCostWhere = and(costWhere, isNull(costEvents.caller), isNotNull(costEvents.runId));
      const spendByAgent = await db
        .select({ key: costEvents.agentId, micros })
        .from(costEvents)
        .where(runCostWhere)
        .groupBy(costEvents.agentId);
      // Spend per project is keyed by project AND charged company, so two companies' "No project" rows never share a key
      // (and the spend one shows is not counted on the other).
      const chargedProject = sql<string | null>`coalesce(${costEvents.chargedProjectId}, ${costEvents.projectId})`;
      const chargedCompanyId = sql<string | null>`coalesce(${costEvents.chargedCompanyId}, ${costEvents.companyId})`;
      const spendByProject = await db
        .select({ key: chargedProject, companyId: chargedCompanyId, micros })
        .from(costEvents)
        .where(runCostWhere)
        .groupBy(chargedProject, chargedCompanyId);
      // Tokens per agent, from the runs.
      const agentRows = await db
        .select({ key: runs.agentId, name: agents.name, ...runTokensExpr(), engaged: sql<boolean>`coalesce(bool_or(${runs.engagementId} is not null), false)` })
        .from(runs)
        .leftJoin(agents, eq(agents.id, runs.agentId))
        .leftJoin(engagements, eq(engagements.id, runs.engagementId))
        .where(runWhere)
        .groupBy(runs.agentId, agents.name);
      // Tokens per project. Engagement work is charged to the requester's company and project (R26), as its spend is; any
      // other run sits under its ticket's project and its own company. A run with neither is "No project".
      const runProject = sql<string | null>`coalesce(${engagements.requesterProjectId}, ${tickets.projectId})`;
      const runCompany = sql<string | null>`coalesce(${engagements.requesterCompanyId}, ${runs.companyId})`;
      const projectRows = await db
        .select({ key: runProject, companyId: runCompany, name: projects.name, company: companies.name, ...runTokensExpr(), engaged: sql<boolean>`coalesce(bool_or(${runs.engagementId} is not null), false)` })
        .from(runs)
        .leftJoin(tickets, eq(tickets.id, runs.ticketId))
        .leftJoin(engagements, eq(engagements.id, runs.engagementId))
        .leftJoin(projects, eq(projects.id, runProject))
        .leftJoin(companies, eq(companies.id, runCompany))
        .where(runWhere)
        .groupBy(runProject, runCompany, projects.name, companies.name);
      // One basis for order and share, so the column adds to 100%: spend when the source has any, else tokens.
      const bySpend = totalMicros > 0;
      const share = (r: { tokens: TokenBreakdown; micros: number }) => (bySpend ? Number(r.micros) / totalMicros : r.tokens.total / totalTokens.total);
      const composite = (key: string | null, companyId: string | null | undefined) => `${key ?? ""}|${companyId ?? ""}`;
      const spendOf = (rows: Array<{ key: string | null; companyId?: string | null; micros: number }>, key: string | null, companyId: string | null) => Number(rows.find((r) => composite(r.key, r.companyId) === composite(key, companyId))?.micros ?? 0);
      const shape = (
        rows: Array<{ key: string | null; name: string | null; company?: string | null; companyId?: string | null; input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null; engaged: boolean }>,
        spendRows: Array<{ key: string | null; companyId?: string | null; micros: number }>,
        unknown: string,
      ) => {
        const sorted = rows
          .map((r) => ({ id: r.key, name: r.name ?? unknown, company: r.company ?? null, tokens: tokensFromRow(r), costMicros: spendOf(spendRows, r.key, r.companyId ?? null), engagement: r.engaged }))
          .sort((a, b) => (bySpend ? b.costMicros - a.costMicros || b.tokens.total - a.tokens.total : b.tokens.total - a.tokens.total || b.costMicros - a.costMicros));
        const list = sorted.slice(0, top).map((r) => ({ ...r, share: share({ tokens: r.tokens, micros: r.costMicros }) }));
        const rest = sorted.slice(top);
        const others = rest.length
          ? { tokens: rest.reduce((acc, r) => (addTokens(acc, r.tokens), acc), ZERO_TOKENS()), costMicros: rest.reduce((n, r) => n + r.costMicros, 0), count: rest.length }
          : null;
        return { rows: list, others: others && { ...others, share: share({ tokens: others.tokens, micros: others.costMicros }) } };
      };
      const a = shape(agentRows, spendByAgent, "Unknown agent");
      const p = shape(projectRows, spendByProject, "No project");
      const bossCalls = bossRows
        .map((r) => ({ caller: r.caller!, label: bossCallerLabel(r.caller) ?? r.caller!, tokens: tokensFromRow(r), costMicros: Number(r.micros), share: share({ tokens: tokensFromRow(r), micros: Number(r.micros) }) }))
        .sort((x, y) => (bySpend ? y.costMicros - x.costMicros : y.tokens.total - x.tokens.total));
      return { days, totalTokens, totalMicros, agents: a.rows, agentsOthers: a.others, projects: p.rows, projectsOthers: p.others, bossCalls };
    },

    /**
     * The last `weeks` weeks of this source, newest first, each week the 7 days ending `now - i weeks`: the
     * peak use at each reset per window, the money its cost events add up to, and the times work was held
     * for its quota. Spend comes from the cost events themselves (not pruned), so it covers every week.
     */
    async weeklyHistory(id: string, now = new Date(), weeks = 8) {
      const weekMs = 7 * 86_400_000;
      const since = new Date(now.getTime() - weeks * weekMs);
      const bucket = (t: Date) => {
        const i = Math.floor((now.getTime() - t.getTime()) / weekMs);
        return i >= 0 && i < weeks ? i : -1;
      };
      const out = Array.from({ length: weeks }, (_, i) => ({
        start: new Date(now.getTime() - (i + 1) * weekMs).toISOString(),
        end: new Date(now.getTime() - i * weekMs).toISOString(),
        plans: new Map<string, { window: string; resets: number; peak: number; limit: number | null }>(),
        spendMicros: 0,
        holds: [] as Array<{ window: string; startedAt: string; endedAt: string | null; ms: number }>,
      }));
      const summaries = await db
        .select()
        .from(fundingWindowSummaries)
        .where(and(eq(fundingWindowSummaries.fundingSourceId, id), gte(fundingWindowSummaries.resetsAt, since), lt(fundingWindowSummaries.resetsAt, now)));
      for (const s of summaries) {
        const i = bucket(s.resetsAt);
        if (i < 0) continue;
        const p = out[i]!.plans.get(s.window) ?? { window: s.window, resets: 0, peak: 0, limit: null };
        p.resets++;
        p.peak = Math.max(p.peak, s.peakUtilization);
        p.limit = s.limitValue ?? p.limit;
        out[i]!.plans.set(s.window, p);
      }
      // Summed in the database: a busy source has many thousands of cost events in 8 weeks.
      const weekIndex = sql<number>`floor((extract(epoch from ${now.toISOString()}::timestamptz) - extract(epoch from ${costEvents.occurredAt})) / ${weekMs / 1000})::int`;
      const spend = await db
        .select({ week: weekIndex, costMicros: sql<number>`coalesce(sum(${costEvents.costMicros}), 0)::float8` })
        .from(costEvents)
        .where(and(eq(costEvents.fundingSourceId, id), gte(costEvents.occurredAt, since), lt(costEvents.occurredAt, now)))
        .groupBy(sql`1`);
      for (const e of spend) if (e.week >= 0 && e.week < weeks) out[e.week]!.spendMicros += Number(e.costMicros);
      const holds = await db.select().from(fundingQuotaHolds).where(and(eq(fundingQuotaHolds.fundingSourceId, id), gte(fundingQuotaHolds.startedAt, since), lt(fundingQuotaHolds.startedAt, now))).orderBy(desc(fundingQuotaHolds.startedAt));
      for (const h of holds) {
        const i = bucket(h.startedAt);
        if (i >= 0) out[i]!.holds.push({ window: h.window, startedAt: h.startedAt.toISOString(), endedAt: h.endedAt?.toISOString() ?? null, ms: (h.endedAt ?? now).getTime() - h.startedAt.getTime() });
      }
      return out.map((w) => ({ ...w, plans: [...w.plans.values()].sort((a, b) => a.window.localeCompare(b.window)) }));
    },

    async recordCost(input: typeof costEvents.$inferInsert, tx: Db = db) {
      const [row] = await tx.insert(costEvents).values(input).returning();
      return row!;
    },

    async recordQuota(fundingSourceId: string, samples: QuotaSample[], observedAt = new Date(), tx: Db = db, runStartedAt?: Date | null) {
      if (samples.length === 0) return [];
      // BOS-4729: a run, quota event or probe that started before the account last changed belongs to the old
      // account; its late reading must not refill the new account's samples or end its used-up hold. A quota event
      // with no run tied to it is accepted only when a run on the new account is going.
      const [src] = await tx.select({ accountChangedAt: fundingSources.accountChangedAt }).from(fundingSources).where(eq(fundingSources.id, fundingSourceId)).for("update");
      const changedAt = src?.accountChangedAt;
      if (changedAt) {
        if (runStartedAt) {
          if (runStartedAt.getTime() < changedAt.getTime()) return [];
        } else {
          const [active] = await tx
            .select({ id: runs.id })
            .from(runs)
            .where(and(eq(runs.fundingSourceId, fundingSourceId), gte(runs.startedAt, changedAt), isNull(runs.endedAt)))
            .limit(1);
          if (!active) return [];
        }
      }
      for (const s of samples) if (s.resetsAt) await noteWindowPeak(fundingSourceId, s.window, s.resetsAt, s.utilization, null, tx);
      // BOS-3701: the account's own reading of the used-up window with room in it ends the used-up hold early.
      await endUsedUpOnReading(tx, fundingSourceId, samples, observedAt);
      return tx
        .insert(quotaSamples)
        .values(
          samples.map((s) => ({
            fundingSourceId,
            window: s.window,
            utilization: s.utilization,
            resetsAt: s.resetsAt,
            status: s.status,
            overageInUse: s.overageInUse,
            observedAt,
          })),
        )
        .returning();
    },

    /**
     * BOS-3379: a runner's reading of Google's agy. Sets the Google source's sign-in state and, when signed in, stores
     * what is left per model group as quota samples (`gemini.five_hour`, used = 1 - left), so the card, the forecast and
     * the hold read them like any subscription's windows. Nothing is stored when the reading couldn't be taken: the
     * card then says "unknown since", never a figure. Returns the state before and after, and whether this reading is a
     * lapse (the sign-in card's trigger), or null with no Google source.
     *
     * The sign-in lives on each runner's own volume, and each company has its own runner, so the state is kept per
     * runner (what the scheduler holds a company's Google work on) and the owner-wide source shows "signed in" while
     * any runner is. Funding sources are the owner's, not a company's: there is one Google source for every company.
     */
    async recordAntigravity(runnerId: string, reading: { signedIn: boolean | "unknown"; windows: Array<{ group: string; window: string; remainingFraction: number; resetsAt: string | null }>; readAt: string; ownerSignedOut?: boolean; stopped?: { reason: string; sure: boolean } }, tx: Db = db) {
      const [source] = await tx.select().from(fundingSources).where(eq(fundingSources.provider, "google")).limit(1);
      if (!source) return null;
      const readAt = new Date(reading.readAt);
      const at = Number.isNaN(readAt.getTime()) ? new Date() : readAt;
      // A lapse is this runner going from signed in to signed out without the owner's Sign out. Not one: the first
      // sign-in (its timer reads "not signed in" before the code is pasted), a second reading after a lapse, and the
      // owner's own Sign out. "unknown" (a reading that failed) between signed in and signed out still counts when
      // Google's allowance was ever read, which only a signed-in agy gives.
      const [prev] = await tx.select({ state: runners.agySigninState, stop: runners.agyStopReason }).from(runners).where(eq(runners.id, runnerId));
      // BOS-4616: a runner that isn't starting agy didn't ask about the sign-in, so its last answer stands beside the reason.
      const stop = reading.stopped?.reason ?? null;
      const state = stop ? (prev?.state ?? "unknown") : reading.signedIn === true ? "signed_in" : reading.signedIn === false ? "signed_out" : "unknown";
      const wasIn = prev?.state === "signed_in" || (prev?.state === "unknown" && (await tx.select({ id: quotaSamples.id }).from(quotaSamples).where(eq(quotaSamples.fundingSourceId, source.id)).limit(1)).length > 0);
      const lapsed = reading.signedIn === false && reading.ownerSignedOut !== true && wasIn;
      await tx.update(runners).set({ agySigninState: state, agySigninCheckedAt: at, agyStopReason: stop }).where(eq(runners.id, runnerId));
      // The owner-wide card shows the best runner: one that is signed in and starts agy, before one that is signed in and doesn't.
      const others = state === "signed_in" && !stop ? [] : await tx.select({ stop: runners.agyStopReason }).from(runners).where(and(eq(runners.agySigninState, "signed_in"), sql`${runners.id} <> ${runnerId}`));
      const elsewhere = others.find((r) => !r.stop) ?? (state === "signed_in" ? undefined : others[0]);
      await tx.update(fundingSources).set({ signinState: elsewhere ? "signed_in" : state, signinCheckedAt: at, signinStopReason: elsewhere ? elsewhere.stop : stop }).where(eq(fundingSources.id, source.id));
      if (reading.signedIn === true && reading.windows.length) {
        const samples: QuotaSample[] = reading.windows.map((w) => ({
          provider: "google",
          window: agyWindowKey(w),
          utilization: Math.min(Math.max(1 - w.remainingFraction, 0), 1),
          resetsAt: agyRealResetDate(w.resetsAt),
          status: w.remainingFraction <= 0 ? "rejected" : null,
          overageInUse: false,
        }));
        // A fresh runner reading, not a run event: tie it to the reading's own time.
        await this.recordQuota(source.id, samples, at, tx, at);
      }
      return { source, before: source.signinState, after: state, lapsed, wasStopped: !!prev?.stop };
    },

    /** Raw adapter payloads straight from the runner. */
    async recordQuotaFromAdapter(fundingSourceId: string, payload: { claudeMeta?: unknown; codexRateLimits?: unknown }, tx: Db = db, runStartedAt?: Date | null) {
      const samples = [...parseClaudeRateLimit(payload.claudeMeta), ...parseCodexRateLimits(payload.codexRateLimits)];
      return this.recordQuota(fundingSourceId, samples, new Date(), tx, runStartedAt);
    },

    /**
     * Refresh every Synthetic source's cached reading (a no-op within the 5-minute window), warn the
     * owner once per period at 80% and 100%, and prune old readings. `notify` is given the owner's
     * notification service; this never throws into the caller.
     */
    async refreshSynthetic(notify: (n: { title: string; body: string; level: "flag"; link: string }) => Promise<unknown>, timeZone?: string) {
      const sources = await db.select().from(fundingSources).where(eq(fundingSources.provider, "synthetic"));
      const out: Array<{ id: string; name: string; warned: number[] }> = [];
      for (const source of sources) {
        try {
          const warned = await providerQuotaNotices(source, (n) => notify({ ...n, level: "flag", link: "#/funding" }), timeZone);
          out.push({ id: source.id, name: source.name, warned });
        } catch {
          // A quota failure only leaves the reading stale; it never blocks anything.
        }
      }
      return out;
    },

    /**
     * A read-only readout of each Claude subscription's stored quota reports for server_status (BOS-2676): the
     * newest `batches` reports (rows sharing one observedAt), each with its windows, so an agent can see whether
     * a limit such as Fable is still reported, and whether reports alternate between window sets. A row Boss Man
     * wrote itself on a weekly-limit stop (seven_day, 100%, rejected, resetting exactly an hour after it was
     * observed) is flagged bossManWritten; every other row came from a real Claude report.
     */
    async claudeQuotaReports(batches = 12) {
      const sources = await db.select().from(fundingSources).where(and(eq(fundingSources.kind, "subscription"), eq(fundingSources.provider, "anthropic"))).orderBy(fundingSources.name);
      const out = [];
      for (const source of sources) {
        const rows = await db.select().from(quotaSamples).where(eq(quotaSamples.fundingSourceId, source.id)).orderBy(desc(quotaSamples.observedAt)).limit(batches * 6);
        const byTime = new Map<number, typeof rows>();
        for (const r of rows) byTime.set(r.observedAt.getTime(), [...(byTime.get(r.observedAt.getTime()) ?? []), r]);
        const reports = [...byTime.entries()].slice(0, batches).map(([at, list]) => ({
          observedAt: new Date(at).toISOString(),
          windows: list
            .map((r) => ({
              window: r.window,
              utilization: r.utilization,
              resetsAt: r.resetsAt?.toISOString() ?? null,
              status: r.status,
              bossManWritten: r.window === "seven_day" && r.utilization === 1 && r.status === "rejected" && r.resetsAt != null && r.resetsAt.getTime() - at === 3_600_000,
            }))
            .sort((a, b) => a.window.localeCompare(b.window)),
        }));
        out.push({ fundingSourceId: source.id, name: source.name, reports });
      }
      return out;
    },

    /**
     * What the CEO sees: every Synthetic source's reading, its age, history and warnings had (BOS-239).
     * The reading is the owner's own plan, so every company's CEO may see it; but agent names are
     * company-scoped (BOS-224): only the calling company's agents are named, and agents another
     * company runs on the same plan are counted, not named.
     */
    async syntheticUsage(companyId: string) {
      const sources = await db.select().from(fundingSources).where(eq(fundingSources.provider, "synthetic")).orderBy(fundingSources.name);
      const out = [];
      for (const source of sources) {
        const reading = await providerQuota(source);
        const paid = (
          await Promise.all(
            (await db.select({ id: companies.id, name: companies.name }).from(companies)).map(async (c) =>
              (await currentAgents(db, c.id)).filter((a) => a.fundingSourceId === source.id).map((a) => ({ name: a.name, company: c.name, companyId: c.id, model: a.model })),
            ),
          )
        )
          .flat()
          .sort((a, b) => a.name.localeCompare(b.name));
        const mine = paid.filter((a) => a.companyId === companyId);
        out.push({
          fundingSourceId: source.id,
          name: source.name,
          reading,
          agents: mine.map((a) => ({ name: a.name, model: a.model })),
          // Agents outside this company on the same plan: counted, never named.
          otherCompaniesAgents: paid.length - mine.length,
        });
      }
      return out;
    },

    async createPolicy(input: typeof budgetPolicies.$inferInsert) {
      const [row] = await db.insert(budgetPolicies).values(input).returning();
      return row!;
    },

    async budgetStatuses(now = new Date()) {
      const policies = await db.select().from(budgetPolicies).orderBy(budgetPolicies.createdAt);
      const sources = new Map((await db.select().from(fundingSources)).map((s) => [s.id, s]));
      const out = [];
      for (const p of policies) {
        // Engagement charge-back (R26): spend counts against the company and project it was charged to.
        const scope =
          p.scopeKind === "instance"
            ? sql`true`
            : p.scopeKind === "company"
            ? sql`coalesce(${costEvents.chargedCompanyId}, ${costEvents.companyId}) = ${p.scopeId}`
            : p.scopeKind === "project"
              ? sql`coalesce(${costEvents.chargedProjectId}, ${costEvents.projectId}) = ${p.scopeId}`
              : eq(costEvents.agentId, p.scopeId);
        const where = p.fundingSourceId ? and(scope, eq(costEvents.fundingSourceId, p.fundingSourceId)) : scope;
        const source = p.fundingSourceId ? sources.get(p.fundingSourceId) : undefined;
        const window = toWindow(p, source);
        const spend = await spendFor(where, [boundsAsEpoch(windowBounds(window, now))]);
        // BOS-3382: a cap whose agents ran an unpriced model can't be measured by summing priced cost alone.
        const unpriced = await unpricedRunsInScope(db, p, window, now);
        out.push({
          policy: p,
          status: budgetStatus({ limitMicros: p.limitMicros, window, onLimit: p.onLimit, warnAt: p.warnAt }, [], now, spend.ranges[0], unpriced),
        });
      }
      return out;
    },
  };
}

