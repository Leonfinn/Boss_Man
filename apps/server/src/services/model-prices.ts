// BOS-3485: Boss Man reads a model's price from the provider's own published price list instead of waiting for someone
// to type it into packages/shared/src/list-price.ts.
//   - A run that uses a model with no price starts a lookup when it starts and waits up to LOOKUP_WAIT_MS for it when it
//     ends, before its cost is saved (beforeRunEvent; never inside the database transaction).
//   - The price is stored with its source address and the time it was read (`model_prices`), then every earlier run of
//     that model still reading "no price known" is costed from its tokens.
//   - A lookup that fails is retried at +1 minute, +10 minutes, +1 hour and +6 hours; the fifth failure makes the price
//     "failed": the screens read "no price known" and the CEO gets one card with the reason (onFailed).
//   - Every price in use is read again once a day (refreshIfDue). A new price more than 2x above or below the one in
//     use (or, for a model never read before, below or above the built-in list's) is held for the CEO, not applied.
// Everything lives in the database (the retry time, the time of the last daily read), so a restart loses nothing.
import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import { builtInReadOn, DOLLAR_KINDS, fetchedListPrice, hasListPrice, isInfiniteModel, listPriceFor, ollamaPriceFor, priceKey, priceProviderOf, priceText, providerLabel, type FetchedPriceRow, type ListPrice } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { fundingSources, modelPrices, runs, settings } from "../db/schema.js";
import { NO_LIST_PRICE_CHECK, repriceRunsOnSourceChange } from "./cost-check.js";
import { servedAccountId } from "./served-account.js";
import { fetchedPriceFor, PRICE_REFRESH_KEY, type PriceRefreshState } from "./model-price-read.js";
import { fetchPage as defaultFetchPage, sourceLabel, sourcesFor, type Fetcher, type PriceSource, type SourcePrice } from "./price-sources.js";

type Row = typeof modelPrices.$inferSelect;

/** Waits after a failed lookup: after failure 1, 2, 3 and 4. The fifth failure makes the price "failed". */
export const RETRY_DELAYS_MS = [60_000, 10 * 60_000, 3_600_000, 6 * 3_600_000];
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
/** A failed price is tried again once a day, so a later fix is picked up without anyone doing anything. */
export const FAILED_RETRY_MS = 24 * 3_600_000;
export const REFRESH_EVERY_MS = 24 * 3_600_000;
/** A provider whose list could not be read is tried again this much later, not a day later. */
export const REFRESH_RETRY_MS = 3_600_000;
/** A provider unreadable for this long is reported to the CEO. */
export const UNREAD_ALERT_MS = 24 * 3_600_000;
/** A new price more than this many times above or below the one in use is held for the CEO. */
export const HOLD_FACTOR = 2;
/** How long a run's end waits for the lookup it started, so the run is costed with the price in the same step. */
export const LOOKUP_WAIT_MS = 5_000;
/** The page is read again at most this often within one process: many runs of a new model end together. */
const CATALOGUE_TTL_MS = 60_000;
const REFRESH_BATCH_SIZE = 500;
export { PRICE_REFRESH_KEY };

export type LookupState = "applied" | "pending" | "failed" | "held" | "none";
export type PriceFailure = { provider: string; key: string; reason: string };
type BillableRates = { input: number; output: number; cacheRead: number; cacheWrite: number };
export type PriceHeld = {
  provider: string;
  key: string;
  /** The price in use (or the built-in list's, for a model never read before) and where it came from. */
  previous: BillableRates | null;
  previousFrom: "last read price" | "built-in list";
  proposed: BillableRates;
  sourceUrl: string;
};
export type PriceUnread = { provider: string; reason: string; since: Date };
export type ModelPricesDeps = {
  fetchPage?: Fetcher;
  now?: () => Date;
  log?: (message: string) => void;
  /** Raises the CEO cards. A failed delivery is retried from the saved price row. */
  onFailed?: (failure: PriceFailure) => Promise<boolean | void>;
  /** Called when a price is held, and on each later read until it resolves to something other than false (nobody told). */
  onHeld?: (held: PriceHeld) => Promise<boolean | void>;
  /** Called once a provider's list has been unreadable for a day; resolves false when nobody could be told. */
  onUnread?: (unread: PriceUnread) => Promise<boolean | void>;
  lookupWaitMs?: number;
};

const rel = (a: number, b: number) => Math.abs(a - b) <= Math.max(Math.abs(a), Math.abs(b)) * 0.005;
const same = (a: { input: number; output: number }, b: { input: number | null; output: number | null }) => b.input !== null && b.output !== null && rel(a.input, b.input) && rel(a.output, b.output);

/** What Boss Man's built-in list says for this provider and price key, or null. The baseline for a model's first read. */
export function builtInPrice(provider: string, key: string): ListPrice | null {
  if (provider === "bedrock") return null;
  return (provider === "ollama" ? ollamaPriceFor("ollama", key) : null) ?? listPriceFor(key);
}

const sideMoved = (base: { lo: number; hi: number }, next: number) => next > base.hi * HOLD_FACTOR || next < base.lo / HOLD_FACTOR;
const effectiveRates = (price: ListPrice, side: "lo" | "hi"): BillableRates => ({
  input: price.input[side],
  output: price.output[side],
  cacheRead: price.cacheRead?.[side] ?? price.input[side] * 0.1,
  cacheWrite: price.cacheWrite?.[side] ?? (price.cacheRead ? 0 : price.input[side] * 1.25),
});

/** Compare all rates used by standardCostMicros, including its implicit cache rates. */
export function movedBeyondFactor(base: ListPrice, next: { input: number; output: number; cacheRead?: number | null; cacheWrite?: number | null }): boolean {
  const low = effectiveRates(base, "lo");
  const high = effectiveRates(base, "hi");
  const proposed = effectiveRates(fetchedListPrice({ ...next, cacheRead: next.cacheRead ?? null, cacheWrite: next.cacheWrite ?? null })!, "hi");
  return (Object.keys(proposed) as Array<keyof BillableRates>).some((rate) => sideMoved({ lo: low[rate], hi: high[rate] }, proposed[rate]));
}

const notListed = (source: PriceSource, key: string) => `${sourceLabel(source.url)} does not list ${key}`;

const CONTRACT_PRICED: readonly string[] = ["foundry", "gateway"];
const noPriceList = (provider: string) =>
  provider === "bedrock"
    ? "Boss Man could not match this Bedrock model to a regional on-demand price"
    : CONTRACT_PRICED.includes(provider)
    ? `${providerLabel(provider)}'s prices depend on your contract, so there is no price list Boss Man can read`
    : `there is no price list Boss Man can read for ${providerLabel(provider)}`;

export function modelPricesService(db: Db, deps: ModelPricesDeps = {}) {
  const fetchPage = deps.fetchPage ?? defaultFetchPage;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? ((m: string) => console.warn(m));
  const lookupWaitMs = deps.lookupWaitMs ?? LOOKUP_WAIT_MS;
  // shortcut: pages read in the last minute and lookups in flight belong to this process; lost on restart, harmless because they only save reading the same page twice at once and the rows are in the database.
  const pages = new Map<string, { at: number; read: Promise<SourcePrice[]> }>();
  // shortcut: see above.
  const inflight = new Map<string, Promise<{ state: LookupState; reason?: string }>>();
  // Each pass advances past pending, failed and unpriceable keys. Restarting the scan is safe.
  let sweepCursor: { provider: string; model: string } | undefined;

  const readCatalogue = (source: PriceSource): Promise<SourcePrice[]> => {
    const cacheKey = `${source.provider}|${source.url}`;
    const cached = pages.get(cacheKey);
    if (cached && now().getTime() - cached.at < CATALOGUE_TTL_MS) return cached.read;
    const read = fetchPage(source.url, source.maxBytes).then((body) => source.parse(body));
    pages.set(cacheKey, { at: now().getTime(), read });
    read.catch(() => {
      if (pages.get(cacheKey)?.read === read) pages.delete(cacheKey);
    });
    return read;
  };

  async function write(provider: string, key: string, set: Partial<typeof modelPrices.$inferInsert>) {
    await db
      .insert(modelPrices)
      .values({ provider, model: key, ...set })
      .onConflictDoUpdate({ target: [modelPrices.provider, modelPrices.model], set });
  }

  async function rowOf(provider: string, key: string): Promise<Row | null> {
    const [row] = await db.select().from(modelPrices).where(and(eq(modelPrices.provider, provider), eq(modelPrices.model, key)));
    return row ?? null;
  }

  const clearedHold = { heldInputPerM: null, heldOutputPerM: null, heldCacheReadPerM: null, heldCacheWritePerM: null, heldSourceUrl: null, heldAt: null, heldProposalId: null, heldToldAt: null };

  /** Raises a card through the caller. True when someone was told, so it is not raised again. */
  async function tell(what: string, raise: () => Promise<boolean | void> | undefined): Promise<boolean> {
    try {
      return (await raise()) !== false;
    } catch (err) {
      log(`${what} failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  /** Stores a price that was read, or holds it for the CEO when it moved by more than 2x. Returns what happened. */
  async function applyPrice(provider: string, key: string, p: SourcePrice, source: PriceSource, existing: Row | null): Promise<"applied" | "held" | "unchanged"> {
    const t = now();
    const inUse: FetchedPriceRow | null = existing && existing.inputPerM !== null && existing.outputPerM !== null ? {
      input: existing.inputPerM, output: existing.outputPerM, cacheRead: existing.cacheReadPerM, cacheWrite: existing.cacheWritePerM,
    } : null;
    const base = fetchedListPrice(inUse) ?? builtInPrice(provider, key);
    const proposed = p;
    if (base && movedBeyondFactor(base, proposed)) {
      // The CEO already said no to exactly this figure: it is not held again every day.
      if (existing?.rejectedInputPerM === p.input && existing.rejectedOutputPerM === p.output &&
        existing.rejectedCacheReadPerM === p.cacheRead && existing.rejectedCacheWritePerM === p.cacheWrite) {
        await write(provider, key, { ...clearedHold, lastCheckedAt: t, lastError: null });
        return "unchanged";
      }
      const alreadyHeld = !!existing?.heldProposalId && existing.heldInputPerM === p.input && existing.heldOutputPerM === p.output &&
        existing.heldCacheReadPerM === p.cacheRead && existing.heldCacheWritePerM === p.cacheWrite && existing.heldSourceUrl === source.url;
      const proposalId = alreadyHeld ? existing!.heldProposalId! : randomUUID();
      if (alreadyHeld) await write(provider, key, { lastCheckedAt: t, lastError: null });
      else {
        await write(provider, key, {
          status: inUse ? "applied" : "held",
          heldInputPerM: p.input,
          heldOutputPerM: p.output,
          heldCacheReadPerM: p.cacheRead,
          heldCacheWritePerM: p.cacheWrite,
          heldSourceUrl: source.url,
          heldAt: t,
          heldProposalId: proposalId,
          heldToldAt: null,
          attempts: 0,
          nextTryAt: null,
          failureToldAt: null,
          lastError: null,
          lastCheckedAt: t,
        });
      }
      // Once the CEO has been told of this figure the later reads raise nothing, even after the card is closed.
      if (alreadyHeld && existing?.heldToldAt) return "held";
      const previous = effectiveRates(base, "hi");
      const told = await tell(`price held card for ${provider}/${key}`, () => deps.onHeld?.({ provider, key, previous, previousFrom: inUse ? "last read price" : "built-in list", proposed: effectiveRates(fetchedListPrice(p)!, "hi"), sourceUrl: source.url }));
      if (told) await db.update(modelPrices).set({ heldToldAt: now() }).where(eq(modelPrices.heldProposalId, proposalId));
      return "held";
    }
    const changed = !inUse || !same(proposed, inUse) || existing?.cacheReadPerM !== p.cacheRead || existing?.cacheWritePerM !== p.cacheWrite;
    await write(provider, key, {
      status: "applied",
      inputPerM: p.input,
      outputPerM: p.output,
      cacheReadPerM: p.cacheRead,
      cacheWritePerM: p.cacheWrite,
      sourceUrl: source.url,
      sourceKind: source.kind,
      fetchedAt: changed || !existing?.fetchedAt ? t : existing.fetchedAt,
      lastCheckedAt: t,
      ...clearedHold,
      rejectedInputPerM: null,
      rejectedOutputPerM: null,
      rejectedCacheReadPerM: null,
      rejectedCacheWritePerM: null,
      attempts: 0,
      nextTryAt: null,
      failureToldAt: null,
      lastError: null,
    });
    return changed ? "applied" : "unchanged";
  }

  /** Records a failed lookup: pending with the next retry time, or failed after the last retry (the CEO is told once). */
  async function fail(provider: string, key: string, existing: Row | null, reason: string, final = false): Promise<{ state: LookupState; reason: string }> {
    const t = now();
    const attempts = (existing?.attempts ?? 0) + 1;
    const status = final || attempts >= MAX_ATTEMPTS ? "failed" : "pending";
    await write(provider, key, {
      status,
      attempts,
      nextTryAt: new Date(t.getTime() + (status === "failed" ? FAILED_RETRY_MS : RETRY_DELAYS_MS[attempts - 1]!)),
      lastError: reason,
      lastCheckedAt: t,
    });
    if (status === "failed" && !existing?.failureToldAt) await deliverFailure({ provider, key, reason }, t);
    return { state: status, reason };
  }

  async function deliverFailure(failure: PriceFailure, checkedAt: Date) {
    const notify = deps.onFailed;
    if (!notify || !await tell(`price lookup card for ${failure.provider}/${failure.key}`, () => notify(failure))) return;
    await db.update(modelPrices).set({ failureToldAt: now() }).where(and(
      eq(modelPrices.provider, failure.provider), eq(modelPrices.model, failure.key),
      eq(modelPrices.status, "failed"), eq(modelPrices.lastCheckedAt, checkedAt),
    ));
  }

  async function retryFailureDelivery() {
    if (!deps.onFailed) return;
    const undelivered = await db.select().from(modelPrices).where(and(eq(modelPrices.status, "failed"), isNull(modelPrices.failureToldAt)));
    for (const row of undelivered) {
      if (row.lastError && row.lastCheckedAt) await deliverFailure({ provider: row.provider, key: row.model, reason: row.lastError }, row.lastCheckedAt);
    }
  }

  /** Re-costs the earlier runs of a model whose price was just applied (one list_estimate row each, never a second). */
  async function recost(provider: string, key: string): Promise<number> {
    const { runs: done } = await repriceRunsOnSourceChange(db, { only: { provider, key } });
    if (done.length) log(`model prices (BOS-3485): costed ${done.length} earlier run${done.length === 1 ? "" : "s"} of ${provider}/${key} at the price just read.`);
    return done.length;
  }

  async function lookup(provider: string, key: string, sources: PriceSource[]): Promise<{ price: SourcePrice; source: PriceSource } | { error: string }> {
    const errors: string[] = [];
    for (const source of sources) {
      try {
        const hit = (await readCatalogue(source)).find((r) => r.key === key);
        if (hit) return { price: hit, source };
        errors.push(notListed(source, key));
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    return { error: errors.join("; ") };
  }

  async function runEnsure(provider: string, key: string, force: boolean): Promise<{ state: LookupState; reason?: string }> {
    const existing = await rowOf(provider, key);
    if (existing && existing.inputPerM !== null) return { state: "applied" };
    if (existing?.status === "held" && !force) return { state: "held" };
    if (existing && !force && existing.nextTryAt && existing.nextTryAt.getTime() > now().getTime()) return { state: existing.status as LookupState, reason: existing.lastError ?? undefined };
    const sources = sourcesFor(provider, key);
    if (sources.length === 0) {
      return fail(provider, key, existing, noPriceList(provider), true);
    }
    const found = await lookup(provider, key, sources);
    if ("error" in found) return fail(provider, key, existing, found.error);
    const outcome = await applyPrice(provider, key, found.price, found.source, existing);
    if (outcome === "held") return { state: "held" };
    await recost(provider, key);
    return { state: "applied" };
  }

  /**
   * Looks up the price of a model for a funding provider and stores it. Many callers at once (every run of a new model
   * ending together) share one lookup. `force` ignores the retry time (the retry loop and the tests).
   */
  function ensure(fundingProvider: string | null | undefined, model: string | null | undefined, opts: { force?: boolean } = {}): Promise<{ state: LookupState; reason?: string }> {
    const provider = priceProviderOf(fundingProvider, model);
    if (!provider || !model) return Promise.resolve({ state: "none" });
    const key = priceKey(provider, model);
    const id = `${provider}|${key}`;
    const running = inflight.get(id);
    if (running) return running;
    const p = runEnsure(provider, key, opts.force ?? false).finally(() => inflight.delete(id));
    inflight.set(id, p);
    return p;
  }

  /**
   * Called by the runner service before the database transaction of a run's start and end (never inside it). A run
   * start begins the lookup in the background; the end waits up to `lookupWaitMs` for it, so the run is costed with the
   * price in the same step. Only a dollar-measured source is looked up: a subscription is tracked by its allowance.
   */
  async function beforeRunEvent(ev: { type: "run.started" | "run.ended"; runId: string; model?: string | null }): Promise<void> {
    try {
      const [run] = await db
        .select({ model: runs.model, provider: fundingSources.provider, kind: fundingSources.kind })
        .from(runs)
        .leftJoin(fundingSources, eq(fundingSources.id, runs.fundingSourceId))
        .where(eq(runs.id, ev.runId));
      const model = (ev.type === "run.started" ? ev.model : null) ?? run?.model;
      if (!run?.kind || !DOLLAR_KINDS.includes(run.kind) || !model || model.trim().toLowerCase() === "default" || isInfiniteModel(model)) return;
      if (hasListPrice(model, run.provider, await fetchedPriceFor(db, run.provider, model))) return;
      const lookingUp = ensure(run.provider, model).catch((err: unknown) => log(`price lookup for ${model} failed: ${err instanceof Error ? err.message : String(err)}`));
      if (ev.type === "run.started") return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([lookingUp, new Promise<void>((resolve) => (timer = setTimeout(resolve, lookupWaitMs)))]);
      if (timer) clearTimeout(timer);
    } catch (err) {
      log(`price lookup hook failed for run ${ev.runId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** Pending and failed prices whose retry time has come. */
  async function retryDue(limit = 20): Promise<number> {
    const due = await db
      .select()
      .from(modelPrices)
      .where(and(inArray(modelPrices.status, ["pending", "failed"]), isNotNull(modelPrices.nextTryAt), lte(modelPrices.nextTryAt, now())))
      .limit(limit);
    for (const row of due) await ensure(row.provider, row.model, { force: true }).catch((err: unknown) => log(`price retry for ${row.provider}/${row.model} failed: ${err instanceof Error ? err.message : String(err)}`));
    return due.length;
  }

  /** Unpriced runs on a dollar source: looks up a model with no price row, and costs a run its price was applied too early to catch. */
  async function sweepUnpriced(limit = 20): Promise<number> {
    const rows = await db
      .selectDistinct({ model: runs.model, provider: fundingSources.provider })
      .from(runs)
      .innerJoin(fundingSources, eq(fundingSources.id, servedAccountId))
      .where(and(
        eq(runs.costCheck, NO_LIST_PRICE_CHECK),
        inArray(fundingSources.kind, [...DOLLAR_KINDS] as Array<(typeof fundingSources.kind.enumValues)[number]>),
        isNotNull(runs.model),
        sweepCursor ? sql`(${fundingSources.provider}, ${runs.model}) > (${sweepCursor.provider}, ${sweepCursor.model})` : undefined,
        // Zero placeholders and bookings on an old account can also be repaired.
        sql`coalesce(${runs.inputTokens}, 0) + coalesce(${runs.outputTokens}, 0) + coalesce(${runs.cachedReadTokens}, 0) + coalesce(${runs.cachedWriteTokens}, 0) > 0`,
      ))
      .orderBy(fundingSources.provider, runs.model)
      .limit(limit);
    const last = rows.at(-1);
    sweepCursor = rows.length === limit && last?.model ? { provider: last.provider, model: last.model } : undefined;
    if (rows.length === 0) return 0;
    const visited = new Set<string>();
    let started = 0;
    for (const r of rows) {
      if (!r.model || isInfiniteModel(r.model)) continue;
      const provider = priceProviderOf(r.provider, r.model);
      if (!provider) continue;
      const key = priceKey(provider, r.model);
      const identity = JSON.stringify([provider, key]);
      if (visited.has(identity)) continue;
      visited.add(identity);
      const row = await rowOf(provider, key);
      // The run may have landed after a fetch or before its built-in fallback was available.
      if (builtInPrice(provider, key) || (row && row.inputPerM !== null && row.outputPerM !== null)) {
        await recost(provider, key);
        continue;
      }
      if (row) continue;
      started++;
      await ensure(r.provider, r.model).catch((err: unknown) => log(`price lookup for ${r.model} failed: ${err instanceof Error ? err.message : String(err)}`));
    }
    return started;
  }

  /**
   * Reads every price in use again (the daily read): each provider's list once, every model with a stored price, and
   * every model a dollar-measured source used in the last 30 days. Writes the time of the check on each, applies a move
   * within 2x, holds a bigger one. A provider that cannot be read leaves its prices as they are, with the reason.
   * `only` narrows the read to those providers.
   */
  async function refreshAll(only?: Set<string>): Promise<{ providers: number; read: number; failed: Map<string, string> }> {
    const t = now();
    const wanted = new Map<string, { provider: string; sources: PriceSource[]; keys: Set<string> }>();
    const want = (provider: string | null, key: string) => {
      if (!provider || (only && !only.has(provider))) return;
      const sources = sourcesFor(provider, key);
      if (!sources.length) return;
      const group = JSON.stringify([provider, ...sources.map((source) => source.url)]);
      if (!wanted.has(group)) wanted.set(group, { provider, sources, keys: new Set() });
      wanted.get(group)!.keys.add(key);
    };
    for (const r of await db.select({ provider: modelPrices.provider, model: modelPrices.model }).from(modelPrices).where(inArray(modelPrices.status, ["applied", "held"]))) want(r.provider, r.model);
    const usedQuery = db
      .selectDistinct({ model: runs.model, provider: fundingSources.provider })
      .from(runs)
      .innerJoin(fundingSources, eq(fundingSources.id, servedAccountId))
      .where(and(inArray(fundingSources.kind, [...DOLLAR_KINDS] as Array<(typeof fundingSources.kind.enumValues)[number]>), gte(runs.startedAt, new Date(t.getTime() - 30 * 86_400_000)), isNotNull(runs.model)))
      .orderBy(fundingSources.provider, runs.model).$dynamic();
    for (let offset = 0; ; offset += REFRESH_BATCH_SIZE) {
      const used = await usedQuery.limit(REFRESH_BATCH_SIZE).offset(offset);
      for (const u of used) {
        if (!u.model || isInfiniteModel(u.model)) continue;
        const provider = priceProviderOf(u.provider, u.model);
        if (provider) want(provider, priceKey(provider, u.model));
      }
      if (used.length < REFRESH_BATCH_SIZE) break;
    }
    let read = 0;
    // not state: a local of this one call
    const failed = new Map<string, string>();
    for (const { provider, sources, keys } of wanted.values()) {
      let left = new Set(keys);
      // Each source tried, with why it could not be read (none when it was read).
      const tried: Array<{ source: PriceSource; error?: string }> = [];
      let reached = false;
      for (const source of sources) {
        if (left.size === 0) break;
        let catalogue: SourcePrice[];
        try {
          catalogue = await readCatalogue(source);
        } catch (err) {
          tried.push({ source, error: err instanceof Error ? err.message : String(err) });
          continue;
        }
        tried.push({ source });
        reached = true;
        const byKey = new Map(catalogue.map((c) => [c.key, c]));
        for (const key of [...left]) {
          const hit = byKey.get(key);
          if (!hit) continue;
          left.delete(key);
          const existing = await rowOf(provider, key);
          const had = existing?.inputPerM != null;
          const outcome = await applyPrice(provider, key, hit, source, existing);
          read++;
          if (outcome === "applied" && !had) await recost(provider, key);
        }
      }
      if (!reached) {
        const reason = tried.map((s) => s.error).join("; ").slice(0, 300);
        failed.set(provider, reason);
        log(`model prices (BOS-3485): the daily read of ${providerLabel(provider)} prices failed: ${reason}`);
      }
      // Keep both fetched and built-in rates available when the daily check cannot replace them.
      for (const key of left) {
        const existing = await rowOf(provider, key);
        const reason = tried.map((s) => s.error ?? notListed(s.source, key)).join("; ");
        if (existing) {
          await db.update(modelPrices).set({ lastError: reason.slice(0, 300), lastCheckedAt: t }).where(eq(modelPrices.id, existing.id));
        } else if (builtInPrice(provider, key)) {
          const attempt = { lastError: reason.slice(0, 300), lastCheckedAt: t };
          await db.insert(modelPrices).values({ provider, model: key, status: "applied", ...attempt })
            .onConflictDoUpdate({ target: [modelPrices.provider, modelPrices.model], set: attempt });
        } else if (reached) {
          await fail(provider, key, null, reason);
        }
      }
    }
    return { providers: new Set([...wanted.values()].map(({ provider }) => provider)).size, read, failed };
  }

  /**
   * The daily read, once the stored time of the last one is over a day old, and between those an hourly retry of each
   * provider that could not be read. Safe to call every minute and after a restart.
   */
  async function refreshIfDue(): Promise<boolean> {
    const [last] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, PRICE_REFRESH_KEY));
    const state = last?.value as PriceRefreshState | undefined;
    const t = now();
    const daily = !state || t.getTime() - Date.parse(state.at) >= REFRESH_EVERY_MS;
    const failing = Object.keys(state?.unread ?? {});
    if (!daily && (failing.length === 0 || t.getTime() - Date.parse(state.triedAt) < REFRESH_RETRY_MS)) return false;
    const { failed } = await refreshAll(daily ? undefined : new Set(failing));
    const unread: PriceRefreshState["unread"] = {};
    for (const [provider, reason] of failed) {
      const was = state?.unread?.[provider];
      const since = was?.since ?? t.toISOString();
      let told = was?.told ?? false;
      if (!told && t.getTime() - Date.parse(since) >= UNREAD_ALERT_MS) told = await tell(`unread price list card for ${provider}`, () => deps.onUnread?.({ provider, reason, since: new Date(since) }));
      unread[provider] = { since, told };
    }
    const value: PriceRefreshState = { at: daily ? t.toISOString() : state.at, triedAt: t.toISOString(), unread };
    await db.insert(settings).values({ key: PRICE_REFRESH_KEY, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
    return true;
  }

  /** One pass of the leader's minute loop: due retries, models seen with no price row, and the daily read when due. */
  async function tick(): Promise<void> {
    await retryFailureDelivery();
    await retryDue();
    await sweepUnpriced();
    await refreshIfDue();
  }

  /** The CEO's answer on a held price: "apply" puts the new price in use, "keep" leaves the old one and remembers the refusal. */
  async function decideHeld(provider: string, key: string, decision: "apply" | "keep", proposalId: string): Promise<{ ok: boolean; message: string }> {
    const row = await rowOf(provider, key);
    if (!row || row.heldInputPerM === null || row.heldOutputPerM === null) return { ok: false, message: `${provider}/${key} has no held price` };
    const stale = { ok: false, message: `The held price for ${provider}/${key} changed. List the held prices again before deciding.` };
    if (row.heldProposalId !== proposalId) return stale;
    const current = and(eq(modelPrices.provider, provider), eq(modelPrices.model, key), eq(modelPrices.heldProposalId, row.heldProposalId));
    if (decision === "keep") {
      const [updated] = await db.update(modelPrices).set({
        ...clearedHold,
        rejectedInputPerM: row.heldInputPerM, rejectedOutputPerM: row.heldOutputPerM,
        rejectedCacheReadPerM: row.heldCacheReadPerM, rejectedCacheWritePerM: row.heldCacheWritePerM,
      }).where(current).returning({ model: modelPrices.model });
      if (!updated) return stale;
      return { ok: true, message: `Kept the price in use for ${provider}/${key}; the held figure will not be held again while the provider still lists it.` };
    }
    const [updated] = await db.update(modelPrices).set({
      ...clearedHold,
      status: "applied",
      inputPerM: row.heldInputPerM,
      outputPerM: row.heldOutputPerM,
      cacheReadPerM: row.heldCacheReadPerM,
      cacheWritePerM: row.heldCacheWritePerM,
      sourceUrl: row.heldSourceUrl ?? row.sourceUrl,
      sourceKind: sourcesFor(provider, key).find((source) => source.url === row.heldSourceUrl)?.kind ?? row.sourceKind,
      fetchedAt: row.heldAt ?? now(),
      rejectedInputPerM: null,
      rejectedOutputPerM: null,
      rejectedCacheReadPerM: null,
      rejectedCacheWritePerM: null,
    }).where(current).returning({ model: modelPrices.model });
    if (!updated) return stale;
    await recost(provider, key);
    return { ok: true, message: `Applied the new price for ${provider}/${key}.` };
  }

  /** Every stored price, for the Funding page's "Prices used" fold and the CEO's list. */
  async function list(): Promise<Row[]> {
    return db.select().from(modelPrices).orderBy(modelPrices.provider, modelPrices.model);
  }

  /** Held prices waiting for the CEO. */
  async function listHeld(): Promise<Row[]> {
    return db.select().from(modelPrices).where(isNotNull(modelPrices.heldInputPerM)).orderBy(desc(modelPrices.heldAt));
  }

  /** What the Funding page's "Prices used" fold shows: each price with its source and when it was last read. */
  async function view(provider?: string): Promise<ModelPricesView> {
    const rows = provider ? await db.select().from(modelPrices).where(eq(modelPrices.provider, provider)).orderBy(modelPrices.model) : await list();
    return { prices: rows.map(priceView) };
  }

  return { ensure, beforeRunEvent, retryDue, sweepUnpriced, refreshAll, refreshIfDue, tick, decideHeld, list, listHeld, view };
}

export type ModelPriceView = {
  provider: string;
  providerName: string;
  model: string;
  /** "applied" (in use), "held" (a new price waits for the CEO), "pending" (being looked up), "failed" (no price known). */
  status: "applied" | "held" | "pending" | "failed";
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  /** The address the price was read from and what kind of source it is. */
  source: string | null;
  sourceKind: string | null;
  fetchedAt: string | null;
  lastCheckedAt: string | null;
  /** A newer price that moved by more than 2x and was not applied. */
  cacheWrite: number | null;
  held: (BillableRates & { source: string | null; at: string | null }) | null;
  lastError: string | null;
  nextTryAt: string | null;
};
export type ModelPricesView = { prices: ModelPriceView[] };

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function priceView(r: Row): ModelPriceView {
  // A failed or held first read leaves the built-in price in use.
  const builtIn = r.inputPerM === null && (r.status === "held" || r.status === "applied") ? builtInPrice(r.provider, r.model) : null;
  const active = builtIn ?? (r.inputPerM !== null && r.outputPerM !== null
    ? fetchedListPrice({ input: r.inputPerM, output: r.outputPerM, cacheRead: r.cacheReadPerM, cacheWrite: r.cacheWritePerM })
    : null);
  const held = r.heldInputPerM !== null && r.heldOutputPerM !== null
    ? fetchedListPrice({ input: r.heldInputPerM, output: r.heldOutputPerM, cacheRead: r.heldCacheReadPerM, cacheWrite: r.heldCacheWritePerM })
    : null;
  return {
    provider: r.provider,
    providerName: providerLabel(r.provider),
    model: r.model,
    status: r.status as ModelPriceView["status"],
    input: builtIn ? builtIn.input.hi : r.inputPerM,
    output: builtIn ? builtIn.output.hi : r.outputPerM,
    // Without a cache-read price of its own a run is charged a tenth of input (standardCostMicros).
    cacheRead: active ? effectiveRates(active, "hi").cacheRead : null,
    cacheWrite: active ? effectiveRates(active, "hi").cacheWrite : null,
    source: builtIn ? `Boss Man's built-in list, prices as of ${builtInReadOn(r.provider)}` : r.sourceUrl ? sourceLabel(r.sourceUrl) : null,
    sourceKind: builtIn ? "built-in list" : r.sourceKind,
    fetchedAt: iso(r.fetchedAt),
    lastCheckedAt: iso(r.lastCheckedAt),
    held: held ? { ...effectiveRates(held, "hi"), source: r.heldSourceUrl ? sourceLabel(r.heldSourceUrl) : null, at: iso(r.heldAt) } : null,
    lastError: r.lastError,
    nextTryAt: iso(r.nextTryAt),
  };
}

export type ModelPrices = ReturnType<typeof modelPricesService>;

/** The companies whose runs in the last 30 days used this model (or, with no key, this provider) on a dollar-measured source. */
export async function companiesUsingPrice(db: Db, price: { provider: string; key?: string }): Promise<string[]> {
  const query = db
    .selectDistinct({ companyId: runs.companyId, model: runs.model, provider: fundingSources.provider })
    .from(runs)
    .innerJoin(fundingSources, eq(fundingSources.id, servedAccountId))
    .where(and(inArray(fundingSources.kind, [...DOLLAR_KINDS] as Array<(typeof fundingSources.kind.enumValues)[number]>), gte(runs.startedAt, new Date(Date.now() - 30 * 86_400_000)), isNotNull(runs.model)))
    .orderBy(runs.companyId, fundingSources.provider, runs.model).$dynamic();
  // not state: a local of this one call
  const out = new Set<string>();
  for (let offset = 0; ; offset += REFRESH_BATCH_SIZE) {
    const rows = await query.limit(REFRESH_BATCH_SIZE).offset(offset);
    for (const r of rows) {
      if (!r.model) continue;
      const provider = priceProviderOf(r.provider, r.model);
      if (provider === price.provider && (price.key === undefined || priceKey(provider, r.model) === price.key)) out.add(r.companyId);
    }
    if (rows.length < REFRESH_BATCH_SIZE) break;
  }
  return [...out];
}

/** The CEO's card for a price list that has not been readable for a day (one per company and provider). */
export function unreadPricesCard(companyId: string, u: PriceUnread): Record<string, unknown> {
  const name = providerLabel(u.provider);
  return {
    companyId,
    kind: "price_source_unread",
    question: `Boss Man has not been able to read ${name}'s price list since ${u.since.toISOString().slice(0, 16).replace("T", " ")} UTC. Reason: ${u.reason}. Runs are still counted at the last prices Boss Man has, so a price change since then is not in the figures. Boss Man tries again every hour. If the reason says a page could not be reached or did not answer, check this server's internet connection and firewall. If it says the page has changed, Boss Man needs an update before it can read it again. No action is needed from the owner. This closes by itself once the list is read again.`,
    from: "ceo",
    why: "cost figures and spending limits rest on these prices, and nobody would otherwise see that they have stopped being checked",
    dedupeKey: `price-unread:${u.provider}`,
    clearWhen: [{ kind: "priceSourceRead", provider: u.provider }],
    context: { type: "question" },
  };
}

/** The CEO's card for a held price (one per company, provider and model; a repeat folds into it). */
export function heldPriceCard(companyId: string, h: PriceHeld): import("./alert-ladder.js").AlertInput & { dedupeKey: string } {
  const rateText = (rate: number) => rate > 0 && rate < 0.000001
    ? `$${rate.toLocaleString("en-US", { maximumSignificantDigits: 6, useGrouping: false })}`
    : priceText(rate);
  const rates = (p: BillableRates) => `${rateText(p.input)} in / ${rateText(p.output)} out / ${rateText(p.cacheRead)} cache read / ${rateText(p.cacheWrite)} cache write`;
  const from = h.previousFrom === "built-in list" ? "Boss Man's built-in list" : h.previousFrom;
  const current = h.previous
    ? `Boss Man still uses the current rates to estimate costs. Current rates (${from}): ${rates(h.previous)} per million tokens.`
    : "Current rates unavailable.";
  return {
    companyId,
    kind: "price_change_held",
    question: `A new rate for ${h.key} needs your approval. ${current} Rates if approved (source: ${sourceLabel(h.sourceUrl)}): ${rates(h.proposed)} per million tokens. Check the source for the proposed rates. Then decide with the model_prices tool: action "apply" uses the new price from now on, action "keep" stays with the current price and does not ask again about this figure. Your choice applies to every company on this server. No action is needed from the owner. This closes by itself once you have decided, or if the published rate returns to the range Boss Man can apply automatically.`,
    from: "ceo",
    why: "Large changes need a check before they affect cost estimates.",
    dedupeKey: `price-held:${h.provider}:${h.key}`,
    clearWhen: [{ kind: "priceHeldGone", provider: h.provider, model: h.key }],
    context: { type: "question" },
  };
}
