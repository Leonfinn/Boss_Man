// BOS-3726: a model per wake kind, so a wake that only looks and routes (reads state, replies, nudges, moves a
// ticket) can run on a cheaper model than the agent's own. The default is empty: every kind runs on the agent's own
// model, so nothing changes until the owner sets a kind in Settings (the only routes are the owner's).
//
// The scheduler asks wakeModelFor() when it queues a run. It returns nothing (the agent's own model) unless:
//   - the company set a model for this wake's reason,
//   - the agent's harness can run it (a Claude Code agent can't run a DeepSeek model, and so on),
//   - a funding source still exists that pays for the model, and
//   - the last run on this ticket by this agent, if it was stepped down, did not do real work, did not end in an error,
//     and has a reading (changedAnything null is treated as unknown, so the agent's own model is used).
//
// The scheduler then checks the step's own funding source against every account hold before the run starts; if that
// account is held it falls back to the agent's own model and account (scheduler.ts chooseFunding()).
//
// The setting is stored in the shared settings table under wake_model:<companyId>, the same way agent_approvals is
// kept (agents.ts). BOS-3538 (a per-kind on/off/step-down for work outside tickets) reads the same per-kind row.
import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { fitsFundingSources, harnessProviderProblem, modelFitProblem, modelProvider, sourceServesModel, type FundingFit } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { fundingSources, runs, settings } from "../db/schema.js";
import { accountsFor, usedUpView } from "./account-used-up.js";
import { CHECK_MIN_RUNS, CHECK_SHARE, wakeSummary } from "./run-wakes.js";
import { WAKE_CLASS } from "./wake-classes.js";

/** A model chosen for one wake kind: what to run, who pays, and the provider, so the harness fit can be judged. */
export type WakeModelChoice = { model: string; provider: string; fundingSourceId: string };

/** The per-company map: wake kind (reason) → the model to run that kind on. An absent kind runs on the agent's own model. */
export type WakeModelSetting = Record<string, WakeModelChoice>;

const keyOf = (companyId: string) => `wake_model:${companyId}`;

/** The reasons a wake can have, in the order the setting lists them (waiting, scheduled, agent; then by name). */
export const WAKE_REASONS: readonly string[] = Object.keys(WAKE_CLASS);

/** The saved setting for a company: an empty map when none, or when the saved value is malformed. */
export async function readWakeModelSetting(db: Db, companyId: string): Promise<WakeModelSetting> {
  const [row] = await db.select().from(settings).where(eq(settings.key, keyOf(companyId)));
  const value = row?.value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: WakeModelSetting = {};
  for (const [kind, choice] of Object.entries(value as Record<string, unknown>)) {
    if (!WAKE_CLASS[kind]) continue;
    const c = choice as Partial<WakeModelChoice> | null;
    if (c && typeof c.model === "string" && c.model.trim() && typeof c.provider === "string" && typeof c.fundingSourceId === "string" && c.fundingSourceId.trim()) {
      out[kind] = { model: c.model, provider: c.provider, fundingSourceId: c.fundingSourceId };
    }
  }
  return out;
}

/**
 * Checks a chosen model the way the runner would use it: it must be one a funding source the company has can pay for
 * (the same fitsFundingSources rule model_options and validateModelConfig use, BOS-3335/BOS-477), on a harness that can
 * run it. Returns the funding source to pay from, or a plain refusal. `catalog` is the runner/API model lists, when the
 * caller has them (the route passes model_options'); without them a source is judged by its provider, as model_options does.
 */
export async function checkWakeModel(
  db: Db,
  harnesses: string[],
  input: { model?: string | null; provider?: string | null; fundingSourceId?: string | null },
  catalog?: { runner?: Record<string, unknown>; api: { fundingSourceId: string; models: { value: string }[] }[] } | null,
): Promise<{ model: string; provider: string; fundingSourceId: string }> {
  const model = input.model?.trim() ?? "";
  const provider = input.provider?.trim() ?? "";
  const fundingSourceId = input.fundingSourceId?.trim() ?? "";
  if (!model) throw new WakeModelError("Choose a model for this wake kind.");
  if (!provider) throw new WakeModelError("Choose the provider for this model (it is what can pay for it).");
  if (!fundingSourceId) throw new WakeModelError("Choose what pays for this model (a funding source).");
  const [source] = await db.select().from(fundingSources).where(eq(fundingSources.id, fundingSourceId));
  if (!source) throw new WakeModelError("No funding source with that ID.");
  if (source.provider !== provider) throw new WakeModelError(`${source.name} pays with a different provider than ${provider}. Pick the source whose provider matches.`);
  // The source must actually be able to pay (its key lists it, or its provider serves it by name).
  const listed = catalog?.api.find((a) => a.fundingSourceId === fundingSourceId)?.models.map((m) => m.value) ?? [];
  const fit: FundingFit = { id: source.id, name: source.name, kind: source.kind, provider: source.provider, fallbackRank: source.fallbackRank, ...(source.kind === "subscription" ? { accountsForModels: true } : {}), ...(listed.length ? { models: listed } : {}) };
  // The model must fit at least one harness the company's agents run on (a Claude Code agent can't run an Ollama model,
  // and so on); the scheduler only applies it to an agent whose harness it fits. A company with no agent yet checks all.
  const kinds = harnesses.length ? [...new Set(harnesses)] : ["claude", "codex", "opencode"];
  const fits = kinds.filter((h) => harnessProviderProblem(h, provider) === null && modelFitProblem(h, provider, model) === null && fitsFundingSources(h, model, [fit], fundingSourceId).length > 0);
  if (!fits.length) {
    const misfit = modelFitProblem(kinds[0]!, provider, model);
    throw new WakeModelError(misfit ?? `No funding source you have can pay for ${model}. Add one in Settings → Funding, or pick another model.`);
  }
  return { model, provider, fundingSourceId };
}

/** The thrown refusal for a bad wake-model choice; the route turns it into a 422. */
export class WakeModelError extends Error {}

/** Saves one wake kind's model (or clears it, when choice is null) for a company. Returns the new setting. */
export async function writeWakeModelKind(db: Db, companyId: string, kind: string, choice: WakeModelChoice | null): Promise<WakeModelSetting> {
  if (!WAKE_CLASS[kind]) throw new WakeModelError(`There's no wake kind called ${kind}.`);
  // Merge the one kind into the stored map in the database, not read-modify-write in memory: two saves of different
  // kinds at once must not lose one another.
  const current = sql`(case when jsonb_typeof(${settings.value}) = 'object' then ${settings.value} else '{}'::jsonb end)`;
  const value = choice ? sql`${current} || ${JSON.stringify({ [kind]: choice })}::jsonb` : sql`${current} - ${kind}`;
  await db
    .insert(settings)
    .values({ key: keyOf(companyId), value: choice ? { [kind]: choice } : {} })
    .onConflictDoUpdate({ target: settings.key, set: { value } });
  return readWakeModelSetting(db, companyId);
}

/**
 * The model to queue this wake's run on, or null for the agent's own model (the default). See the file header for the
 * three conditions. Pure database reads, no model call; the scheduler runs it when it queues the run.
 */
export async function wakeModelFor(
  db: Db,
  wake: { reason: string; ticketId: string | null },
  agent: { id: string; companyId: string; agentKind: string },
): Promise<WakeModelChoice | null> {
  const chosen = (await readWakeModelSetting(db, agent.companyId))[wake.reason];
  if (!chosen) return null;
  // The agent's harness must be able to run the model (a Claude Code agent can't run an Ollama model, and so on).
  if (harnessProviderProblem(agent.agentKind, chosen.provider) || modelFitProblem(agent.agentKind, chosen.provider, chosen.model)) return null;
  // A model that belongs to another provider than the one chosen would need a source the runner doesn't get: only apply
  // a step-down whose source still exists and pays for the model's provider.
  if (!(await sourcePaysForModel(db, agent.agentKind, chosen))) return null;
  // The last run on this ticket by this agent: if that run was stepped down and then did real work, ended in an error,
  // or its reading is not in (unknown), the next run uses the agent's own model, so a look-only run that turned out to
  // need work (or a model that stopped working) never keeps the cheaper model.
  if (wake.ticketId) {
    const [last] = await db
      .select({ steppedDown: runs.steppedDown, changedAnything: runs.changedAnything, outcome: runs.outcome })
      .from(runs)
      .where(and(eq(runs.agentId, agent.id), eq(runs.ticketId, wake.ticketId), isNotNull(runs.endedAt)))
      .orderBy(desc(runs.endedAt))
      .limit(1);
    if (last?.steppedDown && (last.changedAnything !== false || /^error:/i.test(last.outcome ?? ""))) return null;
  }
  return { model: chosen.model, provider: chosen.provider, fundingSourceId: chosen.fundingSourceId };
}

/** Whether the chosen funding source still exists, its provider matches the model's, and the harness can run it there. */
async function sourcePaysForModel(db: Db, agentKind: string, choice: WakeModelChoice): Promise<boolean> {
  const owner = modelProvider(choice.model);
  if (owner && owner !== choice.provider) return false;
  const [source] = await db
    .select({ provider: fundingSources.provider })
    .from(fundingSources)
    .where(eq(fundingSources.id, choice.fundingSourceId));
  if (!source || source.provider !== choice.provider) return false;
  return sourceServesModel(agentKind, source, choice.model);
}

/** One wake kind's row in the setting: what the owner sees, and what the look-only record (BOS-3705/BOS-3441) says. */
export type WakeKindRow = {
  reason: string;
  /** What the company runs this kind on, or null for the agent's own model (the default). */
  choice: WakeModelChoice | null;
  /** Ended runs of this kind in the last 7 days. */
  runs: number;
  /** Runs that changed nothing or only posted a note (a ticket reply or a chat answer): they only looked (BOS-3705). */
  lookOnly: number;
  /** lookOnly over the runs with a reading; null when none has one. The record's own look-only share, so the panel and BOS-3705 agree. */
  lookOnlyShare: number | null;
  /** Cost of this kind's runs in the last 7 days, in millionths of a dollar. */
  costMicros: number;
  /** The design's rule: enough readings, and nearly all only looked, so stepping it down is likely safe. */
  looksLikeLookOnly: boolean;
  /** Why a saved choice is not in use right now (source removed, wrong harness, used up), or null when it applies. */
  choiceProblem: string | null;
};

/** Why a saved choice would not be applied by the scheduler now, in plain words, or null when it still applies. */
async function choiceProblemFor(db: Db, choice: WakeModelChoice, harnesses: string[], now: Date): Promise<string | null> {
  const owner = modelProvider(choice.model);
  if (owner && owner !== choice.provider) return "its provider does not serve this model";
  const [source] = await db.select().from(fundingSources).where(eq(fundingSources.id, choice.fundingSourceId));
  if (!source) return "its funding source was removed";
  if (source.provider !== choice.provider) return "its funding source no longer matches this model's provider";
  const kinds = harnesses.length ? harnesses : ["claude", "codex", "opencode"];
  if (!kinds.some((h) => harnessProviderProblem(h, choice.provider) === null && modelFitProblem(h, choice.provider, choice.model) === null)) return "no agent's harness in this company can run it";
  const accounts = await accountsFor(db, source);
  if (accounts.length && accounts.every((a) => usedUpView(a, now).state === "held")) return `its funding source (${source.name}) is used up`;
  return null;
}

/**
 * The setting as the panel and the CEO read it: every wake kind with its look-only share and cost over the last 7 days,
 * from wakeSummary (BOS-3705's record), and the model the company set for it. Kinds with no runs in the window are still
 * listed (a company can set one before it has history), after the busiest kinds, so the owner sees the whole map.
 */
export async function wakeModelOverview(db: Db, companyId: string, from: Date, to: Date, harnesses: string[] = []): Promise<WakeKindRow[]> {
  const [setting, summary] = await Promise.all([readWakeModelSetting(db, companyId), wakeSummary(db, companyId, from, to)]);
  const agg = new Map<string, { runs: number; lookOnly: number; read: number; costMicros: number }>(); // not state: a local of this function, rebuilt on every call
  for (const line of summary) {
    const a = agg.get(line.reason) ?? { runs: 0, lookOnly: 0, read: 0, costMicros: 0 };
    a.runs += line.runs;
    // The record's look-only runs are those that changed nothing or only posted a note (changedNothing); lookOnly (only a
    // note) is a subset. Use changedNothing so the panel's share is the same number BOS-3705 reports and rules on.
    a.lookOnly += line.changedNothing;
    a.read += line.changed + line.changedNothing;
    a.costMicros += line.costMicros;
    agg.set(line.reason, a);
  }
  const rows = await Promise.all(
    WAKE_REASONS.map(async (reason): Promise<WakeKindRow> => {
      const a = agg.get(reason);
      const share = a && a.read > 0 ? Math.round((a.lookOnly / a.read) * 1000) / 1000 : null;
      const choice = setting[reason] ?? null;
      return {
        reason,
        choice,
        runs: a?.runs ?? 0,
        lookOnly: a?.lookOnly ?? 0,
        lookOnlyShare: share,
        costMicros: a?.costMicros ?? 0,
        looksLikeLookOnly: !!a && a.read >= CHECK_MIN_RUNS && share !== null && share >= CHECK_SHARE,
        choiceProblem: choice ? await choiceProblemFor(db, choice, harnesses, to) : null,
      };
    }),
  );
  // Busiest and most expensive first (the kinds worth stepping down), then the rest by name.
  return rows.sort((a, b) => b.runs - a.runs || b.costMicros - a.costMicros || a.reason.localeCompare(b.reason));
}
