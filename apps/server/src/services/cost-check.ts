// Cost sanity check (BOS-1866). When a run ends, its recorded cost is compared with its own tokens at the
// model's list price (packages/shared/src/list-price.ts). A run far outside the band is marked on the run row
// (`runs.costCheck`), the cost panel warns beside figures that include it, and the CEO (not the owner) gets one
// alert per company that closes by itself (DR-016, clearWhen costBackInBand) once the recent checked runs are in band.
import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, notExists, or, sql, type SQL } from "drizzle-orm";
import { checkRunCost, COST_SKIP_TEXT, DOLLAR_KINDS, hasListPrice, isOllamaPriced, priceKey, priceProviderOf, standardCostMicros } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, costEvents, engagements, fundingSources, modelPrices, runs, settings, tickets } from "../db/schema.js";
import { fetchedPriceFor, modelPriceRow } from "./model-price-read.js";
import { sourcesFor } from "./price-sources.js";
import { bookedAccounts, servedAccount, servedAccountId } from "./served-account.js";

/** How many of a company's latest checked runs must all be in band for its alert to close. */
export const BACK_IN_BAND_RUNS = 5;

export const costCheckKey = (companyId: string) => `cost-out-of-band:${companyId}`;

/** The one string the cost check stores for "this run's model has no list price", so its cost is not counted (BOS-3208). */
export const NO_LIST_PRICE_CHECK = "skipped:no_list_price";

/** Whether a run's stored check says its model has no price, so its cost is not counted. One rule, used by every reader. */
export const isUnpricedCheck = (check: string | null | undefined): boolean => check === NO_LIST_PRICE_CHECK;

type Handle = Pick<Db, "select" | "update">;

export async function bookListEstimate(
  tx: Pick<Db, "select" | "insert">,
  base: Omit<typeof costEvents.$inferInsert, "costMicros">,
  delta: number,
  ticketId: string | null,
): Promise<void> {
  const [ticket] = ticketId ? await tx.select({ projectId: tickets.projectId }).from(tickets).where(eq(tickets.id, ticketId)) : [];
  const row = { ...base, projectId: ticket?.projectId ?? null };
  const [engagement] = base.engagementId
    ? await tx.select().from(engagements).where(eq(engagements.id, base.engagementId)).for("update")
    : [];
  if (!engagement) {
    await tx.insert(costEvents).values({ ...row, costMicros: delta });
    return;
  }
  if (engagement.budgetCapMicros == null) {
    await tx.insert(costEvents).values({ ...row, costMicros: delta, chargedCompanyId: engagement.requesterCompanyId, chargedProjectId: engagement.requesterProjectId });
    return;
  }
  const [sum] = await tx.select({ total: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` })
    .from(costEvents).where(and(eq(costEvents.engagementId, engagement.id), isNotNull(costEvents.chargedCompanyId)));
  const charged = Number(sum?.total ?? 0);
  const remaining = Math.max(0, engagement.budgetCapMicros - charged);
  const requester = delta > 0 ? Math.min(delta, remaining) : Math.max(delta, -charged);
  if (requester !== 0) await tx.insert(costEvents).values({ ...row, costMicros: requester, chargedCompanyId: engagement.requesterCompanyId, chargedProjectId: engagement.requesterProjectId });
  if (delta !== requester) await tx.insert(costEvents).values({ ...row, costMicros: delta - requester });
}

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
    const [src] = run.fundingSourceId ? await tx.select({ provider: fundingSources.provider, kind: fundingSources.kind }).from(fundingSources).where(eq(fundingSources.id, run.fundingSourceId)) : [];
    const [spent] = await tx.select({ micros: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` }).from(costEvents).where(eq(costEvents.runId, runId));
    // BOS-3485: the price fetched from the provider (a dollar-measured source only) is the one the run is judged against.
    const fetched = src && DOLLAR_KINDS.includes(src.kind) ? await fetchedPriceFor(tx, src.provider, run.model) : null;
    const result = checkRunCost(run.model, { input: run.input ?? 0, output: run.output ?? 0, cacheRead: run.cacheRead ?? 0, cacheWrite: run.cacheWrite ?? 0 }, Number(spent?.micros ?? 0), src?.provider ?? null, fetched);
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
export async function reconcileRunCost(tx: Handle, runId: string, provider: string | null = null, sourceKind: string | null = null): Promise<number | null> {
  try {
    const [run] = await tx
      .select({ model: runs.model, input: runs.inputTokens, output: runs.outputTokens, cacheRead: runs.cachedReadTokens, cacheWrite: runs.cachedWriteTokens })
      .from(runs)
      .where(eq(runs.id, runId));
    if (!run) return null;
    const tokens = { input: run.input ?? 0, output: run.output ?? 0, cacheRead: run.cacheRead ?? 0, cacheWrite: run.cacheWrite ?? 0 };
    // BOS-3485: a price fetched from the provider, on a dollar-measured source only (an allowance source is not costed in dollars).
    const fetched = sourceKind && DOLLAR_KINDS.includes(sourceKind) ? await fetchedPriceFor(tx, provider, run.model) : null;
    const target = standardCostMicros(run.model, tokens, provider, fetched);
    if (target === null) return null;
    const [spent] = await tx.select({ micros: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` }).from(costEvents).where(eq(costEvents.runId, runId));
    const recorded = Number(spent?.micros ?? 0);
    // Nothing recorded is its own case (BOS-3377 review). Only an Ollama Cloud model is filled in: its tool (OpenCode)
    // records no `run.cost` row, so there is nothing to correct, and Ollama's published table is the first-party price.
    // A Claude run that ends with tokens and no cost row is left alone (BOS-3208: a tokens-only plan run is tokens
    // only), because a figure no counter reported would add spend the plan never showed. Both sides of the token count
    // must be present, so a run OpenCode reported a prompt but no output for is not under-counted.
    if (recorded === 0) {
      if (!isOllamaPriced(provider, run.model, fetched)) return null;
      // Any tokens at all, not both sides (BOS-3377): an OpenCode run on Ollama Cloud records a prompt but sometimes no
      // output for a model it doesn't price, and a cached-read-only turn has no fresh input; either still costs money.
      const used = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
      return used > 0 && target > 0 ? target : null;
    }
    if (checkRunCost(run.model, tokens, recorded, provider, fetched).status !== "out_of_band") return null;
    const delta = target - recorded;
    return delta === 0 ? null : delta;
  } catch (err) {
    console.warn(`cost reconcile failed for run ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

export type RepricedRun = { runId: string; model: string; fundingSourceId: string; costMicros: number };

/** Locks an unpriced run until the transaction ends; false when another pass has settled it meanwhile, so it gets no second cost row. */
const lockUnpriced = async (tx: Pick<Db, "select">, runId: string): Promise<boolean> =>
  (await tx.select({ check: runs.costCheck }).from(runs).where(eq(runs.id, runId)).for("update"))[0]?.check === NO_LIST_PRICE_CHECK;

/**
 * BOS-3377: cost the runs that were marked `skipped:no_list_price` but whose model now has a price, so an unpriced
 * provider's past runs stop reading as free once the price table gains their model. A model gets a price after the
 * fact when a first-party table is added (Ollama Cloud, added after its runs began), and without this those rows keep
 * a $0 cost for good: the card counts them but shows no money, and a day's worth of pre-price runs can dwarf the
 * post-price ones. Generic for every provider: a Claude model that gained a list price is costed the same way.
 *
 * Only a run that has a funding source, used tokens and recorded no cost row is touched, and only when its tokens have
 * a price (`standardCostMicros`); a model still without one is left as the card already shows it ("no price known").
 * The new row is a `list_estimate`, exactly what the end-of-run fill-in writes, and the run's check becomes `ok`. The
 * run keeps its recorded tokens, so re-reading the card costs nothing and the reprice never doubles up: a run with a
 * cost row is skipped. `dryRun` counts what it would do without writing. Never throws; a failure just leaves the rows
 * for the next pass (it is cheap and idempotent).
 */
export async function repriceUnpricedRuns(
  db: Db,
  opts: { dryRun?: boolean; since?: Date; /** BOS-3485: only the runs of this price key (after its price was fetched), with no 90-day limit. */ only?: { provider: string; key: string }; limit?: number } = {},
): Promise<{ runs: RepricedRun[]; skipped: number }> {
  const out: RepricedRun[] = [];
  let skipped = 0;
  // BOS-3485: the fetched price per (provider, model), read once per pass.
  // not state: a local of this one call
  const fetchedCache = new Map<string, Awaited<ReturnType<typeof fetchedPriceFor>>>();
  try {
    const since = opts.since ?? (opts.only ? new Date(0) : new Date(Date.now() - 30 * 86_400_000));
    // Everything that rules a run out is in the query, so a limit is spent only on runs this pass can settle.
    const candidates = and(
      eq(runs.costCheck, NO_LIST_PRICE_CHECK),
      isNotNull(runs.fundingSourceId),
      gte(runs.startedAt, since),
      sql`coalesce(${runs.inputTokens}, 0) + coalesce(${runs.outputTokens}, 0) + coalesce(${runs.cachedReadTokens}, 0) + coalesce(${runs.cachedWriteTokens}, 0) > 0`,
      notExists(db.select({ one: sql`1` }).from(costEvents).where(eq(costEvents.runId, runs.id))),
    );
    let wanted: SQL | undefined;
    if (opts.only) {
      // Which recorded names share the price key is decided in code (priceKey), then asked for by name.
      const pairs = await db.selectDistinct({ model: runs.model, provider: fundingSources.provider }).from(runs).leftJoin(fundingSources, eq(fundingSources.id, runs.fundingSourceId)).where(candidates);
      const mine = pairs.flatMap((p) => {
        const provider = priceProviderOf(p.provider, p.model);
        if (!p.model || provider !== opts.only!.provider || priceKey(provider, p.model) !== opts.only!.key) return [];
        return [and(eq(runs.model, p.model), p.provider === null ? isNull(fundingSources.provider) : eq(fundingSources.provider, p.provider))];
      });
      if (mine.length === 0) return { runs: out, skipped };
      wanted = or(...mine);
    }
    const query = db
      .select({
        id: runs.id,
        model: runs.model,
        fundingSourceId: runs.fundingSourceId,
        companyId: runs.companyId,
        agentId: runs.agentId,
        ticketId: runs.ticketId,
        engagementId: runs.engagementId,
        input: runs.inputTokens,
        output: runs.outputTokens,
        cacheRead: runs.cachedReadTokens,
        cacheWrite: runs.cachedWriteTokens,
        provider: fundingSources.provider,
        kind: fundingSources.kind,
        startedAt: runs.startedAt,
      })
      .from(runs)
      .leftJoin(fundingSources, eq(fundingSources.id, runs.fundingSourceId))
      .where(and(candidates, wanted))
      .orderBy(runs.startedAt);
    const rows = await (opts.limit ? query.limit(opts.limit) : query);
    for (const r of rows) {
      const tokens = { input: r.input ?? 0, output: r.output ?? 0, cacheRead: r.cacheRead ?? 0, cacheWrite: r.cacheWrite ?? 0 };
      // BOS-3485: a price fetched from the provider (a dollar-measured source only) wins over the built-in list.
      const cacheKey = `${r.provider ?? ""}|${r.model ?? ""}`;
      let fetched;
      if (r.kind && DOLLAR_KINDS.includes(r.kind)) {
        if (!fetchedCache.has(cacheKey)) fetchedCache.set(cacheKey, await fetchedPriceFor(db, r.provider, r.model));
        fetched = fetchedCache.get(cacheKey);
      }
      const costMicros = standardCostMicros(r.model, tokens, r.provider ?? null, fetched);
      // A price read as free (OpenRouter's ":free" models) settles the run with no cost row, or it would be retried for good.
      const free = costMicros === 0 && fetched != null;
      if (costMicros === null || (costMicros <= 0 && !free)) {
        skipped++;
        continue;
      }
      const settled = { runId: r.id, model: r.model ?? "unknown", fundingSourceId: r.fundingSourceId!, costMicros };
      if (opts.dryRun) {
        out.push(settled);
        continue;
      }
      const wrote = await db.transaction(async (tx) => {
        if (!(await lockUnpriced(tx, r.id))) return false;
        if (!free) {
          await tx.insert(costEvents).values({
            runId: r.id,
            fundingSourceId: r.fundingSourceId!,
            companyId: r.companyId,
            agentId: r.agentId ?? null,
            projectId: r.ticketId ? (await tx.select({ projectId: tickets.projectId }).from(tickets).where(eq(tickets.id, r.ticketId)))[0]?.projectId ?? null : null,
            engagementId: r.engagementId ?? null,
            model: r.model,
            inputTokens: tokens.input,
            outputTokens: tokens.output,
            cacheReadTokens: tokens.cacheRead,
            cacheWriteTokens: tokens.cacheWrite,
            costMicros,
            basis: "list_estimate",
            occurredAt: r.startedAt,
          });
        }
        await tx.update(runs).set({ costCheck: "ok" }).where(eq(runs.id, r.id));
        return true;
      });
      if (wrote) out.push(settled);
      else skipped++;
    }
  } catch (err) {
    console.warn(`unpriced reprice failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { runs: out, skipped };
}

/**
 * BOS-3970: cost every run whose booked funding source changed to one that can price its model, so a run moved off an
 * account that couldn't serve (and so couldn't price) its model - OpenRouter, a Claude plan - from `skipped:no_list_price`
 * is priced at the new account's list price instead of reading as free for good.
 *
 * BOS-3609/BOS-3920 move those runs at run start and once at server start, but BOS-3377's reprice has already run (its
 * once-guard is set) so `repriceUnpricedRuns` alone never catches them. This is the generic rule: any run still
 * `skipped:no_list_price` that has tokens and whose current source now prices its model is costed from those tokens at
 * that source's list price. Unlike `repriceUnpricedRuns` it does not refuse a run that already holds a cost row once the
 * row sits on the wrong account: a run now on a source that prices its model is repaid there and its old (wrong-account)
 * row is deleted, so the figure lands on the account that served it, with one row, never two (BOS-3208: never guessed,
 * and a model with no price is left as the card shows it).
 *
 * It runs on every server start (no once-guard, so moved rows keep being priced) and after a run-start rebooking; it is
 * cheap because it only reads runs still marked unpriced. `dryRun` counts what it would do without writing. Never throws.
 *
 * It chooses its rows by the same reader the Funding card counts by (BOS-3970, review rule): the account that served the
 * run is `servedAccount` - the run's own account, else the account its cost rows were booked to - not just
 * `runs.fundingSourceId`. So an older run with no account of its own but a cost row on the Ollama account is priced too,
 * exactly as the card counts it on that account. A run with no account by either record is truly unattributed: pricing it
 * would mean guessing a provider, so it is left as the card shows it (BOS-3208). A run with no tokens costs nothing, so
 * it is re-marked `skipped:no_tokens` (never "unpriced") instead of staying on the card as "no price".
 */
export async function repriceRunsOnSourceChange(db: Db, opts: { dryRun?: boolean; since?: Date; only?: { provider: string; key: string } } = {}): Promise<{ runs: RepricedRun[]; skipped: number }> {
  const out: RepricedRun[] = [];
  let skipped = 0;
  try {
    const since = opts.since ?? (opts.only ? new Date(0) : new Date(Date.now() - 90 * 86_400_000));
    const rows = await db
      .select({
        id: runs.id,
        model: runs.model,
        fundingSourceId: runs.fundingSourceId,
        companyId: runs.companyId,
        agentId: runs.agentId,
        ticketId: runs.ticketId,
        runTicketId: runs.runTicketId,
        engagementId: runs.engagementId,
        input: runs.inputTokens,
        output: runs.outputTokens,
        cacheRead: runs.cachedReadTokens,
        cacheWrite: runs.cachedWriteTokens,
        startedAt: runs.startedAt,
      })
      .from(runs)
      .where(and(eq(runs.costCheck, NO_LIST_PRICE_CHECK), gte(runs.startedAt, since)));
    // The account each run was served by, by the card's own rule: its own account, else its cost rows' account.
    const booked = await bookedAccounts(db, rows.filter((r) => !r.fundingSourceId).map((r) => r.id));
    // A provider per account, so a run served through its cost rows is priced by that account's table too.
    const accountIds = new Set<string>();
    for (const r of rows) {
      const s = servedAccount(r, booked.get(r.id));
      if (s.id) accountIds.add(s.id);
    }
    const accounts = new Map<string, { provider: string | null; kind: string }>();
    if (accountIds.size) {
      const srcs = await db.select({ id: fundingSources.id, provider: fundingSources.provider, kind: fundingSources.kind }).from(fundingSources).where(inArray(fundingSources.id, [...accountIds]));
      for (const s of srcs) accounts.set(s.id, s);
    }
    for (const r of rows) {
      const tokens = { input: r.input ?? 0, output: r.output ?? 0, cacheRead: r.cacheRead ?? 0, cacheWrite: r.cacheWrite ?? 0 };
      const served = servedAccount(r, booked.get(r.id));
      // No account by either record: unattributed, so there is no price table to look up (never guessed).
      if (!served.id) {
        skipped++;
        continue;
      }
      const account = accounts.get(served.id);
      const provider = account?.provider ?? null;
      if (opts.only) {
        const priceProvider = priceProviderOf(provider, r.model);
        if (!account || !DOLLAR_KINDS.includes(account.kind) || !priceProvider || !r.model ||
            priceProvider !== opts.only.provider || priceKey(priceProvider, r.model) !== opts.only.key) continue;
      }
      // No tokens costs nothing, so it is never "unpriced": re-mark it `no_tokens` with no cost row, so the card stops
      // counting it as "no price" (BOS-3970).
      if (tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite <= 0) {
        if (!opts.dryRun) await db.update(runs).set({ costCheck: "skipped:no_tokens" }).where(eq(runs.id, r.id));
        skipped++;
        continue;
      }
      // Freshly read: the serving account now prices its model (the whole point of the move), so its tokens at that
      // account's list price replace any $0/no-price reading.
      const fetched = account && DOLLAR_KINDS.includes(account.kind) ? await fetchedPriceFor(db, provider, r.model) : null;
      const costMicros = standardCostMicros(r.model, tokens, provider, fetched);
      if (costMicros === null || (costMicros <= 0 && !fetched)) {
        skipped++;
        continue;
      }
      // Never two rows for one run: a row left by the move on a different account is removed so the run holds exactly
      // one row, on the serving account. A row already on this account is the truth and is left alone; the run is only
      // re-marked ok.
      const done = await db.transaction(async (tx) => {
        if (!opts.dryRun && !(await lockUnpriced(tx, r.id))) return null;
        const existing = await tx.select({ id: costEvents.id, fundingSourceId: costEvents.fundingSourceId, costMicros: costEvents.costMicros, basis: costEvents.basis }).from(costEvents).where(eq(costEvents.runId, r.id));
        const onSource = existing.filter((e) => e.fundingSourceId === served.id);
        // A row already on the serving account that is already priced: nothing to add, just mark the run ok.
        const priced = existing.find((e) => e.basis === "billed") ?? onSource.find((e) => Number(e.costMicros) > 0);
        const settled = { runId: r.id, model: r.model ?? "unknown", fundingSourceId: served.id, costMicros: priced ? Number(priced.costMicros) : costMicros };
        if (opts.dryRun) return settled;
        if (priced) {
          await tx.update(runs).set({ costCheck: "ok" }).where(eq(runs.id, r.id));
          return settled;
        }
        if (costMicros === 0 && !r.fundingSourceId) await tx.update(runs).set({ fundingSourceId: served.id }).where(eq(runs.id, r.id));
        for (const row of existing) await tx.delete(costEvents).where(eq(costEvents.id, row.id));
        if (costMicros > 0) await bookListEstimate(tx, {
          runId: r.id,
          fundingSourceId: served.id,
          companyId: r.companyId,
          agentId: r.agentId ?? null,
          engagementId: r.engagementId ?? null,
          model: r.model,
          inputTokens: tokens.input,
          outputTokens: tokens.output,
          cacheReadTokens: tokens.cacheRead,
          cacheWriteTokens: tokens.cacheWrite,
          basis: "list_estimate",
          occurredAt: r.startedAt,
        }, costMicros, r.ticketId ?? r.runTicketId);
        await tx.update(runs).set({ costCheck: "ok" }).where(eq(runs.id, r.id));
        return settled;
      });
      if (done) out.push(done);
      else skipped++;
    }
  } catch (err) {
    console.warn(`source-change reprice failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { runs: out, skipped };
}

/** The setting that marks the one-time BOS-3377 reprice of runs an unpriced model left at $0 as done. */
export const UNPRICED_REPRICE_DONE = "unpriced_reprice_3377";

/**
 * The one-time BOS-3377 reprice, run once after this ships: `repriceUnpricedRuns` over the last 90 days, guarded by a
 * setting so however many times the server starts it runs once. Bounded to the recent past (a card's week, plus room),
 * not every run ever. Never throws: a failure leaves the guard unset and the next start tries again.
 */
export async function repriceUnpricedRunsOnce(db: Db, log: (message: string) => void = (m) => console.warn(m)): Promise<{ applied: boolean; runs: number }> {
  try {
    const [done] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, UNPRICED_REPRICE_DONE));
    if (done) return { applied: false, runs: 0 };
    const { runs: repriced } = await repriceUnpricedRuns(db, { since: new Date(Date.now() - 90 * 86_400_000) });
    await db.insert(settings).values({ key: UNPRICED_REPRICE_DONE, value: { at: new Date().toISOString(), runs: repriced.length } }).onConflictDoNothing();
    log(`unpriced reprice (BOS-3377): costed ${repriced.length} previously-unpriced run${repriced.length === 1 ? "" : "s"}.`);
    return { applied: true, runs: repriced.length };
  } catch (err) {
    log(`unpriced reprice (BOS-3377) failed, will try again on the next start: ${err instanceof Error ? err.message : String(err)}`);
    return { applied: false, runs: 0 };
  }
}

/** The stuck-work fault key for one funding source and model (BOS-3383): the source's id, so a rename keeps the card. */
export const unpricedModelKey = (fundingSourceId: string, model: string, companyId?: string) =>
  companyId ? `unpriced_model:${companyId}:${fundingSourceId}:${model}` : `unpriced_model:${fundingSourceId}:${model}`;

export type UnpricedFinding = { companyId: string; fundingSourceId: string; sourceKind: string; model: string; question: string };

/**
 * The CEO's question for a model whose price could not be found (BOS-3383, changed by BOS-3485: Boss Man now tries to
 * read the price itself first, so the card says why that failed). A provider with no price list Boss Man can read gets
 * its own ending, since no retry can help there.
 */
export function unpricedQuestion(model: string, sourceName: string, provider: string | null, agent: string | null | undefined, reason: string | null | undefined): string {
  const listed = provider !== null && sourcesFor(provider, priceKey(provider, model)).length > 0;
  const head = `Boss Man ${listed ? "could not find a" : "has no"} price for the model ${model} on the funding source "${sourceName}"${agent ? ` (last used by ${agent})` : ""}, so the cost of its runs is not counted: spending figures leave it out and spending limits can't include it. Reason: ${reason ?? "the lookup failed"}.`;
  return listed
    ? `${head} Boss Man couldn’t read a price for this model after several tries. It checks again daily. If the reason says a page could not be reached or did not answer, check this server's internet connection and firewall. If it says the list does not show the model, check the model name set on the agent. If spending must stay under a limit meanwhile, move the agent to a model that has a price. No action is needed from the owner. This closes by itself once Boss Man has a price for the model, and the earlier runs are then counted too. It also closes if the funding source is removed or changes kind.`
    : `${head} The provider's own usage page has the real cost. If spending must stay under a limit, move the agent to a model or funding source that has a price. No action is needed from the owner. This closes by itself once Boss Man has a price for the model, or the funding source is removed or changes kind.`;
}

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
      .select({ companyId: runs.companyId, model: runs.model, check: runs.costCheck, tokens: sql<string>`coalesce(${runs.inputTokens}, 0) + coalesce(${runs.outputTokens}, 0) + coalesce(${runs.cachedReadTokens}, 0) + coalesce(${runs.cachedWriteTokens}, 0)`, sourceId: runs.fundingSourceId, sourceName: fundingSources.name, sourceKind: fundingSources.kind, sourceProvider: fundingSources.provider, agent: agents.name })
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
    // BOS-3485: the CEO is told only once every lookup of the provider's price has failed. While the price is still
    // being looked up (or the lookup has not started), the run reads "price being looked up" and nobody is asked.
    const row = await modelPriceRow(tx, run.sourceProvider, run.model);
    if (row?.status !== "failed") return null;
    return {
      companyId: run.companyId,
      fundingSourceId: run.sourceId,
      sourceKind: run.sourceKind,
      model: run.model,
      question: unpricedQuestion(run.model, run.sourceName, priceProviderOf(run.sourceProvider, run.model), run.agent, row.lastError),
    };
  } catch (err) {
    console.warn(`unpriced model check failed for run ${runId}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * BOS-3485: the CEO cards for a model whose price lookup has just failed for good: one per funding source (and its
 * company) that has an unpriced run of that model, measured in dollars. The card key is the same
 * per source and model as BOS-3383's, so a repeat folds into the open card.
 */
export async function unpricedFindingsFor(db: Db, price: { provider: string; key: string }, reason: string | null): Promise<UnpricedFinding[]> {
  const rows = await db
    .selectDistinctOn([runs.companyId, fundingSources.id, runs.model], { companyId: runs.companyId, model: runs.model, sourceId: fundingSources.id, sourceName: fundingSources.name, sourceKind: fundingSources.kind, sourceProvider: fundingSources.provider, agent: agents.name })
    .from(runs)
    .innerJoin(fundingSources, eq(fundingSources.id, servedAccountId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .where(and(
      eq(runs.costCheck, NO_LIST_PRICE_CHECK),
      inArray(fundingSources.kind, [...DOLLAR_KINDS] as Array<(typeof fundingSources.kind.enumValues)[number]>),
      sql`coalesce(${runs.inputTokens}, 0) + coalesce(${runs.outputTokens}, 0) + coalesce(${runs.cachedReadTokens}, 0) + coalesce(${runs.cachedWriteTokens}, 0) > 0`,
      notExists(db.select({ one: sql`1` }).from(costEvents).where(and(
        eq(costEvents.runId, runs.id),
        or(eq(costEvents.basis, "billed"), and(eq(costEvents.fundingSourceId, fundingSources.id), gt(costEvents.costMicros, 0))),
      ))),
    ))
    .orderBy(runs.companyId, fundingSources.id, runs.model, desc(runs.startedAt));
  const out: UnpricedFinding[] = [];
  for (const r of rows) {
    if (!r.model || !r.sourceId || !DOLLAR_KINDS.includes(r.sourceKind)) continue;
    const provider = priceProviderOf(r.sourceProvider, r.model);
    if (provider !== price.provider || priceKey(provider, r.model) !== price.key) continue;
    out.push({ companyId: r.companyId, fundingSourceId: r.sourceId, sourceKind: r.sourceKind, model: r.model, question: unpricedQuestion(r.model, r.sourceName, provider, r.agent, reason) });
  }
  return out;
}

/** Raises the one CEO fault per funding source and model (raises with the same key fold into the open card; it closes itself, DR-016). */
export async function raiseUnpricedAlert(raise: (input: Record<string, unknown>) => Promise<unknown>, a: UnpricedFinding, propagateFailure = false): Promise<void> {
  try {
    await raise({
      companyId: a.companyId,
      kind: "unpriced_model",
      question: a.question,
      from: "ceo",
      why: "a model with no price is left out of every spending figure and limit, so the CEO checks the reason",
      dedupeKey: unpricedModelKey(a.fundingSourceId, a.model, a.companyId),
      clearWhen: [{ kind: "unpricedModelGone", fundingSourceId: a.fundingSourceId, model: a.model, sourceKind: a.sourceKind }],
      context: { type: "question" },
    });
  } catch (err) {
    if (propagateFailure) throw err;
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
  const [source] = await db.select({ kind: fundingSources.kind, name: fundingSources.name, provider: fundingSources.provider }).from(fundingSources).where(eq(fundingSources.id, c.fundingSourceId));
  // The price may be Ollama's own table rather than Anthropic's list (BOS-3377): a bare "kimi-k3.1-pro" on an Ollama
  // source is priced there, so the fault must close for it too, not only for a Claude model's list price.
  if (hasListPrice(c.model, source?.provider ?? null, await fetchedPriceFor(db, source?.provider ?? null, c.model))) return `Boss Man now has a price for ${c.model}`;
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
  /**
   * BOS-3485: those of `unpricedModels` whose published price is being looked up now (a lookup failed and will be
   * retried), so the screens say "price being looked up" and not "no price known". Missing from an older server.
   */
  lookingUp?: string[];
  lookingUpRuns?: number;
  unknownModels?: string[];
};

/** The prices whose lookup is pending (provider and key), read once per request and handed to `coverageFromRows`. */
export type PendingPrices = ReadonlyArray<{ provider: string; model: string }>;

export async function pendingPrices(db: Pick<Db, "select">): Promise<PendingPrices> {
  return db.select({ provider: modelPrices.provider, model: modelPrices.model }).from(modelPrices).where(eq(modelPrices.status, "pending"));
}

/** Whether a run's model (as the run recorded it) is one of the prices being looked up. */
export function isLookingUp(model: string, sourceProvider: string | null, pending: PendingPrices): boolean {
  const provider = priceProviderOf(sourceProvider, model);
  return provider != null && pending.some((p) => p.provider === provider && p.model === priceKey(provider, model));
}

/**
 * The coverage of a run-derived money total (BOS-3381): runs, the priced/unpriced split, the unpriced models and their
 * tokens, read from `runs.costCheck` (BOS-1866/3208 write it when a run ends). `where` narrows the window (company,
 * project, agent, period) exactly as the caller's money query does, so the two count the same runs. A run with no check
 * yet (`null`, still running or ended before the check) counts in `runs` but in neither split: it cannot be vouched for
 * as priced or named as unpriced.
 */
export async function pricedCoverage(db: Db, where: ReturnType<typeof and>): Promise<PricedCoverage> {
  const rows = await db
    .select({ model: runs.model, provider: fundingSources.provider, check: runs.costCheck, n: sql<number>`count(*)::int`, tokens: sql<string>`coalesce(sum(coalesce(${runs.inputTokens}, 0) + coalesce(${runs.outputTokens}, 0)), 0)` })
    .from(runs)
    .leftJoin(fundingSources, eq(fundingSources.id, runs.fundingSourceId))
    .where(where)
    .groupBy(runs.model, runs.costCheck, fundingSources.provider);
  return coverageFromRows(rows, rows.some((r) => isUnpricedCheck(r.check)) ? await pendingPrices(db) : []);
}

/**
 * The same coverage from rows already grouped by `(model, costCheck)` with a count and token sum, so a caller that reads
 * many groups in one query (the Agents page, one row per agent and check) can still use the one rule instead of a copy.
 */
export function coverageFromRows(rows: ReadonlyArray<{ model: string | null; provider?: string | null; check: string | null; n: number | string; tokens: number | string }>, pending: PendingPrices = []): PricedCoverage {
  const out: PricedCoverage = { runs: 0, pricedRuns: 0, unpricedRuns: 0, unpricedModels: [], unpricedTokens: 0 };
  const lookingUp = new Set<string>(); // not state: coverage for this call
  const unknown = new Set<string>(); // not state: coverage for this call
  for (const r of rows) {
    const n = Number(r.n);
    out.runs += n;
    if (r.check === "ok" || r.check === "out_of_band") out.pricedRuns += n;
    else if (isUnpricedCheck(r.check)) {
      out.unpricedRuns += n;
      out.unpricedTokens += Number(r.tokens ?? 0);
      const model = r.model ?? "unknown model";
      if (!out.unpricedModels.includes(model)) out.unpricedModels.push(model);
      if (r.model && isLookingUp(r.model, r.provider ?? null, pending)) {
        lookingUp.add(model);
        out.lookingUpRuns = (out.lookingUpRuns ?? 0) + n;
      } else {
        unknown.add(model);
      }
    }
  }
  out.unpricedModels.sort();
  // BOS-3485: only added when a model's price is being looked up, so every other figure keeps its old shape.
  if (lookingUp.size) out.lookingUp = [...lookingUp].sort();
  if (lookingUp.size && unknown.size) out.unknownModels = [...unknown].sort();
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
