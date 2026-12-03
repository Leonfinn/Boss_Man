// Monthly spend reconciliation (BOS-3207). The per-run cost check (BOS-1866, cost-check.ts) only judges a run when it
// ends, so it never looked at old rows; that is how November's plan use stayed about 3 times too high, and the 37 runs
// it flagged went unanswered. This compares each month's and each agent's totals instead: the cost Boss Man recorded
// against the same runs' tokens at list price (packages/shared/src/list-price.ts). Outside RECONCILE_BAND it flags the
// month and agent, the spend page says so beside its plan-use figure, and the CEO gets one card per company and month
// naming the agent with the biggest gap and the CEO as its owner (cost-check.ts, BOS-1866 sets that rule). The card
// closes by itself once the month is back in band or the month is over (a month later).
import { and, eq, gte, isNull, lt, max, sql } from "drizzle-orm";
import { expectedCostMicros, isInfiniteModel, listPriceFor, RECONCILE_BAND, type RunTokens } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, costEvents, fundingSources, runs, settings } from "../db/schema.js";
import { isUnpricedCheck, pricedCoverage } from "./cost-check.js";

/**
 * Below these the figures are not compared: a few cents of rounding or short-run overhead is not a wrong figure.
 * (Recorded over token-priced outside RECONCILE_BAND, 0.4 to 1.5, is flagged; BOS-3207.)
 */
export const RECONCILE_MIN_MICROS = 50_000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const usd = (micros: number) => `$${(micros / 1e6).toFixed(2)}`;
const monthLabel = (month: string) => `${MONTHS[Number(month.slice(5, 7)) - 1]} ${month.slice(0, 4)}`;

export type ReconcileAgent = {
  agentId: string | null;
  agent: string;
  recordedMicros: number;
  pricedMicros: number;
  /** Recorded over token-priced, or null when the tokens price at nothing. */
  ratio: number | null;
  /** True when a run in the group has no list price known, so the priced figure leaves it out. */
  unpriced: boolean;
  flagged: boolean;
};

export type ReconcileMonth = {
  /** UTC calendar month, YYYY-MM. */
  month: string;
  recordedMicros: number;
  pricedMicros: number;
  ratio: number | null;
  unpriced: boolean;
  flagged: boolean;
  /** Cost rows with no run to price against tokens (run deleted); left out of the figures, so they can't look like an excess. */
  notTiedToRunMicros: number;
  agents: ReconcileAgent[];
};

/** The spend page's figures beside its plan use (BOS-3207): plan (subscription) cost recorded against the same runs' tokens at list price. */
export type PeriodReconcile = {
  recordedMicros: number;
  pricedMicros: number;
  ratio: number | null;
  /** Cost rows with no run to price against tokens (run deleted); left out of the figures, so they can't look like an excess. */
  notTiedToRunMicros: number;
  agents: ReconcileAgent[];
};

export const reconcileKey = (companyId: string, month: string) => `spend-reconcile:${companyId}:${month}`;
/** The day a company's alerts for a month were raised, so a restart does not raise them again (one `settings` row per company). */
export const reconcileMarkKey = (companyId: string) => `spend_reconcile_raised:${companyId}`;

const ratioOf = (recorded: number, priced: number) => (priced > 0 ? recorded / priced : null);
const outOfBand = (recorded: number, priced: number) => {
  if (Math.max(recorded, priced) < RECONCILE_MIN_MICROS) return false;
  const r = ratioOf(recorded, priced);
  return r === null ? recorded > 0 : r < RECONCILE_BAND.lo || r > RECONCILE_BAND.hi;
};

/** A run's tokens at list price, the low and high figures, or null when its model has no list price or it has no tokens. */
function pricedRun(model: string | null, t: RunTokens): { lo: number; hi: number } | null {
  if (isInfiniteModel(model)) return null; // a locally run model costs nothing on a bill
  if (!listPriceFor(model)) return null;
  return expectedCostMicros(model, t);
}

type Group = { agentId: string | null; agent: string; recorded: number; lo: number; hi: number; unpriced: boolean; notTiedToRun: number };

/** One group's figures: the low-high midpoint of the price band, the ratio, and whether it is flagged. */
function finishAgent(g: Group): ReconcileAgent {
  const pricedMicros = g.lo === g.hi ? g.lo : Math.round((g.lo + g.hi) / 2);
  return {
    agentId: g.agentId,
    agent: g.agent,
    recordedMicros: g.recorded,
    pricedMicros,
    ratio: ratioOf(g.recorded, pricedMicros),
    unpriced: g.unpriced,
    flagged: !g.unpriced && outOfBand(g.recorded, pricedMicros),
  };
}

/**
 * Every UTC calendar month since `since` with what was recorded against what the same runs' tokens price at listing.
 * A run with no list price is counted in `recorded` and named as unpriced, never priced, so a missing price can't
 * look like an excess. Months are summed from the runs' own tokens, not from each cost row, so a cost written twice
 * on one run is visible as an excess (the shape BOS-3205 could not test).
 */
export async function reconcileMonths(db: Db, companyId: string, opts: { since: Date; until?: Date }): Promise<ReconcileMonth[]> {
  const until = opts.until ?? new Date();
  // not state: a local built per call and thrown away; nothing is kept between runs.
  const byMonth = new Map<string, Map<string, Group>>();
  const monthOf = (d: Date) => d.toISOString().slice(0, 7);
  const group = (month: string, run: { agentId: string | null; agent: string | null }) => {
    let m = byMonth.get(month);
    if (!m) {
      m = new Map();
      byMonth.set(month, m);
    }
    const k = run.agentId ?? "";
    let g = m.get(k);
    if (!g) {
      g = { agentId: run.agentId, agent: run.agent ?? "No agent", recorded: 0, lo: 0, hi: 0, unpriced: false, notTiedToRun: 0 };
      m.set(k, g);
    }
    return g;
  };

  // Cost rows: the recorded figure, per run.
  const costs = await db
    .select({ runId: costEvents.runId, agentId: costEvents.agentId, agent: agents.name, at: costEvents.occurredAt, recorded: sql<string>`sum(${costEvents.costMicros})` })
    .from(costEvents)
    .leftJoin(agents, eq(agents.id, costEvents.agentId))
    .where(and(eq(costEvents.companyId, companyId), gte(costEvents.occurredAt, opts.since), lt(costEvents.occurredAt, until)))
    .groupBy(costEvents.runId, costEvents.agentId, agents.name, costEvents.occurredAt);
  // not state: a local tally built per call and thrown away.
  const recordedByRun = new Map<string, number>();
  for (const c of costs) {
    const month = monthOf(new Date(c.at));
    // A cost row with no run (the run was deleted) has no tokens to price against, so it is held apart: counting it as
    // recorded would inflate the ratio and fire a card for something that is not a counter fault (BOS-3207 round 3).
    if (c.runId) {
      group(month, c).recorded += Number(c.recorded ?? 0);
      recordedByRun.set(c.runId, (recordedByRun.get(c.runId) ?? 0) + Number(c.recorded ?? 0));
    } else {
      group(month, c).notTiedToRun += Number(c.recorded ?? 0);
    }
  }

  // The same runs' tokens at list price, grouped by the month the run started.
  const priced = await db
    .select({
      id: runs.id,
      agentId: runs.agentId,
      agent: agents.name,
      model: runs.model,
      check: runs.costCheck,
      startedAt: runs.startedAt,
      input: runs.inputTokens,
      output: runs.outputTokens,
      cacheRead: runs.cachedReadTokens,
      cacheWrite: runs.cachedWriteTokens,
    })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(and(eq(runs.companyId, companyId), gte(runs.startedAt, opts.since), lt(runs.startedAt, until)));
  for (const r of priced) {
    const month = monthOf(new Date(r.startedAt));
    const g = group(month, r);
    const p = pricedRun(r.model, { input: r.input ?? 0, output: r.output ?? 0, cacheRead: r.cacheRead ?? 0, cacheWrite: r.cacheWrite ?? 0 });
    if (p) {
      g.lo += p.lo;
      g.hi += p.hi;
    } else if (recordedByRun.has(r.id) && isUnpricedCheck(r.check)) g.unpriced = true; // only a run marked unpriced that cost something can look unpriced on a bill
  }

  const out: ReconcileMonth[] = [];
  for (const [month, groups] of byMonth) {
    const list = [...groups.values()].map(finishAgent).sort((a, b) => b.recordedMicros - a.recordedMicros || a.agent.localeCompare(b.agent));
    const recordedMicros = list.reduce((n, a) => n + a.recordedMicros, 0);
    const pricedMicros = list.reduce((n, a) => n + a.pricedMicros, 0);
    // The month's unpriced runs read from the one `pricedCoverage` rule (BOS-3381): a run whose own end check says its
    // model has no price. One month's window, the same the figures above sum.
    const [y, m] = month.split("-").map(Number) as [number, number];
    const coverage = await pricedCoverage(db, and(eq(runs.companyId, companyId), gte(runs.startedAt, new Date(Date.UTC(y, m - 1, 1))), lt(runs.startedAt, new Date(Date.UTC(y, m, 1)))));
    const unpriced = coverage.unpricedRuns > 0;
    const notTiedToRunMicros = [...groups.values()].reduce((n, g) => n + g.notTiedToRun, 0);
    out.push({ month, recordedMicros, pricedMicros, ratio: ratioOf(recordedMicros, pricedMicros), unpriced, flagged: !unpriced && outOfBand(recordedMicros, pricedMicros), notTiedToRunMicros, agents: list });
  }
  return out.sort((a, b) => b.month.localeCompare(a.month));
}

/** How far back the check looks: the current month and the two before it, enough to catch last month's figure. */
export const RECONCILE_MONTHS = 3;
/** A month's card closes a month after it ends; see reconcileClosedReason. */
export const RECONCILE_CLOSE_AFTER_MS = 30 * 86_400_000;

/**
 * The spend page's figures beside its plan use (BOS-3207): the plan (subscription) cost the period records against the
 * same runs' tokens at list price. `pricedMicros` is the low-high midpoint; `ratio` is recorded over priced. Both figures
 * come from the caller's period, so they read the same rows; a run that lands between the page's query and this one can
 * nudge the ratio at the edge by a run's worth, not a month's.
 */
export async function reconcilePeriod(db: Db, companyId: string, opts: { since: Date; until: Date }): Promise<PeriodReconcile> {
  // not state: a local built per call and thrown away; nothing is kept between runs.
  const groups = new Map<string, Group>();
  const group = (run: { agentId: string | null; agent: string | null }) => {
    const k = run.agentId ?? "";
    let g = groups.get(k);
    if (!g) {
      g = { agentId: run.agentId, agent: run.agent ?? "No agent", recorded: 0, lo: 0, hi: 0, unpriced: false, notTiedToRun: 0 };
      groups.set(k, g);
    }
    return g;
  };
  // Plan use: cost events on subscription sources only, which is the figure the page shows beside this.
  const costs = await db
    .select({ runId: costEvents.runId, agentId: costEvents.agentId, agent: agents.name, recorded: sql<string>`sum(${costEvents.costMicros})` })
    .from(costEvents)
    .innerJoin(fundingSources, eq(fundingSources.id, costEvents.fundingSourceId))
    .leftJoin(agents, eq(agents.id, costEvents.agentId))
    .where(and(eq(costEvents.companyId, companyId), eq(fundingSources.kind, "subscription"), gte(costEvents.occurredAt, opts.since), lt(costEvents.occurredAt, opts.until)))
    .groupBy(costEvents.runId, costEvents.agentId, agents.name, costEvents.occurredAt);
  // not state: a local tally built per call and thrown away.
  const recordedByRun = new Map<string, number>();
  for (const c of costs) {
    // Held apart like reconcileMonths: a run-less row has no tokens to price, so it is not part of the ratio (BOS-3207).
    if (c.runId) {
      group(c).recorded += Number(c.recorded ?? 0);
      recordedByRun.set(c.runId, (recordedByRun.get(c.runId) ?? 0) + Number(c.recorded ?? 0));
    } else {
      group(c).notTiedToRun += Number(c.recorded ?? 0);
    }
  }
  const priced = await db
    .select({ id: runs.id, agentId: runs.agentId, agent: agents.name, model: runs.model, check: runs.costCheck, input: runs.inputTokens, output: runs.outputTokens, cacheRead: runs.cachedReadTokens, cacheWrite: runs.cachedWriteTokens })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(and(eq(runs.companyId, companyId), gte(runs.startedAt, opts.since), lt(runs.startedAt, opts.until)));
  for (const r of priced) {
    // Only runs that recorded plan (subscription) use are priced here: an API run is not part of plan use.
    if (!recordedByRun.has(r.id)) continue;
    const g = group(r);
    const p = pricedRun(r.model, { input: r.input ?? 0, output: r.output ?? 0, cacheRead: r.cacheRead ?? 0, cacheWrite: r.cacheWrite ?? 0 });
    if (p) {
      g.lo += p.lo;
      g.hi += p.hi;
    } else if (isUnpricedCheck(r.check)) g.unpriced = true;
  }
  const list = [...groups.values()].map(finishAgent).filter((a) => a.recordedMicros > 0 || a.pricedMicros > 0).sort((a, b) => b.recordedMicros - a.recordedMicros || a.agent.localeCompare(b.agent));
  const recordedMicros = list.reduce((n, a) => n + a.recordedMicros, 0);
  const pricedMicros = list.reduce((n, a) => n + a.pricedMicros, 0);
  const notTiedToRunMicros = [...groups.values()].reduce((n, g) => n + g.notTiedToRun, 0);
  return { recordedMicros, pricedMicros, ratio: ratioOf(recordedMicros, pricedMicros), notTiedToRunMicros, agents: list };
}

/** The first day of the month `back` months before `now`, in UTC. */
export function monthStart(now: Date, back: number): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
}

/**
 * The company's months to check now: the last RECONCILE_MONTHS, including this one so far, but never a month whose card
 * would already have closed by the time it ended (a month after it ends, reconcileClosedReason). Scanning a month past
 * its close day would re-raise a card the close rule keeps shutting, once a day until it leaves the window.
 */
export function monthsToCheck(now: Date): Array<{ month: string; since: Date; until: Date }> {
  return Array.from({ length: RECONCILE_MONTHS }, (_, i) => {
    const back = RECONCILE_MONTHS - 1 - i;
    return { month: monthStart(now, back).toISOString().slice(0, 7), since: monthStart(now, back), until: monthStart(now, back - 1) };
  }).filter((m) => now.getTime() < m.until.getTime() + RECONCILE_CLOSE_AFTER_MS);
}

/** The month as one line for the card: "Nov 2026: $54,843 recorded, $17,500 at list prices (3.1x)". */
export function reconcileLine(m: ReconcileMonth): string {
  const ratio = m.ratio === null ? "no tokens priced" : `${m.ratio.toFixed(1)}x`;
  return `${monthLabel(m.month)}: ${usd(m.recordedMicros)} recorded, ${usd(m.pricedMicros)} at list prices (${ratio})`;
}

/** The flagged month's card: the agent with the biggest recorded figure rides with it, and it names who owns the check. */
export function reconcileQuestion(m: ReconcileMonth, owner = "the CEO"): string {
  const worst = m.agents.filter((a) => a.flagged).sort((a, b) => b.recordedMicros - a.recordedMicros)[0];
  const agentLine = worst ? `Most of it is ${worst.agent}: ${usd(worst.recordedMicros)} recorded against ${usd(worst.pricedMicros)} at list prices.` : "";
  return [
    `${monthLabel(m.month)}'s recorded cost does not match its runs' tokens at list price: ${reconcileLine(m)}. The spend page says so beside its plan-use figure.`,
    agentLine,
    `${owner} owns this check: look at that month's cost rows, say what the cost counter did, and open a ticket for a fix if it is still live. It closes by itself once the month is back in band, or if it is still flagged a month later.`,
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Raises the one CEO card per flagged month (raises with the same key fold into the open card), and returns how many
 * were raised. The day a company's cards were raised lives in one `settings` row, so a restart does not repeat them
 * for the same months; a month that becomes flagged later that day is still raised.
 */
export function reconcileSweep(db: Db, opts: { alert: (input: Record<string, unknown>) => Promise<unknown>; now: () => Date }) {
  const runKey = "spend_reconcile_sweep_at";
  return {
    run: async (): Promise<{ raised: number }> => {
      const now = opts.now();
      const months = monthsToCheck(now);
      const today = now.toISOString().slice(0, 10);
      // A month is judged monthly: once an hour is plenty, and it keeps a three-month scan off every minute's pass.
      const [last] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, runKey));
      const lastAt = (last?.value as { at?: string } | undefined)?.at;
      if (lastAt && now.getTime() - new Date(lastAt).getTime() < 60 * 60_000) return { raised: 0 };
      const cos = await db.select({ id: companies.id }).from(companies).where(eq(companies.paused, false));
      let raised = 0;
      for (const c of cos) {
        const found = (await reconcileMonths(db, c.id, { since: months[0]!.since, until: now })).filter((m) => months.some((x) => x.month === m.month));
        const flagged = found.filter((m) => m.flagged);
        if (flagged.length === 0) continue;
        // Named on the card so it says who answers it: `from: "ceo"` routes it to the CEO, and this is that person's name.
        const [ceo] = await db.select({ name: agents.name }).from(agents).where(and(eq(agents.companyId, c.id), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
        const owner = ceo?.name ?? "the CEO";
        const [mark] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, reconcileMarkKey(c.id)));
        const seen = new Set<string>((mark?.value as { months?: string[] } | undefined)?.months ?? []);
        const fresh = flagged.filter((m) => mark && (mark.value as { day?: string }).day === today ? !seen.has(m.month) : true);
        if (fresh.length === 0) continue;
        for (const m of fresh) {
          try {
            await opts.alert({
              companyId: c.id,
              kind: "spend_reconcile",
              question: reconcileQuestion(m, owner),
              from: "ceo",
              why: "a month's cost figure that disagrees with its tokens at list price is the CEO's to chase, not the owner's",
              dedupeKey: reconcileKey(c.id, m.month),
              clearWhen: [{ kind: "spendReconcileClosed", companyId: c.id, month: m.month }],
              context: { type: "question" },
            });
            raised++;
          } catch (err) {
            console.warn(`spend reconcile alert failed for ${c.id} ${m.month}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        // Marked after the raises: a failed raise is tried again next pass, a raised one never twice in a day.
        const monthsToday = [...(mark && (mark.value as { day?: string }).day === today ? seen : new Set<string>()), ...flagged.map((m) => m.month)];
        await db.insert(settings).values({ key: reconcileMarkKey(c.id), value: { day: today, months: [...new Set(monthsToday)] } }).onConflictDoUpdate({ target: settings.key, set: { value: { day: today, months: [...new Set(monthsToday)] } } });
      }
      // Marked after the scan: a pass that threw is tried again next time, not held off an hour.
      await db.insert(settings).values({ key: runKey, value: { at: now.toISOString() } }).onConflictDoUpdate({ target: settings.key, set: { value: { at: now.toISOString() } } });
      return { raised };
    },
  };
}

/**
 * Why the month's card can close, or null while it must stay: the month is back in band, or it is over (a month
 * after it ended, so the next month's card has its turn). A failed read says nothing, so the card stays.
 */
export async function reconcileClosedReason(db: Db, companyId: string, month: string, now: Date): Promise<string | null> {
  const [y, m] = month.split("-").map(Number);
  if (!y || !m) return null;
  const since = new Date(Date.UTC(y, m - 1, 1));
  const until = new Date(Date.UTC(y, m, 1));
  const [row] = await db
    .select({ latest: max(costEvents.occurredAt) })
    .from(costEvents)
    .where(and(eq(costEvents.companyId, companyId), gte(costEvents.occurredAt, since), lt(costEvents.occurredAt, until)));
  const latest = row?.latest ? new Date(row.latest) : null;
  // Over a month after the month ended: the card has had its time, and the next month's card carries the check on.
  if (now.getTime() >= until.getTime() + RECONCILE_CLOSE_AFTER_MS) return "the month is over";
  if (!latest) return null;
  const found = await reconcileMonths(db, companyId, { since, until });
  const m0 = found.find((x) => x.month === month);
  return m0 && !m0.flagged ? `the month is back in band (${reconcileLine(m0)})` : null;
}
