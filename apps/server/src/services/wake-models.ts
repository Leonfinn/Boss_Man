// BOS-3726: a model per wake kind, so a wake that only looks and routes (reads state, replies, nudges, moves a
// ticket) can run on a cheaper model than the agent's own. The default is empty: every kind runs on the agent's own
// model, so nothing changes until the owner sets a kind in Settings (the only routes are the owner's).
//
// The scheduler asks wakeModelFor() when it queues a run. It returns nothing (the agent's own model) unless:
//   - the company set a model for this wake's reason,
//   - the agent's harness can run it (a Claude Code agent can't run a DeepSeek model, and so on),
//   - a funding source still exists that pays for the model, and
//   - the last run on this ticket by this agent, if it was stepped down, did not do real work, did not end in a model
//     failure, and has a reading (changedAnything null is treated as unknown, so the agent's own model is used);
//   - the agent's last stepped-down run on this model did not fail with a real model error in the pause window
//     (passing and account errors do not count; a failure pauses the choice for a set time unless the choice was saved
//     again after it).
//
// The scheduler then checks the step's own funding source against every account hold before the run starts; if that
// account is held it falls back to the agent's own model and account (scheduler.ts chooseFunding()).
//
// The setting is stored in the shared settings table under wake_model:<companyId>, the same way agent_approvals is
// kept (agents.ts). BOS-3538 (a per-kind on/off/step-down for work outside tickets) reads the same per-kind row.
import { eq, inArray, sql } from "drizzle-orm";
import { fitsFundingSources, harnessProviderProblem, modelFitProblem, modelProvider, sourceServesModel, type FundingFit } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { fundingSources, settings } from "../db/schema.js";
import { accountsFor, usedUpView } from "./account-used-up.js";
import { classifyRunError } from "./run-error-retry.js";
import { CHECK_MIN_RUNS, CHECK_SHARE, wakeSummary } from "./run-wakes.js";
import { WAKE_CLASS, WAKE_REASON_ALIASES } from "./wake-classes.js";

/** BOS-3726 round 4: how long a non-passing, non-account model error pauses the choice for that agent. */
export const STEP_MODEL_PAUSE_MS = 24 * 60 * 60 * 1000;

/** A model chosen for one wake kind: what to run, who pays, the provider, and when the owner last saved it. */
export type WakeModelChoice = { model: string; provider: string; fundingSourceId: string; savedAt?: string };

/** The per-company map: wake kind (reason) → the model to run that kind on. An absent kind runs on the agent's own model. */
export type WakeModelSetting = Record<string, WakeModelChoice>;

const keyOf = (companyId: string) => `wake_model:${companyId}`;

/** The reasons a wake can have, in the order the setting lists them (waiting, scheduled, agent; then by name). */
export const WAKE_REASONS: readonly string[] = Object.keys(WAKE_CLASS).filter((r) => !(r in WAKE_REASON_ALIASES));

function parseSetting(value: unknown): WakeModelSetting {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: WakeModelSetting = {};
  for (const [storedKind, choice] of Object.entries(value as Record<string, unknown>)) {
    const kind = WAKE_REASON_ALIASES[storedKind] ?? storedKind;
    if (!WAKE_CLASS[kind]) continue;
    const c = choice as Partial<WakeModelChoice> | null;
    if (c && typeof c.model === "string" && c.model.trim() && typeof c.provider === "string" && typeof c.fundingSourceId === "string" && c.fundingSourceId.trim()) {
      out[kind] = { model: c.model, provider: c.provider, fundingSourceId: c.fundingSourceId, ...(typeof c.savedAt === "string" ? { savedAt: c.savedAt } : {}) };
    }
  }
  return out;
}

/** The saved setting for a company: an empty map when none, or when the saved value is malformed. */
export async function readWakeModelSetting(db: Db, companyId: string): Promise<WakeModelSetting> {
  const [row] = await db.select().from(settings).where(eq(settings.key, keyOf(companyId)));
  return parseSetting(row?.value);
}

/**
 * Every company's saved setting in one read, for a scheduler pass (BOS-3726 round 3): a pass reads settings once for
 * all its companies instead of once per waiting wake. Companies with no row map to an empty setting.
 */
export async function readWakeModelSettings(db: Db, companyIds: string[]): Promise<Map<string, WakeModelSetting>> {
  const out = new Map<string, WakeModelSetting>(companyIds.map((id) => [id, {}]));
  if (!companyIds.length) return out;
  const rows = await db.select().from(settings).where(inArray(settings.key, companyIds.map(keyOf)));
  for (const row of rows) {
    const companyId = row.key.slice(keyOf("").length);
    if (out.has(companyId)) out.set(companyId, parseSetting(row.value));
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
export async function writeWakeModelKind(db: Db, companyId: string, storedKind: string, choice: WakeModelChoice | null): Promise<WakeModelSetting> {
  const kind = WAKE_REASON_ALIASES[storedKind] ?? storedKind;
  if (!WAKE_CLASS[kind]) throw new WakeModelError(`There's no wake kind called ${storedKind}.`);
  // Saving again stamps the choice, so a failure older than this save no longer pauses it and the next wake tries it.
  const stored = choice ? { model: choice.model, provider: choice.provider, fundingSourceId: choice.fundingSourceId, savedAt: new Date().toISOString() } : null;
  // Merge the one kind into the stored map in the database, not read-modify-write in memory: two saves of different
  // kinds at once must not lose one another.
  const current = sql`(case when jsonb_typeof(${settings.value}) = 'object' then ${settings.value} else '{}'::jsonb end)`;
  const value = stored ? sql`${current} || ${JSON.stringify({ [kind]: stored })}::jsonb` : sql`${current} - ${kind}`;
  await db
    .insert(settings)
    .values({ key: keyOf(companyId), value: stored ? { [kind]: stored } : {} })
    .onConflictDoUpdate({ target: settings.key, set: { value } });
  return readWakeModelSetting(db, companyId);
}

type SourceInfo = { id: string; provider: string };

/** One ended run's fields the step-back rules need. */
export type WakeModelTicketRun = { steppedDown: boolean; changedAnything: boolean | null; outcome: string | null };

/** One stepped-down run's ending, for the temporary model-failure pause. */
export type StepModelRun = { outcome: string | null; endedAt: Date };

/** Everything a pass needs to judge the wake model for its wakes, read once per pass (BOS-3726 round 3). */
export type WakeModelPass = {
  settings: Map<string, WakeModelSetting>;
  sources: Map<string, SourceInfo>;
  /** Latest ended run by an agent on a ticket, keyed by `${agentId}|${ticketId}`. */
  lastOnTicket: Map<string, WakeModelTicketRun>;
  /** Each agent's latest stepped-down run on a model, keyed by `${agentId}|${model}`. */
  lastSteppedDown: Map<string, StepModelRun>;
  /** The pass's clock, so pause windows are judged once for every wake in the pass. */
  now: Date;
};

const ticketRunKey = (agentId: string, ticketId: string) => `${agentId}|${ticketId}`;
const modelRunKey = (agentId: string, model: string) => `${agentId}|${model}`;
const rowsOf = <T>(r: unknown): T[] => (Array.isArray(r) ? (r as T[]) : ((r as { rows?: T[] }).rows ?? []));

/** Only a real model error counts against a cheap model; errors that pass by themselves or account limits do not. */
function countsAgainstModel(outcome: string | null | undefined): boolean {
  if (!outcome || !/^error:/i.test(outcome)) return false;
  return classifyRunError(outcome) === "other";
}

/** When a failed stepped-down run pauses the choice for its agent, or null when it does not. */
function pauseUntil(run: StepModelRun, choice: WakeModelChoice): Date | null {
  if (!countsAgainstModel(run.outcome)) return null;
  const ended = run.endedAt.getTime();
  if (!Number.isFinite(ended)) return null;
  const saved = choice.savedAt ? Date.parse(choice.savedAt) : 0;
  // Saving the choice again clears earlier failures so the next wake tries it straight away.
  if (Number.isFinite(saved) && ended <= saved) return null;
  return new Date(ended + STEP_MODEL_PAUSE_MS);
}

/** A time in UTC that reads the same everywhere in the panel ("2026-12-26 14:30 UTC"). */
function utcTime(d: Date): string {
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The funding sources the saved choices name, in one read. */
export async function loadWakeModelSources(db: Db, settings: Map<string, WakeModelSetting>): Promise<Map<string, SourceInfo>> {
  const ids = [...new Set([...settings.values()].flatMap((s) => Object.values(s).map((c) => c.fundingSourceId)))];
  if (!ids.length) return new Map();
  const rows = await db.select({ id: fundingSources.id, provider: fundingSources.provider }).from(fundingSources).where(inArray(fundingSources.id, ids));
  return new Map(rows.map((r) => [r.id, r]));
}

/** Latest ended run per ticket and latest stepped-down run per agent/model, in two batched reads. */
export async function loadWakeModelRunState(
  db: Db,
  ticketPairs: Array<{ agentId: string; ticketId: string }>,
  agentModels: Array<{ agentId: string; model: string }>,
): Promise<Pick<WakeModelPass, "lastOnTicket" | "lastSteppedDown">> {
  const lastOnTicket = new Map<string, WakeModelTicketRun>(); // not state: local to this call
  const lastSteppedDown = new Map<string, StepModelRun>(); // not state: local to this call
  const tickets = [...new Map(ticketPairs.map((p) => [ticketRunKey(p.agentId, p.ticketId), p])).values()];
  if (tickets.length) {
    const rows = rowsOf<{ agentId: string; ticketId: string; steppedDown: boolean; changedAnything: boolean | null; outcome: string | null }>(
      await db.execute(sql`
        select distinct on (agent_id, ticket_id) agent_id as "agentId", ticket_id as "ticketId",
          stepped_down as "steppedDown", changed_anything as "changedAnything", outcome
        from runs
        where ended_at is not null
          and (agent_id, ticket_id) in (${sql.join(tickets.map((p) => sql`(${p.agentId}::uuid, ${p.ticketId}::uuid)`), sql`, `)})
        order by agent_id, ticket_id, ended_at desc
      `),
    );
    for (const r of rows) lastOnTicket.set(ticketRunKey(r.agentId, r.ticketId), { steppedDown: r.steppedDown, changedAnything: r.changedAnything, outcome: r.outcome });
  }
  const models = [...new Map(agentModels.map((p) => [modelRunKey(p.agentId, p.model), p])).values()];
  if (models.length) {
    const rows = rowsOf<{ agentId: string; model: string; outcome: string | null; endedAt: Date | string }>(
      await db.execute(sql`
        select distinct on (agent_id, step_model) agent_id as "agentId", step_model as "model", outcome, ended_at as "endedAt"
        from runs
        where stepped_down = true and ended_at is not null and step_model is not null
          and (agent_id, step_model) in (${sql.join(models.map((p) => sql`(${p.agentId}::uuid, ${p.model})`), sql`, `)})
        order by agent_id, step_model, ended_at desc
      `),
    );
    for (const r of rows) lastSteppedDown.set(modelRunKey(r.agentId, r.model), { outcome: r.outcome, endedAt: new Date(r.endedAt) });
  }
  return { lastOnTicket, lastSteppedDown };
}

/** Whether the agent's harness and the saved funding source still fit this choice. */
export function wakeModelApplies(agentKind: string, choice: WakeModelChoice, sources: Map<string, SourceInfo>): boolean {
  if (harnessProviderProblem(agentKind, choice.provider) || modelFitProblem(agentKind, choice.provider, choice.model)) return false;
  const owner = modelProvider(choice.model);
  if (owner && owner !== choice.provider) return false;
  const source = sources.get(choice.fundingSourceId);
  return !!source && source.provider === choice.provider && sourceServesModel(agentKind, source, choice.model);
}

/**
 * The model to queue this wake's run on, or null for the agent's own model (the default), from a pass's preloaded
 * context. A choice is refused when the harness or source doesn't fit, when the agent's last stepped-down run on this
 * model failed with a real model error inside the pause window (any wake, ticket or not), or when its last
 * stepped-down run on this ticket did real work, ended in a real model error, or has no reading yet.
 */
export function wakeModelChoiceFor(
  pass: WakeModelPass,
  wake: { reason: string; ticketId: string | null },
  agent: { id: string; companyId: string; agentKind: string },
): WakeModelChoice | null {
  const chosen = pass.settings.get(agent.companyId)?.[wake.reason];
  if (!chosen || !wakeModelApplies(agent.agentKind, chosen, pass.sources)) return null;
  const failed = pass.lastSteppedDown.get(modelRunKey(agent.id, chosen.model));
  if (failed && (pauseUntil(failed, chosen)?.getTime() ?? 0) > pass.now.getTime()) return null;
  if (wake.ticketId) {
    const last = pass.lastOnTicket.get(ticketRunKey(agent.id, wake.ticketId));
    if (last?.steppedDown && (last.changedAnything !== false || countsAgainstModel(last.outcome))) return null;
  }
  return chosen;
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
  /** Which agents the choice is temporarily paused for after a model error, and until when; null when none. */
  choicePaused?: string | null;
};

/** Why a saved choice would not be applied, and which agents it is paused for, in plain words. */
async function choiceStatusFor(
  db: Db,
  companyId: string,
  choice: WakeModelChoice,
  harnesses: string[],
  now: Date,
): Promise<{ choiceProblem: string | null; choicePaused: string | null }> {
  const owner = modelProvider(choice.model);
  if (owner && owner !== choice.provider) return { choiceProblem: "its provider does not serve this model", choicePaused: null };
  const [source] = await db.select().from(fundingSources).where(eq(fundingSources.id, choice.fundingSourceId));
  if (!source) return { choiceProblem: "its funding source was removed", choicePaused: null };
  if (source.provider !== choice.provider) return { choiceProblem: "its funding source no longer matches this model's provider", choicePaused: null };
  const kinds = harnesses.length ? harnesses : ["claude", "codex", "opencode"];
  if (!kinds.some((h) => harnessProviderProblem(h, choice.provider) === null && modelFitProblem(h, choice.provider, choice.model) === null)) return { choiceProblem: "no agent's harness in this company can run it", choicePaused: null };
  const accounts = await accountsFor(db, source);
  if (accounts.length && accounts.every((a) => usedUpView(a, now).state === "held")) return { choiceProblem: `its funding source (${source.name}) is used up`, choicePaused: null };
  // A model error pauses the choice for that agent only, for a set time (wakeModelChoiceFor). Name the agents and
  // when each is tried again, so the panel is true when other agents still use the choice.
  const latest = rowsOf<{ name: string; outcome: string | null; endedAt: Date | string }>(
    await db.execute(sql`
      select distinct on (r.agent_id) a.name as name, r.outcome, r.ended_at as "endedAt"
      from runs r
      join agents a on a.id = r.agent_id
      where r.company_id = ${companyId}::uuid and r.step_model = ${choice.model}
        and r.stepped_down = true and r.ended_at is not null and a.retired_at is null
      order by r.agent_id, r.ended_at desc
    `),
  );
  const paused = latest
    .map((r) => ({ name: r.name, until: pauseUntil({ outcome: r.outcome, endedAt: new Date(r.endedAt) }, choice) }))
    .filter((p): p is { name: string; until: Date } => !!p.until && p.until.getTime() > now.getTime())
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!paused.length) return { choiceProblem: null, choicePaused: null };
  const who = paused.length === 1 ? `for ${paused[0]!.name}` : `for ${paused.length} agents (${paused.map((p) => `${p.name} until ${utcTime(p.until)}`).join("; ")})`;
  const until = paused.length === 1 ? ` until ${utcTime(paused[0]!.until)}` : "";
  return { choiceProblem: null, choicePaused: `paused ${who}${until} after the last stepped-down run on this model failed` };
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
      const status = choice ? await choiceStatusFor(db, companyId, choice, harnesses, to) : { choiceProblem: null, choicePaused: null };
      return {
        reason,
        choice,
        runs: a?.runs ?? 0,
        lookOnly: a?.lookOnly ?? 0,
        lookOnlyShare: share,
        costMicros: a?.costMicros ?? 0,
        looksLikeLookOnly: !!a && a.read >= CHECK_MIN_RUNS && share !== null && share >= CHECK_SHARE,
        choiceProblem: status.choiceProblem,
        choicePaused: status.choicePaused,
      };
    }),
  );
  // Busiest and most expensive first (the kinds worth stepping down), then the rest by name.
  return rows.sort((a, b) => b.runs - a.runs || b.costMicros - a.costMicros || a.reason.localeCompare(b.reason));
}
