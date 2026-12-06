// BOS-3609: a run recorded against a funding source that can't serve its model (a kimi run on a Claude Max card)
// is moved to the source that actually served it. Before the scheduler learned the rule, an agent stored with a
// non-Claude model on a Claude subscription had its runs booked to a Claude account (the agent's own, or another
// one the account switch picked), so the owner's Claude cards listed "no price known for ollama-cloud/…" and the
// account that did serve it counted nothing. This finds those rows and re-books them; the live path is fixed in the
// scheduler and the save path, so this only corrects the past.
//
// It is generic: a source serves a model by the same rule the Agents page uses (`sourceServesModel`), with no
// provider or account name written here. A run whose source can't serve its model is moved to a source that can,
// preferring a subscription (no extra cost), then the owner's account order, then name; when no source serves the
// model the row is left alone and reported, never guessed.
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { sourceServesModel } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, costEvents, fundingSources, runs, settings } from "../db/schema.js";

/** The guard that makes the repair run once, however often the server starts (repriceUnpricedRunsOnce's pattern). */
export const RUN_SOURCE_REPAIR_DONE = "run_source_repair:bos-3609";

export type MovedRun = {
  runId: string | null;
  company: string | null;
  agent: string | null;
  model: string | null;
  harness: string | null;
  fromSource: string;
  toSource: string;
  /** The agent's "Paid from" setting today, when it differs from where the run was booked (it may have moved since). */
  agentSource: string | null;
  /** Why the run was booked to `fromSource`: the agent's own setting, the ordered Claude-account switch, or a cost booking. */
  why: string;
};
export type RepairReport = {
  moved: MovedRun[];
  /** Runs whose source can't serve the model but no source can (left alone, named for the owner). */
  stranded: MovedRun[];
  /** Count of runs on each source before and after the repair, for the ticket's before/after line. */
  before: Record<string, number>;
  after: Record<string, number>;
};

/** The source that serves this model best: a subscription first (no extra cost), then the owner's order, then name. */
export function bestServingSource(harness: string, model: string, sources: readonly { id: string; name: string; kind: string; provider: string; fallbackRank: number | null }[]) {
  const serving = sources.filter((s) => sourceServesModel(harness, s, model));
  return [...serving].sort((a, b) => (a.kind === "subscription" ? 0 : 1) - (b.kind === "subscription" ? 0 : 1) || (a.fallbackRank ?? 99) - (b.fallbackRank ?? 99) || a.name.localeCompare(b.name))[0] ?? null;
}

/** Every run whose recorded source can't serve its model, with the source it should be on (or null when none can). */
export async function findMisBookedRuns(db: Db): Promise<{ rows: MovedRun[]; stranded: MovedRun[] }> {
  const sources = await db.select().from(fundingSources);
  const byId = new Map(sources.map((s) => [s.id, s]));
  // A run's own source, else the source its cost rows were booked to (the served-account fallback). The model is the
  // run's own; the harness is the agent's (a Claude Code agent on an OpenAI model is judged by that harness's rules).
  const rows = await db
    .select({ runId: runs.id, company: companies.name, agent: agents.name, model: runs.model, harness: agents.agentKind, fundingSourceId: runs.fundingSourceId, agentSourceId: agents.fundingSourceId, bookedId: sql<string | null>`(select ${costEvents.fundingSourceId} from ${costEvents} where ${costEvents.runId} = ${runs.id} order by ${costEvents.occurredAt} limit 1)` })
    .from(runs)
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoin(companies, eq(companies.id, runs.companyId))
    .where(and(isNotNull(runs.model), sql`coalesce(${runs.fundingSourceId}, (select ${costEvents.fundingSourceId} from ${costEvents} where ${costEvents.runId} = ${runs.id} order by ${costEvents.occurredAt} limit 1)) is not null`));
  const nameOf = (id: string | null | undefined) => (id ? byId.get(id)?.name ?? null : null);
  const moved: MovedRun[] = [];
  const stranded: MovedRun[] = [];
  for (const r of rows) {
    const sourceId = r.fundingSourceId ?? r.bookedId;
    if (!sourceId) continue;
    const from = byId.get(sourceId);
    const model = r.model ?? "";
    const harness = r.harness ?? "";
    if (!from || !model) continue;
    if (sourceServesModel(harness, from, model)) continue;
    const to = bestServingSource(harness, model, sources);
    // Why the run sits on `from`: its own row names it, so it was the account the scheduler started it on — the
    // agent's own "Paid from", or another account the ordered switch moved it to (same ranked Claude pool, a
    // different account). When only a cost row books it, that was the fallback. Generic: names come from the rows.
    const switched = from.fallbackRank != null && r.agentSourceId != null && r.agentSourceId !== sourceId && byId.get(r.agentSourceId)?.fallbackRank != null;
    const why = r.fundingSourceId
      ? switched
        ? `the ordered Claude-account switch moved it from ${nameOf(r.agentSourceId) ?? "the agent's account"} to ${from.name}`
        : r.agentSourceId === sourceId
          ? `the agent's own "Paid from" was ${from.name}`
          : `the run was started on ${from.name}`
      : `only a cost booking named ${from.name}`;
    const entry: MovedRun = { runId: r.runId, company: r.company, agent: r.agent, model, harness: r.harness, fromSource: from.name, toSource: to?.name ?? "(none)", agentSource: nameOf(r.agentSourceId), why };
    if (to) moved.push(entry);
    else stranded.push(entry);
  }
  return { rows: moved, stranded };
}

/** The number of runs recorded on each source right now (for the before/after line), by the same "own source, else first booking" rule. */
async function sourceCounts(db: Db): Promise<Record<string, number>> {
  const sources = await db.select().from(fundingSources);
  const runRows = await db.select({ id: runs.id, sourceId: runs.fundingSourceId }).from(runs);
  // The first booking of each run with no source of its own (oldest cost row wins, as servedAccount does).
  const booked = await db.select({ runId: costEvents.runId, sourceId: costEvents.fundingSourceId }).from(costEvents).orderBy(costEvents.occurredAt);
  const firstBooking = new Map<string, string>(); // not state: a local built and returned within this call
  for (const b of booked) if (b.runId && !firstBooking.has(b.runId)) firstBooking.set(b.runId, b.sourceId);
  const out: Record<string, number> = {};
  for (const s of sources) out[s.name] = 0;
  for (const r of runRows) {
    const id = r.sourceId ?? firstBooking.get(r.id);
    const s = id ? sources.find((x) => x.id === id) : undefined;
    if (s) out[s.name] = (out[s.name] ?? 0) + 1;
  }
  return out;
}

/**
 * Moves the mis-booked runs (dry run by default when `apply` is false) and returns what it found and did. Both the
 * run's own source and every cost row of the run go to the serving source, so the run leaves the wrong card and
 * counts on the right one.
 */
export async function repairRunSources(db: Db, opts: { apply?: boolean } = {}): Promise<RepairReport> {
  const sources = await db.select().from(fundingSources);
  const byName = new Map(sources.map((s) => [s.name, s]));
  const { rows, stranded } = await findMisBookedRuns(db);
  const before = await sourceCounts(db);
  if (!opts.apply || !rows.length) return { moved: rows, stranded, before, after: before };
  for (const run of rows) {
    const to = byName.get(run.toSource);
    if (!to || !run.runId) continue;
    await db.update(runs).set({ fundingSourceId: to.id }).where(eq(runs.id, run.runId));
    await db.update(costEvents).set({ fundingSourceId: to.id }).where(eq(costEvents.runId, run.runId));
  }
  const after = await sourceCounts(db);
  return { moved: rows, stranded, before, after };
}

/**
 * The one-time pass at start (like repriceUnpricedRunsOnce): applies the repair once, guarded by a setting so it
 * never runs twice; a failure leaves the guard unset and is retried on the next start. Never throws.
 */
export async function repairRunSourcesOnce(db: Db, log: (message: string) => void = (m) => console.warn(m)): Promise<{ applied: boolean; moved: number }> {
  try {
    const [done] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, RUN_SOURCE_REPAIR_DONE));
    if (done) return { applied: false, moved: 0 };
    const report = await repairRunSources(db, { apply: true });
    // The whole report is kept on the guard row, so the owner's list of which runs moved (company, agent, model, from → to) survives.
    await db.insert(settings).values({ key: RUN_SOURCE_REPAIR_DONE, value: { at: new Date().toISOString(), moved: report.moved.length, stranded: report.stranded.length, runs: report.moved, left: report.stranded, before: report.before, after: report.after } }).onConflictDoNothing();
    if (report.moved.length || report.stranded.length) {
      log(`run-source repair (BOS-3609): moved ${report.moved.length} run${report.moved.length === 1 ? "" : "s"} to the source that served the model${report.stranded.length ? `, ${report.stranded.length} left with no source that serves the model` : ""}.`);
      for (const r of report.moved) log(`  moved ${r.runId ?? "(no run)"}: ${r.company ?? "?"} / ${r.agent ?? "?"} / ${r.model ?? "?"} (${r.harness ?? "?"}): ${r.fromSource} → ${r.toSource} (${r.why})`);
      for (const r of report.stranded) log(`  left ${r.runId ?? "(no run)"}: ${r.company ?? "?"} / ${r.agent ?? "?"} / ${r.model ?? "?"} (${r.harness ?? "?"}): ${r.fromSource} → no source serves this model (${r.why})`);
    }
    return { applied: true, moved: report.moved.length };
  } catch (err) {
    log(`run-source repair (BOS-3609) failed, will try again on the next start: ${err instanceof Error ? err.message : String(err)}`);
    return { applied: false, moved: 0 };
  }
}
