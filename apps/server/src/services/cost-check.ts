// Cost sanity check (BOS-1866). When a run ends, its recorded cost is compared with its own tokens at the
// model's list price (packages/shared/src/list-price.ts). A run far outside the band is marked on the run row
// (`runs.costCheck`), the cost panel warns beside figures that include it, and the CEO (not the owner) gets one
// alert per company that closes by itself (DR-016, clearWhen costBackInBand) once the recent checked runs are in band.
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { checkRunCost, COST_SKIP_TEXT, DOLLAR_KINDS, isOllamaPriced, listPriceFor, standardCostMicros } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, costEvents, fundingSources, runs, tickets } from "../db/schema.js";

/** How many of a company's latest checked runs must all be in band for its alert to close. */
export const BACK_IN_BAND_RUNS = 5;

export const costCheckKey = (companyId: string) => `cost-out-of-band:${companyId}`;

/** The one string the cost check stores for "this run's model has no list price", so its cost is not counted (BOS-3208). */
export const NO_LIST_PRICE_CHECK = "skipped:no_list_price";

/** Whether a run's stored check says its model has no price, so its cost is not counted. One rule, used by every reader. */
export const isUnpricedCheck = (check: string | null | undefined): boolean => check === NO_LIST_PRICE_CHECK;

type Handle = Pick<Db, "select" | "update">;

/**
 * Checks one ended run and stores the result on it. Returns the alert to raise after the caller's transaction commits
 * (the ladder uses its own connection), or null when the run is in band or was skipped. Never throws: a failed check
 * leaves the run unchecked rather than stopping the run from ending.
 */
export async function checkEndedRun(tx: Handle, runId: string): Promise<{ companyId: string; question: string } | null> {
  try {
    const [run] = await tx
      .select({ companyId: runs.companyId, model: runs.model, input: runs.inputTokens, output: runs.outputTokens, cacheRead: runs.cachedReadTokens, cacheWrite: runs.cachedWriteTokens, fundingSourceId: runs.fundingSourceId })
      .from(runs)
      .where(eq(runs.id, runId));
    if (!run) return null;
    // The model is priced by its provider: an Ollama Cloud run by ollama.com/pricing (BOS-3377), a Claude run by
    // Anthropic's list price.
    const [src] = run.fundingSourceId ? await tx.select({ provider: fundingSources.provider }).from(fundingSources).where(eq(fundingSources.id, run.fundingSourceId)) : [];
    const [spent] = await tx.select({ micros: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` }).from(costEvents).where(eq(costEvents.runId, runId));
    const result = checkRunCost(run.model, { input: run.input ?? 0, output: run.output ?? 0, cacheRead: run.cacheRead ?? 0, cacheWrite: run.cacheWrite ?? 0 }, Number(spent?.micros ?? 0), src?.provider ?? null);
    await tx.update(runs).set({ costCheck: result.status === "skipped" ? `skipped:${result.reason}` : result.status }).where(eq(runs.id, runId));
    if (result.status !== "out_of_band") return null;
    const usd = (m: number) => `$${(m / 1e6).toFixed(2)}`;
    return {
      companyId: run.companyId,
      question: `A run's recorded cost does not match its tokens at list price: ${usd(result.recordedMicros)} recorded, ${usd(result.expectedLo)} to ${usd(result.expectedHi)} expected (model ${run.model ?? "unknown"}). The cost figures that include it are probably wrong. The cost panel shows a warning beside them. Look at the run's cost events in the runs history, then say what the cost counter did. No action is needed from the owner. This closes by itself once the latest ${BACK_IN_BAND_RUNS} checked runs are in band.`,
    };
  } catch (err) {
    console.warn(`cost check failed for run ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * The amount to add to a run's cost so its total matches list price (BOS-3312), or null when nothing should change.
 *
 * A Claude run's per-turn `run.cost` figures come from the agent tool's own counter, which can price a model at
 * out-of-date rates (an Opus 4.5 run recorded $3.06 at the old $15/$75 instead of the current $5/$25, about $1.00).
 * The counter is cumulative and gives no per-turn tokens, so the turns cannot be repriced individually; instead this
 * returns one final adjustment that brings the run's summed cost to what its tokens should cost at list price
 * (`standardCostMicros`: standard cache rates, so the figure is one number, not a band). It only acts when the recorded
 * figure is out of band and the model has a list price, so a run whose counter is already right is left alone and a
 * model with no price is never guessed. A price range (a bare "opus"/"sonnet" alias) is taken at its top, the current
 * rate of that family: the exact version may not be reported.
 *
 * Nothing recorded is its own case (BOS-3377 review): a tool that doesn't price the model at all (OpenCode on Ollama
 * Cloud) leaves no `run.cost` row, so there is nothing to correct. Only an Ollama Cloud model is filled in from its
 * tokens; a Claude run with no recorded cost keeps none (BOS-3208), so the fill-in never adds spend to a plan it did
 * not report.
 */
export async function reconcileRunCost(tx: Handle, runId: string, provider: string | null = null): Promise<number | null> {
  try {
    const [run] = await tx
      .select({ model: runs.model, input: runs.inputTokens, output: runs.outputTokens, cacheRead: runs.cachedReadTokens, cacheWrite: runs.cachedWriteTokens })
      .from(runs)
      .where(eq(runs.id, runId));
    if (!run) return null;
    const tokens = { input: run.input ?? 0, output: run.output ?? 0, cacheRead: run.cacheRead ?? 0, cacheWrite: run.cacheWrite ?? 0 };
    const target = standardCostMicros(run.model, tokens, provider);
    if (target === null) return null;
    const [spent] = await tx.select({ micros: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` }).from(costEvents).where(eq(costEvents.runId, runId));
    const recorded = Number(spent?.micros ?? 0);
    // Nothing recorded is its own case (BOS-3377 review). Only an Ollama Cloud model is filled in: its tool (OpenCode)
    // records no `run.cost` row, so there is nothing to correct, and Ollama's published table is the first-party price.
    // A Claude run that ends with tokens and no cost row is left alone (BOS-3208: a tokens-only plan run is tokens
    // only), because a figure no counter reported would add spend the plan never showed. Both sides of the token count
    // must be present, so a run OpenCode reported a prompt but no output for is not under-counted.
    if (recorded === 0) {
      if (!isOllamaPriced(provider, run.model)) return null;
      return tokens.input > 0 && tokens.output > 0 && target > 0 ? target : null;
    }
    if (checkRunCost(run.model, tokens, recorded, provider).status !== "out_of_band") return null;
    const delta = target - recorded;
    return delta === 0 ? null : delta;
  } catch (err) {
    console.warn(`cost reconcile failed for run ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** The stuck-work fault key for one funding source and model (BOS-3383): the source's id, so a rename keeps the card. */
export const unpricedModelKey = (fundingSourceId: string, model: string) => `unpriced_model:${fundingSourceId}:${model}`;

export type UnpricedFinding = { companyId: string; fundingSourceId: string; sourceKind: string; model: string; question: string };

/**
 * BOS-3383: whether a just-checked run is one whose model has no list price on a funding source, so its cost is
 * counted as nothing. Call after `checkEndedRun` (it reads the run's stored check). All of these must hold: the cost
 * check marked the run `skipped:no_list_price`; the run has a funding source; it used tokens; no cost was recorded
 * for it (a run whose tool recorded a real cost is counted right, and is not this fault); and the source is measured
 * in dollars. A source tracked by allowance or credits, such as a Synthetic plan (BOS-3424), reads by its own
 * allowance percent, so a $0 there is expected and is not this fault. Never throws; null when it is none of that.
 */
export async function checkUnpricedRun(tx: Handle, runId: string): Promise<UnpricedFinding | null> {
  try {
    const [run] = await tx
      .select({ companyId: runs.companyId, model: runs.model, check: runs.costCheck, tokens: sql<string>`coalesce(${runs.inputTokens}, 0) + coalesce(${runs.outputTokens}, 0) + coalesce(${runs.cachedReadTokens}, 0) + coalesce(${runs.cachedWriteTokens}, 0)`, sourceId: runs.fundingSourceId, sourceName: fundingSources.name, sourceKind: fundingSources.kind, agent: agents.name })
      .from(runs)
      .leftJoin(fundingSources, eq(fundingSources.id, runs.fundingSourceId))
      .leftJoin(agents, eq(agents.id, runs.agentId))
      .where(eq(runs.id, runId));
    if (!run || !isUnpricedCheck(run.check) || !run.model || !run.sourceId || !run.sourceName || !run.sourceKind) return null;
    // A subscription is tracked by its own allowance (weekly credits), never by dollars: a $0 run there is expected (BOS-3424).
    if (!DOLLAR_KINDS.includes(run.sourceKind)) return null;
    if (Number(run.tokens) <= 0) return null;
    const [spent] = await tx.select({ micros: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` }).from(costEvents).where(eq(costEvents.runId, runId));
    if (Number(spent?.micros ?? 0) !== 0) return null;
    return {
      companyId: run.companyId,
      fundingSourceId: run.sourceId,
      sourceKind: run.sourceKind,
      model: run.model,
      question: `Boss Man has no price for the model ${run.model} on the funding source "${run.sourceName}", so its runs are counted as costing nothing: the Funding card, the spend figures and any spending cap for these agents show $0 for them. The first one was ${run.agent ? `a run by ${run.agent}` : "a run"} that used tokens and recorded no cost. Do one of two things: add a price for the model (ask for a ticket that adds it with the page it came from and the date it was read), or show this source by tokens or allowance instead of dollars, such as a subscription. No action is needed from the owner. This closes by itself once Boss Man has a price for the model, or the source changes kind.`,
    };
  } catch (err) {
    console.warn(`unpriced model check failed for run ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** Raises the one CEO fault per funding source and model (raises with the same key fold into the open card; it closes itself, DR-016). */
export async function raiseUnpricedAlert(raise: (input: Record<string, unknown>) => Promise<unknown>, a: UnpricedFinding): Promise<void> {
  try {
    await raise({
      companyId: a.companyId,
      kind: "unpriced_model",
      question: a.question,
      from: "ceo",
      why: "a model with no price makes every run on it look free, which the CEO fixes (adds the price or changes how the source is shown), not the owner",
      dedupeKey: unpricedModelKey(a.fundingSourceId, a.model),
      clearWhen: [{ kind: "unpricedModelGone", fundingSourceId: a.fundingSourceId, model: a.model, sourceKind: a.sourceKind }],
      context: { type: "question" },
    });
  } catch (err) {
    console.warn(`unpriced model alert failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Why the unpriced-model fault can close (BOS-3383), or null while it must stay: a price now exists, the source is
 * gone, the source changed kind, or the source is not measured in dollars (BOS-3424). An allowance-kind source such
 * as a subscription reads by its own allowance percent, so its $0 is expected and the fault is moot even when it was
 * raised while the source still matched the kind stored on the card.
 */
export async function unpricedGoneReason(db: Db, c: { fundingSourceId: string; model: string; sourceKind: string }): Promise<string | null> {
  if (listPriceFor(c.model) !== null) return `Boss Man now has a price for ${c.model}`;
  const [source] = await db.select({ kind: fundingSources.kind, name: fundingSources.name }).from(fundingSources).where(eq(fundingSources.id, c.fundingSourceId));
  if (!source) return "the funding source was removed";
  if (source.kind !== c.sourceKind) return `"${source.name}" is now a ${source.kind.replace(/_/g, " ")} source`;
  if (!DOLLAR_KINDS.includes(source.kind)) return `"${source.name}" is tracked by allowance, not dollars, so its runs are not counted as $0`;
  return null;
}

/** Why the company's alert can close, or null while it must stay: the latest checked runs are all in band, the newest after the card was raised. */
export async function backInBandReason(db: Db, companyId: string, cardCreatedAt: Date): Promise<string | null> {
  const latest = await db
    .select({ endedAt: runs.endedAt, costCheck: runs.costCheck })
    .from(runs)
    .where(and(eq(runs.companyId, companyId), inArray(runs.costCheck, ["ok", "out_of_band"])))
    .orderBy(desc(runs.endedAt))
    .limit(BACK_IN_BAND_RUNS);
  if (latest.length < BACK_IN_BAND_RUNS || latest.some((r) => r.costCheck !== "ok")) return null;
  if (!latest[0]?.endedAt || latest[0].endedAt <= cardCreatedAt) return null;
  return `the latest ${BACK_IN_BAND_RUNS} checked runs have costs in line with their tokens`;
}

export type CostCheckSummary = { outOfBand: number; checked: number; skipped: Array<{ model: string; reason: string; runs: number }> };

/** What the cost panel shows for a set of runs: how many are out of band, and which were skipped and why. */
export async function summarizeCostChecks(db: Db, where: ReturnType<typeof and>): Promise<CostCheckSummary> {
  const rows = await db
    .select({ model: runs.model, check: runs.costCheck, n: sql<number>`count(*)::int` })
    .from(runs)
    .where(and(where, gt(sql`length(coalesce(${runs.costCheck}, ''))`, 0)))
    .groupBy(runs.model, runs.costCheck);
  const out: CostCheckSummary = { outOfBand: 0, checked: 0, skipped: [] };
  for (const r of rows) {
    const n = Number(r.n);
    if (r.check === "out_of_band") out.outOfBand += n;
    if (r.check === "ok" || r.check === "out_of_band") out.checked += n;
    else if (r.check?.startsWith("skipped:")) out.skipped.push({ model: r.model ?? "unknown model", reason: COST_SKIP_TEXT[r.check.slice(8)] ?? r.check.slice(8), runs: n });
  }
  return out;
}

/**
 * How much of a run-derived money total has a price (BOS-3381, class fix item 1). A run on a model Boss Man has no
 * price for is stored at $0 (BOS-3208, rightly), so a plain total over runs counts it as free and reads as complete.
 * Every endpoint that returns such a total returns this beside it, and every money figure is written with it. One
 * function for the fact (the 30 Nov "one function per fact" rule), so a screen can't hold a fourth copy of the rule.
 */
export type PricedCoverage = {
  /** Runs in the window. */
  runs: number;
  /** Runs the cost check could price (`ok` or `out_of_band`): their cost is counted. */
  pricedRuns: number;
  /** Runs whose model has no price (`skipped:no_list_price`): their cost is not counted. */
  unpricedRuns: number;
  /** The distinct models of the unpriced runs, sorted, so the page can name them. */
  unpricedModels: string[];
  /** The unpriced runs' tokens, so a subscription card can still say how much work they were. */
  unpricedTokens: number;
};

/**
 * The coverage of a run-derived money total (BOS-3381): runs, the priced/unpriced split, the unpriced models and their
 * tokens, read from `runs.costCheck` (BOS-1866/3208 write it when a run ends). `where` narrows the window (company,
 * project, agent, period) exactly as the caller's money query does, so the two count the same runs. A run with no check
 * yet (`null`, still running or ended before the check) counts in `runs` but in neither split: it cannot be vouched for
 * as priced or named as unpriced.
 */
export async function pricedCoverage(db: Db, where: ReturnType<typeof and>): Promise<PricedCoverage> {
  const rows = await db
    .select({ model: runs.model, check: runs.costCheck, n: sql<number>`count(*)::int`, tokens: sql<string>`coalesce(sum(coalesce(${runs.inputTokens}, 0) + coalesce(${runs.outputTokens}, 0)), 0)` })
    .from(runs)
    .where(where)
    .groupBy(runs.model, runs.costCheck);
  return coverageFromRows(rows);
}

/**
 * The same coverage from rows already grouped by `(model, costCheck)` with a count and token sum, so a caller that reads
 * many groups in one query (the Agents page, one row per agent and check) can still use the one rule instead of a copy.
 */
export function coverageFromRows(rows: ReadonlyArray<{ model: string | null; check: string | null; n: number | string; tokens: number | string }>): PricedCoverage {
  const out: PricedCoverage = { runs: 0, pricedRuns: 0, unpricedRuns: 0, unpricedModels: [], unpricedTokens: 0 };
  for (const r of rows) {
    const n = Number(r.n);
    out.runs += n;
    if (r.check === "ok" || r.check === "out_of_band") out.pricedRuns += n;
    else if (isUnpricedCheck(r.check)) {
      out.unpricedRuns += n;
      out.unpricedTokens += Number(r.tokens ?? 0);
      const model = r.model ?? "unknown model";
      if (!out.unpricedModels.includes(model)) out.unpricedModels.push(model);
    }
  }
  out.unpricedModels.sort();
  return out;
}

export type CostFlaggedRun = { id: string; agent: string | null; ticket: string | null; model: string | null; recordedMicros: number; endedAt: string | null };

/**
 * The runs the cost check marked out of band (BOS-3208): agent, ticket, model and recorded cost, newest first. The
 * panel's "37 flagged runs" could not be read before, so nobody could say what they had in common; this makes the list
 * the owner or CEO can see, on the same project's tasks the panel counts.
 */
export async function listFlaggedRuns(db: Db, where: ReturnType<typeof and>, limit = 200): Promise<CostFlaggedRun[]> {
  const rows = await db
    .select({ id: runs.id, agent: agents.name, number: tickets.number, prefix: companies.ticketPrefix, model: runs.model, endedAt: runs.endedAt, recorded: sql<string>`(select coalesce(sum(${costEvents.costMicros}), 0) from ${costEvents} where ${costEvents.runId} = ${runs.id})` })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(tickets, eq(tickets.id, runs.ticketId))
    .leftJoin(companies, eq(companies.id, runs.companyId))
    .where(and(where, eq(runs.costCheck, "out_of_band")))
    .orderBy(desc(runs.endedAt))
    .limit(limit);
  return rows.map((r) => ({
    id: r.id,
    agent: r.agent,
    ticket: r.number == null ? null : `${r.prefix || "T"}-${r.number}`,
    model: r.model,
    recordedMicros: Number(r.recorded),
    endedAt: r.endedAt ? r.endedAt.toISOString() : null,
  }));
}

/** Raises the one CEO alert for a company (raises with the same key fold into the open card; it closes itself, DR-016). */
export async function raiseCostAlert(raise: (input: Record<string, unknown>) => Promise<unknown>, a: { companyId: string; question: string }): Promise<void> {
  try {
    await raise({
      companyId: a.companyId,
      kind: "cost_out_of_band",
      question: a.question,
      from: "ceo",
      why: "a cost figure that disagrees with the run's tokens is the CEO's to chase, not the owner's",
      dedupeKey: costCheckKey(a.companyId),
      clearWhen: [{ kind: "costBackInBand", companyId: a.companyId }],
      context: { type: "question" },
    });
  } catch (err) {
    console.warn(`cost alert failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
