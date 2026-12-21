/**
 * DR-085 (BOS-3392): the funding-figure check of the stuck-work ledger (wider check 3 of the 2 Dec Funding review).
 *
 * On 2 Dec the owner caught two wrong Funding figures by comparing them with the provider's own app; Boss Man never made
 * that comparison itself. Once a day, for each Claude subscription account, this compares two things for the last complete
 * UTC day: the tokens of the runs the account served (`servedBy`, the one reader BOS-3390 added), and whether the account's
 * own stored quota reading moved. The readings are rounded percentages and a window resets by itself, so the test is "moved
 * at all", never an exact match:
 *
 * - booked use, a flat reading (or no reading at all): the use may be booked to the wrong account, or the readings stopped.
 * - a rising reading, almost nothing booked: something used the account that Boss Man did not run (the owner's own use in the
 *   Claude app moves the same reading), or runs were booked to another account.
 *
 * One CEO fault per account, keyed `funding-figure-mismatch:<account>`. It clears when the next complete day agrees. Like
 * trend-up this is an adapter kind: no deadline row, the pass calls `fundingFigureMismatch` once a day. Imports only types
 * from the ledger, so the ledger can add its rule without a cycle.
 *
 * BOS-3545 widened it from Claude accounts to every funding source, by the provider's mark in `PROVIDER_READBACK` (shared):
 * a quota reading ("moved at all", as above: Claude and Synthetic plans), or an exact figure the provider publishes (Ollama's
 * daily usage; OpenRouter's all-time total, day on day), compared with the cost rows booked to the source for the same
 * period within `READBACK_TOLERANCE`. Each day's result per source is kept in `funding_readbacks`: the Funding card shows it,
 * and the closer reads it instead of calling the provider on every sweep. A source with no figure is not compared; its card
 * says so ("no outside figure to check against").
 */
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { READBACK_TOLERANCE, providerLabel, readbackFor } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, costEvents, detectorTallies, fundingReadbacks, fundingSources, quotaSamples, runs } from "../db/schema.js";
import type { ClearWhen } from "./alert-clearing.js";
import { servedBy } from "./served-account.js";
import type { ExpectRow, ExpectRule } from "./stuck-ledger.js";

export const FUNDING_KINDS = ["funding-figure-mismatch"] as const;
export type FundingKind = (typeof FUNDING_KINDS)[number];

/** Input + output tokens a day on one account that must have moved its own reading. A first value: the fault words give the figures, so the CEO can judge. */
export const BOOKED_FLOOR_TOKENS = 1_000_000;
/** Tokens a day that count as "nothing booked" when the reading rose: a stray test run is not use. */
export const QUIET_TOKENS = 10_000;
/** The check runs once a day from this UTC hour, so the day it reads is complete and the day's last refresh is in. */
export const CHECK_FROM_UTC_HOUR = 1;
/** Two reset times closer than this are the same window (the adapter's reset time jitters by seconds). */
const SAME_WINDOW_MS = 60_000;
const EPSILON = 1e-9;

export type FigureSample = { window: string; utilization: number; resetsAt: Date | null; observedAt: Date; status?: string | null };
export type WindowMove = { window: string; from: number; to: number };
export type FigureVerdict =
  | { verdict: "agree"; tokens: number; readings: number }
  | { verdict: "booked-flat"; tokens: number; readings: number; level: number | null }
  | { verdict: "reading-moved"; tokens: number; readings: number; rose: WindowMove[] };

const pct = (u: number) => `${Math.round(u * 100)}%`;
const dayOf = (d: Date) => d.toISOString().slice(0, 10);
const tokensText = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)} million` : n.toLocaleString("en-GB"));

/** The last complete UTC day before `at`: its bounds. */
export function lastCompleteDay(at: Date): { start: Date; end: Date; label: string } {
  const end = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  const start = new Date(end.getTime() - 86_400_000);
  return { start, end, label: dayOf(start) };
}

/** A Boss Man-written row (the weekly-limit stop: seven_day, 100%, rejected, resetting exactly an hour on) is not the provider's reading. */
function bossManWritten(s: FigureSample): boolean {
  return s.window === "seven_day" && s.utilization === 1 && s.status === "rejected" && s.resetsAt != null && s.resetsAt.getTime() - s.observedAt.getTime() === 3_600_000;
}

/** Two readings are of the same stretch of a window when neither has a reset time, or their reset times are within a minute. */
function sameWindow(a: Date | null, b: Date | null): boolean {
  if (!a || !b) return !a && !b;
  return Math.abs(a.getTime() - b.getTime()) < SAME_WINDOW_MS;
}

/**
 * What the day's readings did, window by window. Each sample inside the day is compared with the one before it in the same
 * window (the last one before the day for the first): same reset time, a different level = it moved; a rise = it rose.
 * A window that rolled over and starts above 0% already had use in it, so it counts as a rise. A sample with nothing before
 * it cannot be compared and is not counted as a reading.
 *
 * `oneWindow` (Synthetic's weekly credits, BOS-3545): the stored reset time moves on every refresh and the credits come
 * back a little at a time, so every sample is one stretch of the window and only a rise counts as use.
 */
export function readingMoves(samples: readonly FigureSample[], start: Date, end: Date, opts: { oneWindow?: boolean } = {}): { readings: number; moved: boolean; rose: WindowMove[]; level: number | null } {
  const byWindow = new Map<string, FigureSample[]>(); // not state: a local built and returned within this call
  for (const s of [...samples].filter((x) => !bossManWritten(x)).sort((a, b) => a.observedAt.getTime() - b.observedAt.getTime())) byWindow.set(s.window, [...(byWindow.get(s.window) ?? []), s]);
  let readings = 0;
  let moved = false;
  let level: number | null = null;
  const rose: WindowMove[] = [];
  for (const [window, list] of byWindow) {
    let prev: FigureSample | null = null;
    let from: number | null = null;
    for (const s of list) {
      const inDay = s.observedAt >= start && s.observedAt < end;
      if (inDay) {
        level = Math.max(level ?? 0, s.utilization);
        if (prev) {
          readings++;
          const same = opts.oneWindow || sameWindow(prev.resetsAt, s.resetsAt);
          if (opts.oneWindow ? s.utilization > prev.utilization + EPSILON : same ? Math.abs(s.utilization - prev.utilization) > EPSILON : s.utilization > EPSILON) moved = true;
          if (same ? s.utilization > prev.utilization + EPSILON : s.utilization > EPSILON) {
            from = from ?? (same ? prev.utilization : 0);
            const existing = rose.find((r) => r.window === window);
            if (existing) existing.to = s.utilization;
            else rose.push({ window, from, to: s.utilization });
          }
        }
      }
      prev = s;
    }
  }
  return { readings, moved, rose, level };
}

/** The comparison itself, on figures already read: booked tokens for the day and the account's stored readings. Pure. */
export function compareFigures(tokens: number, samples: readonly FigureSample[], start: Date, end: Date, opts: { oneWindow?: boolean } = {}): FigureVerdict {
  const m = readingMoves(samples, start, end, opts);
  if (tokens >= BOOKED_FLOOR_TOKENS && !m.moved) return { verdict: "booked-flat", tokens, readings: m.readings, level: m.level };
  if (tokens < QUIET_TOKENS && m.rose.length) return { verdict: "reading-moved", tokens, readings: m.readings, rose: m.rose };
  return { verdict: "agree", tokens, readings: m.readings };
}

/** Tokens booked to one account for a UTC day (input + output of the runs it served, across companies: an account is the owner's, not a company's). */
export async function bookedTokens(db: Db, sourceId: string, start: Date, end: Date): Promise<number> {
  const [r] = await db
    .select({ n: sql<number>`coalesce(sum(coalesce(${runs.inputTokens}, 0) + coalesce(${runs.outputTokens}, 0)), 0)::float8` })
    .from(runs)
    .where(and(gte(runs.startedAt, start), lt(runs.startedAt, end), servedBy(sourceId)));
  return Number(r?.n ?? 0);
}

/** The verdict for one account on the last complete UTC day before `at` (the daily check's and the closer's one reading). Null when the account is gone. */
export async function fundingFigureVerdict(db: Db, sourceId: string, at: Date): Promise<(FigureVerdict & { name: string; day: string; provider: string }) | null> {
  const [src] = await db.select({ name: fundingSources.name, provider: fundingSources.provider }).from(fundingSources).where(eq(fundingSources.id, sourceId));
  if (!src) return null;
  const { start, end, label } = lastCompleteDay(at);
  const samples = await db
    .select({ window: quotaSamples.window, utilization: quotaSamples.utilization, resetsAt: quotaSamples.resetsAt, observedAt: quotaSamples.observedAt, status: quotaSamples.status })
    .from(quotaSamples)
    // From a day before, so the day's first sample has something to be compared with.
    .where(and(eq(quotaSamples.fundingSourceId, sourceId), gte(quotaSamples.observedAt, new Date(start.getTime() - 86_400_000)), lt(quotaSamples.observedAt, end)));
  return { ...compareFigures(await bookedTokens(db, sourceId, start, end), samples, start, end, { oneWindow: src.provider === "synthetic" }), name: src.name, day: label, provider: src.provider };
}

// ---- Exact figures (BOS-3545): a provider's own dollars and tokens against the cost rows booked to the source ----

/** Below these gaps a day is not compared as a mismatch, whatever the share: a few cents or a short test run is noise. First values, stated on the card. */
export const READBACK_FLOOR_MICROS = 500_000;
export const READBACK_FLOOR_TOKENS = 200_000;

/**
 * The provider's own figure for one period, read by the funding service (it holds the key and the HTTP client), or why none
 * could be read. `oneSided`: the provider's figure covers more than this source (OpenRouter's account-wide total), so only
 * Boss Man booking more than the provider counts as a gap.
 */
export type ReadbackReading =
  | { ok: true; from: Date; until: Date; usedMicros: number | null; tokens: number | null; oneSided?: boolean; period: string }
  | { ok: false; why: string };

export type Figures = { micros: number | null; tokens: number | null };

/** The cost rows booked to one source in a period: dollars and all four kinds of tokens (the Funding card's own total). */
export async function bookedFigures(db: Db, sourceId: string, from: Date, until: Date): Promise<{ micros: number; tokens: number }> {
  const [r] = await db
    .select({
      micros: sql<number>`coalesce(sum(${costEvents.costMicros}), 0)::float8`,
      tokens: sql<number>`coalesce(sum(coalesce(${costEvents.inputTokens}, 0) + coalesce(${costEvents.outputTokens}, 0) + coalesce(${costEvents.cacheReadTokens}, 0) + coalesce(${costEvents.cacheWriteTokens}, 0)), 0)::float8`,
    })
    .from(costEvents)
    .where(and(eq(costEvents.fundingSourceId, sourceId), gte(costEvents.occurredAt, from), lt(costEvents.occurredAt, until)));
  return { micros: Number(r?.micros ?? 0), tokens: Number(r?.tokens ?? 0) };
}

/** Whether one pair of figures is apart: beyond the tolerance share of the larger, and by more than the floor. Pure. */
export function figuresApart(provider: number, booked: number, floor: number, oneSided = false): boolean {
  const gap = oneSided ? booked - provider : Math.abs(provider - booked);
  return gap > floor && gap > READBACK_TOLERANCE * Math.max(provider, booked);
}

/** The exact comparison: a gap when dollars or tokens (each only where the provider sent it) are apart. Pure. */
export function compareExact(provider: Figures, booked: { micros: number; tokens: number }, oneSided = false): "agree" | "gap" {
  const money = provider.micros !== null && figuresApart(provider.micros, booked.micros, READBACK_FLOOR_MICROS, oneSided);
  const tokens = provider.tokens !== null && figuresApart(provider.tokens, booked.tokens, READBACK_FLOOR_TOKENS, oneSided);
  return money || tokens ? "gap" : "agree";
}

const usdText = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
const figureText = (f: Figures) => [f.micros === null ? null : usdText(f.micros), f.tokens === null ? null : `${tokensText(f.tokens)} tokens`].filter(Boolean).join(" and ") || "no figure";
const ratioText = (provider: Figures, booked: { micros: number; tokens: number }) => {
  const [p, b] = provider.micros !== null && provider.micros > 0 && booked.micros > 0 ? [provider.micros, booked.micros] : provider.tokens !== null && booked.tokens > 0 ? [provider.tokens, booked.tokens] : [0, 0];
  return p && b ? ` (the provider's figure is ${(p / b).toFixed(p / b >= 10 ? 0 : 1)} times Boss Man's)` : "";
};

/** The words for one exact comparison, both figures named: the card's line and, on a gap, the fault's text. */
export function exactWords(name: string, provider: string, r: Extract<ReadbackReading, { ok: true }>, booked: { micros: number; tokens: number }, verdict: "agree" | "gap"): string {
  const label = providerLabel(provider);
  const theirs = { micros: r.usedMicros, tokens: r.tokens };
  const both = `Boss Man booked ${figureText({ micros: booked.micros, tokens: r.tokens === null ? null : booked.tokens })} to "${name}" for ${r.period}; ${label}'s own figure for the same period is ${figureText(theirs)}`;
  if (verdict === "agree") return `${both}. They agree within ${Math.round(READBACK_TOLERANCE * 100)}%.`;
  const scope = r.oneSided ? ` ${label}'s figure covers the whole account, so only Boss Man booking more than it counts.` : ` ${label}'s figure also counts use outside Boss Man with the same account (the owner's own, or another machine), so check that first.`;
  return `${both}${ratioText(theirs, booked)}: more than ${Math.round(READBACK_TOLERANCE * 100)}% apart.${scope} Otherwise Boss Man is recording this source's use wrongly: find which runs' tokens or cost are missing or extra, then say what you found.`;
}

/** Keeps one day's result for a source (a later pass the same day replaces it). */
async function recordReadback(db: Db, sourceId: string, day: string, verdict: "agree" | "gap" | "unread", words: string, at: Date): Promise<void> {
  await db
    .insert(fundingReadbacks)
    .values({ fundingSourceId: sourceId, day, verdict, words, checkedAt: at })
    .onConflictDoUpdate({ target: [fundingReadbacks.fundingSourceId, fundingReadbacks.day], set: { verdict, words, checkedAt: at } });
}

/**
 * Whether a source's figures agree now, for the closer: a quota-reading source is compared again; any other reads the kept
 * result for the last complete day (the daily check wrote it; before it runs that day nothing agrees yet). Null when the
 * source is gone.
 */
export async function fundingFiguresAgreeNow(db: Db, sourceId: string, at: Date): Promise<{ agree: boolean; reason: string } | null> {
  const [src] = await db.select({ provider: fundingSources.provider, kind: fundingSources.kind }).from(fundingSources).where(eq(fundingSources.id, sourceId));
  if (!src) return null;
  if (readbackFor(src.provider, src.kind).figure === "quota-moved") {
    const v = await fundingFigureVerdict(db, sourceId, at);
    if (!v) return null;
    return { agree: v.verdict === "agree", reason: `the account's booked use and its own quota reading agree for ${v.day}` };
  }
  const { label } = lastCompleteDay(at);
  const [row] = await db.select({ verdict: fundingReadbacks.verdict }).from(fundingReadbacks).where(and(eq(fundingReadbacks.fundingSourceId, sourceId), eq(fundingReadbacks.day, label)));
  return { agree: row?.verdict === "agree", reason: `Boss Man's figure and the provider's own agree for ${label}` };
}

type FundingRef = { sourceId: string; name: string; day: string; verdict: Exclude<FigureVerdict["verdict"], "agree"> | "gap"; tokens: number; readings: number; level: number | null; rose: WindowMove[]; provider?: string; text?: string };

export const FUNDING_RULES: Record<FundingKind, ExpectRule> = {
  // An event, not a wait: the daily check raises it and the closer withdraws it, so there is nothing for a deadline row to meet.
  "funding-figure-mismatch": {
    dueAfterMin: 0,
    actByMin: 60,
    source: "adapter",
    met: async () => "a funding-figure mismatch is a reading, not a wait to end",
    // The CEO decides what a mismatch means (a wrongly booked run, a stale reading, the owner's own use).
    fixer: async () => null,
    blocksOwner: async () => false,
    faultKey: (row) => `funding-figure-mismatch:${(row.subjectRef as FundingRef).sourceId}`,
    async words(_db, row) {
      // Defaults so a row with a bare reference (the guard test's placeholder) still reads as words.
      const r = { name: "", day: "", tokens: 0, readings: 0, level: null, rose: [], ...(row.subjectRef as Partial<FundingRef>) } as FundingRef;
      // An exact figure's words were written by the check with both figures in them (exactWords).
      if (r.verdict === "gap") return r.text ?? `Boss Man's figure for "${r.name}" and the provider's own are apart for ${r.day} (UTC).`;
      const [who, app] =
        r.provider === "synthetic" ? ["Synthetic plan", "on Synthetic's own site"] : r.provider === "google" ? ["Google plan", "in Google's own apps (Gemini, Antigravity)"] : ["Claude account", "in the Claude app"];
      if (r.verdict === "booked-flat") {
        const reading = r.readings === 0 ? "no quota reading was stored for it at all" : `its own quota reading did not move all day (${r.readings} readings, highest ${r.level === null ? "unknown" : pct(r.level)})`;
        return `The Funding page shows the ${who} "${r.name}" used ${tokensText(r.tokens)} tokens on ${r.day} (UTC), but ${reading}. Either those runs are booked to the wrong account or the account's readings stopped arriving. Compare with the account's own usage ${app}, then say what you found.`;
      }
      const rose = r.rose.map((w) => `${w.window.replace(/_/g, " ")} ${pct(w.from)} to ${pct(w.to)}`).join(", ");
      return `The ${who} "${r.name}" own quota reading rose on ${r.day} (UTC): ${rose}. Boss Man booked ${r.tokens === 0 ? "no use" : `only ${tokensText(r.tokens)} tokens`} to it that day. The owner's own use of the account ${app} moves the same reading, so check that first; if it was not that, runs are booked to another account.`;
    },
    clearWhen: (row): ClearWhen => ({ kind: "fundingFiguresAgree", sourceId: (row.subjectRef as FundingRef).sourceId }),
  },
};

/** A fault to raise for a mismatch: the ledger's raiseFault does the card (passed in to avoid a runtime cycle). */
export type FundingFault = { companyId: string; kind: "funding-figure-mismatch"; key: string; ticketId: null; evidence: string; fixerAgentId: null; blocksOwner: false; clearWhen: ClearWhen };

/**
 * The daily check. From 01:00 UTC, once a day (the day's tally row says it ran), for each funding source whose provider
 * has a figure: compare the last complete day's booked use with it, keep the result, and raise one CEO fault, keyed per
 * source, on a mismatch. The faults go to the company that runs Boss Man (`home`): the accounts belong to the owner, not a
 * company. A second day still wrong folds into the open card; a day that agrees lets the closer withdraw it. A provider
 * figure that can't be read (no key, the call failed) is kept as "unread" with the reason, shown on the card; it raises
 * nothing and is not retried until the next day (Ollama allows 10 calls a minute; one a day is plenty).
 */
export async function fundingFigureMismatch(
  db: Db,
  at: Date,
  deps: {
    home: () => Promise<string | null>;
    raise: (f: FundingFault) => Promise<{ id: string } | null>;
    openFault: (companyId: string, key: string) => Promise<{ id: string } | null>;
    capped: (companyId: string, t: Date) => Promise<boolean>;
    tally: (companyId: string, kind: string, at: Date, add: { checked: number; found: number; raised: number }) => Promise<void>;
    /** BOS-3545: the provider's own figure for a source (the funding service's `readbackReading`). Absent: exact sources are "unread". */
    reading?: (sourceId: string, at: Date) => Promise<ReadbackReading>;
  },
): Promise<number> {
  if (at.getUTCHours() < CHECK_FROM_UTC_HOUR) return 0;
  const home = await deps.home();
  if (!home) return 0;
  const [exists] = await db.select({ id: companies.id }).from(companies).where(eq(companies.id, home));
  if (!exists) return 0;
  const [ran] = await db
    .select({ checked: detectorTallies.checked })
    .from(detectorTallies)
    .where(and(eq(detectorTallies.companyId, home), eq(detectorTallies.kind, "funding-figure-mismatch"), eq(detectorTallies.day, dayOf(at))));
  if (ran) return 0;
  const all = await db.select({ id: fundingSources.id, name: fundingSources.name, provider: fundingSources.provider, kind: fundingSources.kind }).from(fundingSources);
  // A source whose provider publishes no figure is not compared; its Funding card says so (readbackFor's reason).
  const sources = all.filter((s) => readbackFor(s.provider, s.kind).figure !== null);
  // Nothing to compare: nothing to tally (the one cheap query above is all a later pass costs).
  if (!sources.length) return 0;
  const { label: day } = lastCompleteDay(at);
  let found = 0;
  let raised = 0;
  for (const s of sources) {
    let ref: FundingRef;
    if (readbackFor(s.provider, s.kind).figure === "quota-moved") {
      const v = await fundingFigureVerdict(db, s.id, at);
      if (!v) continue;
      if (v.verdict === "agree") {
        await recordReadback(db, s.id, day, "agree", `Boss Man booked ${tokensText(v.tokens)} tokens to "${s.name}" on ${day} (UTC), and the account's own quota reading agrees (${v.readings} readings).`, at);
        continue;
      }
      ref = { sourceId: s.id, name: v.name, day: v.day, verdict: v.verdict, tokens: v.tokens, readings: v.readings, level: v.verdict === "booked-flat" ? v.level : null, rose: v.verdict === "reading-moved" ? v.rose : [], provider: s.provider };
      await recordReadback(db, s.id, day, "gap", await FUNDING_RULES["funding-figure-mismatch"].words(db, { id: null, companyId: home, kind: "funding-figure-mismatch", subject: s.id, subjectRef: ref, startedAt: at, dueAt: at }), at);
    } else {
      const r: ReadbackReading = deps.reading ? await deps.reading(s.id, at) : { ok: false, why: "the provider's figure is not read on this server" };
      if (!r.ok) {
        await recordReadback(db, s.id, day, "unread", `Not compared for ${day} (UTC): ${r.why}.`, at);
        continue;
      }
      const booked = await bookedFigures(db, s.id, r.from, r.until);
      const verdict = compareExact({ micros: r.usedMicros, tokens: r.tokens }, booked, r.oneSided);
      const text = exactWords(s.name, s.provider, r, booked, verdict);
      await recordReadback(db, s.id, day, verdict, text, at);
      if (verdict === "agree") continue;
      ref = { sourceId: s.id, name: s.name, day, verdict: "gap", tokens: booked.tokens, readings: 0, level: null, rose: [], provider: s.provider, text };
    }
    found++;
    const rule = FUNDING_RULES["funding-figure-mismatch"];
    const row: ExpectRow = { id: null, companyId: home, kind: "funding-figure-mismatch", subject: s.id, subjectRef: ref, startedAt: at, dueAt: at };
    const key = rule.faultKey(row);
    const wasOpen = await deps.openFault(home, key);
    // Folding into an already-open card creates no new fault, so it never checks or trips the 20-an-hour cap.
    if (!wasOpen && (await deps.capped(home, at))) continue;
    const card = await deps.raise({ companyId: home, kind: "funding-figure-mismatch", key, ticketId: null, evidence: await rule.words(db, row), fixerAgentId: null, blocksOwner: false, clearWhen: rule.clearWhen(row) as ClearWhen });
    if (card && !wasOpen) raised++;
  }
  // Written last: a failure above leaves no row, so the next pass tries again.
  await deps.tally(home, "funding-figure-mismatch", at, { checked: sources.length, found, raised });
  return raised;
}
