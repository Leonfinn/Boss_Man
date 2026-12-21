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
 */
import { and, eq, gte, lt, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { companies, detectorTallies, fundingSources, quotaSamples, runs } from "../db/schema.js";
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
 */
export function readingMoves(samples: readonly FigureSample[], start: Date, end: Date): { readings: number; moved: boolean; rose: WindowMove[]; level: number | null } {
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
          const same = sameWindow(prev.resetsAt, s.resetsAt);
          if (same ? Math.abs(s.utilization - prev.utilization) > EPSILON : s.utilization > EPSILON) moved = true;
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
export function compareFigures(tokens: number, samples: readonly FigureSample[], start: Date, end: Date): FigureVerdict {
  const m = readingMoves(samples, start, end);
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
export async function fundingFigureVerdict(db: Db, sourceId: string, at: Date): Promise<(FigureVerdict & { name: string; day: string }) | null> {
  const [src] = await db.select({ name: fundingSources.name }).from(fundingSources).where(eq(fundingSources.id, sourceId));
  if (!src) return null;
  const { start, end, label } = lastCompleteDay(at);
  const samples = await db
    .select({ window: quotaSamples.window, utilization: quotaSamples.utilization, resetsAt: quotaSamples.resetsAt, observedAt: quotaSamples.observedAt, status: quotaSamples.status })
    .from(quotaSamples)
    // From a day before, so the day's first sample has something to be compared with.
    .where(and(eq(quotaSamples.fundingSourceId, sourceId), gte(quotaSamples.observedAt, new Date(start.getTime() - 86_400_000)), lt(quotaSamples.observedAt, end)));
  return { ...compareFigures(await bookedTokens(db, sourceId, start, end), samples, start, end), name: src.name, day: label };
}

type FundingRef = { sourceId: string; name: string; day: string; verdict: Exclude<FigureVerdict["verdict"], "agree">; tokens: number; readings: number; level: number | null; rose: WindowMove[] };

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
      if (r.verdict === "booked-flat") {
        const reading = r.readings === 0 ? "no quota reading was stored for it at all" : `its own quota reading did not move all day (${r.readings} readings, highest ${r.level === null ? "unknown" : pct(r.level)})`;
        return `The Funding page shows the Claude account "${r.name}" used ${tokensText(r.tokens)} tokens on ${r.day} (UTC), but ${reading}. Either those runs are booked to the wrong account or the account's readings stopped arriving. Compare with the account's own usage in the Claude app, then say what you found.`;
      }
      const rose = r.rose.map((w) => `${w.window.replace(/_/g, " ")} ${pct(w.from)} to ${pct(w.to)}`).join(", ");
      return `The Claude account "${r.name}" own quota reading rose on ${r.day} (UTC): ${rose}. Boss Man booked ${r.tokens === 0 ? "no use" : `only ${tokensText(r.tokens)} tokens`} to it that day. The owner's own use of the account in the Claude app moves the same reading, so check that first; if it was not that, runs are booked to another account.`;
    },
    clearWhen: (row): ClearWhen => ({ kind: "fundingFiguresAgree", sourceId: (row.subjectRef as FundingRef).sourceId }),
  },
};

/** A fault to raise for a mismatch: the ledger's raiseFault does the card (passed in to avoid a runtime cycle). */
export type FundingFault = { companyId: string; kind: "funding-figure-mismatch"; key: string; ticketId: null; evidence: string; fixerAgentId: null; blocksOwner: false; clearWhen: ClearWhen };

/**
 * The daily check. From 01:00 UTC, once a day (the day's tally row says it ran), for each Claude subscription account:
 * compare the last complete day's booked tokens with its readings and raise one CEO fault, keyed per account, on a
 * mismatch. The faults go to the company that runs Boss Man (`home`): the accounts belong to the owner, not a company.
 * A second day still wrong folds into the open card; a day that agrees lets the closer withdraw it.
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
  const sources = await db.select({ id: fundingSources.id }).from(fundingSources).where(and(eq(fundingSources.provider, "anthropic"), eq(fundingSources.kind, "subscription")));
  // No Claude account: nothing to check and nothing to tally (the one cheap query above is all a later pass costs).
  if (!sources.length) return 0;
  let found = 0;
  let raised = 0;
  for (const s of sources) {
    const v = await fundingFigureVerdict(db, s.id, at);
    if (!v || v.verdict === "agree") continue;
    found++;
    const rule = FUNDING_RULES["funding-figure-mismatch"];
    const ref: FundingRef = { sourceId: s.id, name: v.name, day: v.day, verdict: v.verdict, tokens: v.tokens, readings: v.readings, level: v.verdict === "booked-flat" ? v.level : null, rose: v.verdict === "reading-moved" ? v.rose : [] };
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
