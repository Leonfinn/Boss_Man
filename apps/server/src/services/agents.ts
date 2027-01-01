// The Agents tab (R62): who works for each company, what they cost this month, and every change
// to them, with what it was before so it can be undone.
import { and, desc, eq, gte, inArray, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import { AGENT_TEMPLATES, CEO_TEMPLATE, DAY_NAMES, WORKING_HOURS_REASON, nextWorkingStart, workingHoursProblem, startLabel, FUNDING_PROVIDERS, HARNESSES, INFINITE_MODEL_CHOICE, isClaudeModel, isInfiniteModel, harnessLabel, harnessProviderProblem, modelFitProblem, modelProvider, providerLabel, speakerNameProblem, templateInstructions, fitsFundingSources, fittingSubscriptionFor, formatDate, cleanRecommendedWhy, type FundingFit } from "@boss-man/shared";
import { builtinSkillsForTemplate } from "./builtin-skills.js";
import { readPurpose, togglesOf } from "./purpose.js";
import { SCRUM_MASTER } from "./run-capabilities.js";
import { giveBuiltinsToAgent } from "./skills.js";
import type { Db } from "../db/client.js";
import { agentAvatars, agentChanges, agents, ceoChapters, companies, costEvents, decisions, fundingSources, paAnswers, projects, runs, settings, skills, ticketImages, tickets, wakes } from "../db/schema.js";
import { record as logActivity } from "./activity.js";
import { closeCardBySystem } from "./card-validity.js";
import { cantMoveSql, isWorkingRun, readWipLimits } from "./agent-wip.js";
import { pictureType } from "./company-import.js";
import { shrinkPicture } from "./picture-shrink.js";
import { MODEL_APPROVE, MODEL_EDIT, MODEL_REJECT, NO_RECOMMENDATION, TEAM_HIRE, TEAM_NOT_NOW, type AgentModelConfig, type HireProposal, type TeamHire } from "./decisions.js";
import type { ModelChoice } from "./models.js";
import { getStandingRules, normalizeStandingRules, setStandingRules, standingRulesError, StandingRulesError } from "./standing-rules.js";
import { coverageFromRows, pendingPrices, type PricedCoverage } from "./cost-check.js";
import { servedByKind } from "./served-account.js";
import { usableFundingSources } from "./company-funding.js";

export class AgentError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** BOS-3824: a model-change card raised against a setup the agent no longer has. The message is the plain reason; the answer path closes the card on it. */
export class StaleModelCardError extends AgentError {
  readonly staleCard = true;
  constructor(message: string) {
    super(409, message);
  }
}

/**
 * The one filter for "an agent who still counts as current": not retired (R62). Retiring an agent sets
 * `retiredAt` and `paused`, so a list filtering on `paused` alone leaks the retired ones (BOS-4055).
 * A row-level helper that needs only this rule but no company can still use it; a list of one company's
 * agents goes through currentAgents(companyId) below, so no list can forget the rule.
 */
export const notRetired = (): SQL => isNull(agents.retiredAt);

/**
 * A company's current agents (R62): the rows of its agents that are not retired, in the order the company
 * reads them (the CEO first, then by name). This is the one list every server-side agent list is built from
 * (BOS-4237), so no screen can filter its own way and leak a retired agent.
 */
export async function currentAgents(db: Db, companyId: string): Promise<AgentRow[]> {
  return db
    .select()
    .from(agents)
    .where(and(eq(agents.companyId, companyId), notRetired()))
    .orderBy(sql`(${agents.role} = 'ceo') desc`, agents.name);
}

/** The guard that makes the unpaid-agent backfill run once, however often the server starts (run-source-repair's pattern). */
export const UNPAID_AGENT_BACKFILL_DONE = "agent_unpaid_backfill:bos-3586";

/**
 * BOS-3586: the harness for a built-in agent that starts with no model and no account (the Wiki Maintainer). A blank
 * model is that harness's default, so any subscription that can run it pays for it at no extra cost.
 */
export const WIKI_MAINTAINER_HARNESS = "claude";

/**
 * BOS-3586: links every current agent with no account AND no model (the built-in Wiki Maintainer on a new company, an
 * older Default hire) to a subscription that can run their harness, so their row names the plan instead of "No account
 * to run on yet". It is deliberately narrow. Only a blank model is linked: a blank model is the harness's default, so
 * any subscription that can run the harness pays for it at no extra cost. An agent with a named model is left as it is
 * (the owner chose no saved source could pay it), so a real model is never moved onto an account nobody chose - least of
 * all a pay-as-you-go one (BOS-3335's confirm). `onlyCompanyId` narrows it to one company (a new company, or the
 * company whose plan was just connected). Returns how many agents it linked, or null when linking could not run
 * (a database error), so the one-time start-up pass knows not to mark itself done. Never throws.
 */
export async function linkUnpaidDefaultAgents(db: Db, onlyCompanyId?: string, log: (message: string) => void = (m) => console.warn(m)): Promise<number | null> {
  try {
    const plans = (await db.select().from(fundingSources)).filter((s) => s.kind === "subscription");
    if (!plans.length) return 0;
    const where = and(isNull(agents.retiredAt), isNull(agents.fundingSourceId), sql`coalesce(${agents.model}, '') = ''`, ...(onlyCompanyId ? [eq(agents.companyId, onlyCompanyId)] : []));
    const unpaid = await db.select({ id: agents.id, agentKind: agents.agentKind, companyId: agents.companyId }).from(agents).where(where);
    const usableByCompany = new Map<string, typeof plans>();
    let linked = 0;
    for (const a of unpaid) {
      // BOS-3586 review: judged by each agent's own company, so a company's plan never pays for another company's agents.
      let usable = usableByCompany.get(a.companyId);
      if (!usable) {
        usable = await usableFundingSources(db, a.companyId, plans);
        usableByCompany.set(a.companyId, usable);
      }
      const pick = fittingSubscriptionFor(a.agentKind, usable);
      if (!pick) continue;
      await db.update(agents).set({ fundingSourceId: pick.id }).where(eq(agents.id, a.id));
      linked += 1;
    }
    if (linked) log(`unpaid-agent link (BOS-3586): linked ${linked} default-model agent${linked === 1 ? "" : "s"} with no account to a subscription that can run them.`);
    return linked;
  } catch (err) {
    log(`unpaid-agent link (BOS-3586) failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/**
 * BOS-3586, one-time pass at start (like repairRunSourcesOnce): links the agents hired or set up before this fix to a
 * plan that can run them, using linkUnpaidDefaultAgents. Later companies are linked when they are created, and when a
 * new plan is connected (so a company made before its plan was connected is fixed straight away, without a restart).
 * The pass runs once at start rather than on a read, so the Agents page GET never writes. A failure leaves the guard
 * unset and is retried. Never throws.
 */
export async function linkUnpaidDefaultAgentsOnce(db: Db, log: (message: string) => void = (m) => console.warn(m)): Promise<{ applied: boolean; linked: number }> {
  try {
    const [done] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, UNPAID_AGENT_BACKFILL_DONE));
    if (done) return { applied: false, linked: 0 };
    const linked = await linkUnpaidDefaultAgents(db, undefined, log);
    // A failed link leaves the guard unset, so the pass is tried again on the next start instead of being lost.
    if (linked === null) return { applied: false, linked: 0 };
    await db.insert(settings).values({ key: UNPAID_AGENT_BACKFILL_DONE, value: { at: new Date().toISOString(), linked } }).onConflictDoNothing();
    return { applied: true, linked };
  } catch (err) {
    log(`unpaid-agent backfill (BOS-3586) failed, will try again on the next start: ${err instanceof Error ? err.message : String(err)}`);
    return { applied: false, linked: 0 };
  }
}

type AgentRow = typeof agents.$inferSelect;
export type AgentPatch = Partial<Pick<AgentRow, "name" | "title" | "instructions" | "model" | "thinking" | "fundingSourceId" | "agentKind" | "paused" | "starred" | "workingHours">>;
/** Fields whose changes are kept, and can be undone, under the name the history shows. */
const TRACKED: Array<[keyof AgentPatch, string]> = [
  ["name", "name"],
  ["title", "title"],
  ["instructions", "instructions"],
  ["model", "model"],
  ["thinking", "thinking"],
  ["fundingSourceId", "funding"],
  ["agentKind", "kind"],
  ["paused", "paused"],
  ["workingHours", "working_hours"],
];
/** `funding_linked` is an account Boss Man chose itself (unshared-agents.ts, BOS-4727); undoing it is the owner's own "funding" change. */
const FIELD_COLUMN = { ...Object.fromEntries(TRACKED.map(([col, field]) => [field, col])), funding_linked: "fundingSourceId" } as Record<string, keyof AgentPatch>;
const OPEN = ["backlog", "ready", "in_progress", "blocked", "review"] as const;

/** What the CEO may do to the team without asking the owner (R62). */
export const AGENT_APPROVALS = ["hires", "hires_and_edits", "nothing"] as const;
export type AgentApprovals = (typeof AGENT_APPROVALS)[number];
export const HIRE = "Hire";
export const DONT_HIRE = "Don't hire";
export const APPLY = "Apply the change";
export const KEEP = "Keep them as they are";

/** The name limits the Agents page has always used (BOS-265). */
export const NAME_MAX = 80;
/** A picture copied from a ticket image is capped as an owner's upload is; it is inlined into every run start. */
const AVATAR_MAX_BYTES = 256 * 1024;
const REASON_MAX = 240;

type Notify = (n: { companyId: string; agentId: string | null; level: "note" | "flag"; title: string; body: string | null; link: string }) => Promise<unknown>;
type ModelCatalog = { runner: Record<string, { models: ModelChoice[]; observedAt?: string }>; api: Array<{ fundingSourceId: string; name: string; provider: string; models: ModelChoice[]; error: string | null }>; infinite?: Array<{ fundingSourceId: string; name: string; model: ModelChoice }> };
type FundingRow = typeof fundingSources.$inferSelect;
type Catalog = (companyId: string) => Promise<ModelCatalog>;

const labelConfig = (c: AgentModelConfig) => `Harness: ${harnessLabel(c.harness)} · Provider: ${c.provider ? providerLabel(c.provider) : "not set"} · Model: ${c.model || "default"} · Paid from: ${c.fundingSourceName || (c.fundingSourceId ? c.fundingSourceId : "not set")}`;

/**
 * One plain line saying whether a team plan costs the owner anything extra (BOS-2824): a subscription
 * pays for the time the agents work, and pay-as-you-go sources bill it. A mix says what fits when
 * that is one line; otherwise each hire's own line carries the facts, in "Technical details".
 */
export function teamCostLine(kinds: string[], names: string[]): string {
  if (kinds.length && kinds.every((k) => k === "subscription")) return `On your ${names[0]}: no extra cost`;
  // A source that isn't a subscription bills by how long the agents work (an API key or usage credits).
  const payg = (kind: string) => kind !== "subscription";
  const paygNames = [...new Set(names.filter((_, i) => payg(kinds[i]!)))];
  const subNames = [...new Set(names.filter((_, i) => kinds[i] === "subscription"))];
  if (!subNames.length) return `Pay as you go: you pay for the time they work${paygNames.length === 1 ? `, on ${paygNames[0]}` : ""}`;
  if (!paygNames.length) return `On your ${subNames.join(" and ")}, no extra cost`;
  if (paygNames.length === 1) return `On your ${subNames.join(" and ")}, no extra cost; ${paygNames[0]} is pay as you go, so you pay for the time they work`;
  return `On your ${subNames.join(" and ")}, no extra cost; the rest are pay as you go, so you pay for the time they work`;
}

export function agentsService(db: Db, opts: { now?: () => Date; notify?: Notify; assignPlanned?: (companyId: string, hired: AgentRow, ticketIds: string[]) => Promise<unknown>; catalog?: Catalog; /** BOS-3264: a role was just hired, so its starter regular jobs can be created. A failure here never undoes the hire. */ onHired?: (companyId: string, hired: AgentRow) => Promise<unknown> } = {}) {
  const now = opts.now ?? (() => new Date());
  const notify: Notify = opts.notify ?? (async () => undefined);

  async function agent(id: string) {
    const [a] = await db.select().from(agents).where(eq(agents.id, id));
    if (!a) throw new AgentError(404, "No such agent.");
    return a;
  }

  async function record(a: AgentRow, field: string, before: unknown, after: unknown, byAgentId: string | null) {
    await db.insert(agentChanges).values({ companyId: a.companyId, agentId: a.id, byAgentId, field, before: before ?? null, after: after ?? null });
  }

  /**
   * BOS-3824: why a model-change card no longer applies, in plain words, or null while the agent still runs on the
   * setup the card was raised against. The provider follows the paid-from source, so harness, model and source are the
   * whole comparison. `changedAt` is when the setup last changed (the history says; else now).
   */
  async function staleModelCardReason(a: AgentRow, before: AgentModelConfig | undefined, changedAt?: Date): Promise<string | null> {
    if (!before || (before.harness === a.agentKind && (before.model ?? "") === (a.model ?? "") && (before.fundingSourceId ?? "") === (a.fundingSourceId ?? ""))) return null;
    const [source] = a.fundingSourceId ? await db.select().from(fundingSources).where(eq(fundingSources.id, a.fundingSourceId)) : [];
    const live: AgentModelConfig = { harness: a.agentKind, provider: source?.provider ?? "", model: a.model ?? "", fundingSourceId: a.fundingSourceId ?? "", fundingSourceName: source?.name };
    let at = changedAt;
    if (!at) {
      const [last] = await db.select({ at: agentChanges.createdAt }).from(agentChanges).where(and(eq(agentChanges.agentId, a.id), inArray(agentChanges.field, ["model", "funding", "funding_linked", "kind"]))).orderBy(desc(agentChanges.createdAt)).limit(1);
      at = last?.at ?? now();
    }
    return `${a.name}'s setup was changed to ${labelConfig(live)} on ${formatDate("en-GB", at, { day: "numeric", month: "short" })}; this proposal no longer applies.`;
  }

  /**
   * BOS-3824: closes, by system, every open model-change card for this agent whose "Current" is no longer the agent's
   * live setup (the owner changed it by hand, or another card was applied). The card leaves the owner's list with the
   * reason and the BOS-1691 closed notice, and the CEO may propose afresh. A failure here never fails the save that
   * triggered it: the Approve check in applyModelChange still refuses to write over the owner's change.
   */
  async function closeStaleModelCards(a: AgentRow, changedAt: Date): Promise<void> {
    try {
      const open = await db
        .select({ id: decisions.id, companyId: decisions.companyId, question: decisions.question, context: decisions.context })
        .from(decisions)
        .where(and(eq(decisions.companyId, a.companyId), eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'model_change'`, sql`${decisions.context}->>'agentId' = ${a.id}`));
      for (const d of open) {
        const reason = await staleModelCardReason(a, (d.context as { before?: AgentModelConfig }).before, changedAt);
        if (!reason) continue;
        await closeCardBySystem(db, d, reason, {
          now,
          notify: (n) => notify({ companyId: n.companyId ?? a.companyId, agentId: null, level: n.level === "note" ? "note" : "flag", title: n.title, body: n.body ?? null, link: n.link }),
        });
      }
    } catch {
      // The save went through; the Approve-time check is the backstop.
    }
  }

  /** Refuses a skill or pack the library doesn't have, so a hire never names one that can't be given. A template's own default skills are allowed even before the library has them (they are seeded on give, BOS-2631). */
  async function checkSkills(companyId: string, names: string[], defaults: string[] = []) {
    for (const name of names) {
      if (defaults.includes(name)) continue;
      const [hit] = await db.select({ id: skills.id }).from(skills).where(and(eq(skills.companyId, companyId), or(eq(skills.name, name), eq(skills.pack, name)))).limit(1);
      if (!hit) throw new AgentError(422, `There's no skill or pack called ${name} in the library.`);
    }
  }

  /**
   * The instructions a new hire starts with (BOS-3259). Nothing given, or the template's own text unchanged (the Hire
   * form sends it back as it was), means the template, plus its code lines when the company's code rules are on;
   * text someone tailored is kept exactly. Only new hires read this: an agent already hired is never edited.
   */
  async function hireInstructions(companyId: string, tpl: { instructions: string; codeLines?: string[] } | undefined, given: string | null | undefined): Promise<string | null> {
    if (!tpl) return given ?? null;
    if (given !== undefined && given !== null && given.trim() !== tpl.instructions.trim()) return given;
    if (given === null) return null;
    return templateInstructions(tpl, togglesOf((await readPurpose(db, companyId))?.toggles));
  }

  async function approvals(companyId: string): Promise<AgentApprovals> {
    const [row] = await db.select().from(settings).where(eq(settings.key, `agent_approvals:${companyId}`));
    return AGENT_APPROVALS.includes(row?.value as AgentApprovals) ? (row!.value as AgentApprovals) : "hires";
  }

  /** BOS-3586 review: a direct save may name only a funding source this company can use, never another company's. */
  async function assertUsableFundingSource(companyId: string, fundingSourceId: string, rows?: FundingRow[]): Promise<void> {
    const usable = await usableFundingSources(db, companyId, rows);
    if (!usable.some((s) => s.id === fundingSourceId))
      throw new AgentError(422, "This company can't use that funding source. Choose an account this company can use, or add one in Settings → Funding.");
  }

  /**
   * The funding sources that can pay for a model, in the order the owner would pick them (BOS-3335): the
   * shared fitsFundingSources rule, fed with what the server knows. The current source comes first when it
   * fits. `currentId` may be null; `rows` may be given when the caller already read them.
   */
  async function fittingSources(companyId: string, harness: string, model: string, currentId: string | null, rows?: FundingRow[]): Promise<FundingFit[]> {
    // BOS-3586 review: every automatic pick or derivation only considers accounts this company can use.
    const all = await usableFundingSources(db, companyId, rows);
    let catalog: ModelCatalog | null = null;
    try {
      catalog = opts.catalog ? await opts.catalog(companyId) : null;
    } catch {
      // A model list that can't be read only means a source is judged by its provider, not that it can't pay.
      catalog = null;
    }
    const offered = (id: string) => catalog?.api.find((a) => a.fundingSourceId === id)?.models.map((m) => m.value) ?? [];
    const fits: FundingFit[] = all.map((s) => {
      const listed = offered(s.id);
      // The runner's reported list is one account's own; a source that is a subscription is that provider's plan.
      const subscription = s.kind === "subscription";
      return { id: s.id, name: s.name, kind: s.kind, provider: s.provider, fallbackRank: s.fallbackRank, ...(subscription ? { accountsForModels: true } : {}), ...(listed.length ? { models: listed } : {}) };
    });
    return fitsFundingSources(harness, model, fits, currentId);
  }

  /** No source can pay for this model (BOS-3335): one plain refusal that names where to add one, or another model. */
  const noSourceForModel = (model: string, harness: string) => new AgentError(422, `No funding source can pay for ${model.trim() || "this agent's default model"} on ${harnessLabel(harness)}. Add one in Settings → Funding, or pick another model. Call model_options to see the sources and their models.`);

  /**
   * The source to pay from for a whole setup when none can be named: the source of the provider when one fits,
   * else the one that can pay for the model. A Claude model with no Claude account gets a plain refusal that
   * says which provider serves it (BOS-3335), naming Settings → Funding to add one.
   */
  async function pickFundingSource(companyId: string, harness: string, provider: string, model: string): Promise<string> {
    const fits = await fittingSources(companyId, harness, model, null);
    // Nothing can pay for the model: one plain refusal naming Settings → Funding, whichever provider was named.
    if (!fits.length) throw noSourceForModel(model, harness);
    // The provider's own source comes first when it fits, else the first that can pay (a gateway listing the model).
    const fit = fits.find((f) => f.provider === provider) ?? fits[0]!;
    return fit.id;
  }

  /**
   * The source to pay an agent from when the owner (or the CEO) didn't name one, or named one that can't
   * pay for the model (BOS-3335): the current source when it fits the provider, else a source that fits the
   * model, else a source of the provider. Refuses plainly when nothing fits.
   */
  async function deriveFundingSource(companyId: string, harness: string, provider: string, model: string, currentId: string | null): Promise<string> {
    const all = await usableFundingSources(db, companyId);
    const byProvider = all.filter((s) => s.provider === provider);
    const current = currentId ? all.find((s) => s.id === currentId) : undefined;
    const fits = await fittingSources(companyId, harness, model, currentId, all);
    if (!modelFitProblem(harness, provider, model)) {
      // The model is the provider's kind: keep the current source when it is of that provider and fits, else the first fit of that provider.
      if (current && current.provider === provider && fits.some((f) => f.id === currentId)) return current.id;
      const fit = fits.find((f) => f.provider === provider);
      if (fit) return fit.id;
    }
    // The provider doesn't serve the model by kind: only a source whose key lists it can pay (a gateway).
    if (fits.length) return fits[0]!.id;
    if (byProvider.length) throw new AgentError(422, `No funding source you have for ${providerLabel(provider)} can pay for ${model}. Add one in Settings → Funding, or pick another model.`);
    throw noSourceForModel(model, harness);
  }

  /**
   * Checks a harness/provider/model/paid-from setup the way the runner would use it. Every field is
   * required, the provider must match its funding source, the harness must support that provider,
   * and a model must be one the harness or the source's key offers (when a list is known).
   */
  async function validateModelConfig(companyId: string, input: { harness?: string; provider?: string; model?: string | null; fundingSourceId?: string | null }): Promise<AgentModelConfig> {
    const harness = input.harness?.trim() ?? "";
    const provider = input.provider?.trim() ?? "";
    let model = input.model?.trim() ?? "";
    const fundingSourceId = input.fundingSourceId?.trim() ?? "";
    if (!harness) throw new AgentError(422, `Choose a harness: ${HARNESSES.map((h) => `${h.label} (${h.value})`).join(", ")}. Call model_options to see the choices.`);
    if (!HARNESSES.some((h) => h.value === harness)) throw new AgentError(422, `There's no harness called ${harness}. Choose one of: ${HARNESSES.map((h) => `${h.label} (${h.value})`).join(", ")}.`);
    if (!provider) throw new AgentError(422, `Choose a provider: ${FUNDING_PROVIDERS.map(providerLabel).join(", ")}. Call model_options to see the choices.`);
    if (!FUNDING_PROVIDERS.includes(provider as (typeof FUNDING_PROVIDERS)[number])) throw new AgentError(422, `There's no provider called ${provider}. Choose one of: ${FUNDING_PROVIDERS.map(providerLabel).join(", ")}.`);
    if (!fundingSourceId) throw new AgentError(422, "Choose what the agent is paid from (a funding source). Call model_options to see them.");
    const [source] = await db.select().from(fundingSources).where(eq(fundingSources.id, fundingSourceId));
    if (!source) throw new AgentError(422, "No funding source with that ID. Call model_options to see them.");
    await assertUsableFundingSource(companyId, source.id);
    if (source.provider !== provider) throw new AgentError(422, `${source.name} pays with ${providerLabel(source.provider)}, not ${providerLabel(provider)}. Pick a funding source whose provider matches.`);
    // The pairs are shared (BOS-3379, BOS-4794): a Google subscription runs only on Antigravity, Antigravity only on
    // it, and a Claude or ChatGPT plan only on the program that can read its sign-in.
    const problem = harnessProviderProblem(harness, provider, source.kind);
    if (problem) throw new AgentError(422, problem);
    // A blank model is the harness's own default (BOS-3586): it is stored blank and runs on whatever model the
    // harness picks, so any source whose provider can run the harness pays for it. The checks below still judge
    // the provider/harness pair, which is the only thing a blank model can get wrong.
    if (model) {
      // A model the account doesn't serve can't run, whatever lists are (or aren't) reported (BOS-477):
      // a DeepSeek model on a Claude account was the card that reached the owner before this check.
      const misfit = modelFitProblem(harness, provider, model);
      if (misfit) throw new AgentError(422, misfit);
      // A model that belongs by name to another provider (an ollama-cloud/… one is Ollama's) is never a gateway's,
      // even when the gateway has no rule of its own: one shared rule for the form, the CEO's tools and the save (BOS-3526).
      const owner = modelProvider(model);
      if (owner && owner !== provider) throw new AgentError(422, `${providerLabel(provider)} can't run ${model}: it is ${providerLabel(owner)}'s model. Pick a ${providerLabel(owner)} source, or a model ${providerLabel(provider)} serves. Call model_options to see the sources and their models.`);
      if (opts.catalog) {
        const catalog = await opts.catalog(companyId);
        const offered = [...(catalog.runner[harness]?.models ?? []), ...(catalog.api.find((a) => a.fundingSourceId === fundingSourceId)?.models ?? [])].filter((m) => m.value !== "default");
        // Infinite mode is always a valid choice for OpenCode on a Synthetic plan (BOS-279), list or no list.
        const infiniteOk = harness === "opencode" && provider === "synthetic" && isInfiniteModel(model);
        const listed = (value: string) => offered.some((m) => m.value === value);
        // An Ollama account is not judged by the runner's list (BOS-3716): that list names only the Ollama Cloud models
        // (`ollama-cloud/…`); a model the account pulled itself (`qwen3:8b`, `ollama/…`) is never in it, and a source with
        // no model list of its own must take a typed ID, as model_options says. Only an `ollama-cloud/…` name is checked.
        // A bare name the list holds as an Ollama Cloud model ("mistral-large-4") is stored under that full name, the one
        // OpenCode runs, so the owner can type what Ollama's own page calls it.
        if (provider === "ollama" && harness === "opencode" && !model.includes("/") && !listed(model) && listed(`ollama-cloud/${model}`)) model = `ollama-cloud/${model}`;
        const ollamaOwn = provider === "ollama" && !model.toLowerCase().startsWith("ollama-cloud/");
        const known = infiniteOk || ollamaOwn || listed(model) || (harness === "claude" && isClaudeModel(model));
        if (offered.length && !known) throw new AgentError(422, `That model (${model}) isn't in the list for ${harnessLabel(harness)} on ${source.name}. Call model_options to see the valid models.`);
      }
    }
    return { harness, provider, model, fundingSourceId, fundingSourceName: source.name };
  }

  /**
   * Synthetic's Infinite mode (BOS-279) for OpenCode: a free, slow model the runner adds the provider for,
   * so it's offered even when the runner's own list (from a stock OpenCode) doesn't have it.
   */
  function offerInfinite(agentKind: string, models: ModelChoice[]) {
    return agentKind === "opencode" && !models.some((m) => isInfiniteModel(m.value)) ? [...models, INFINITE_MODEL_CHOICE] : models;
  }

  /** Said where a source has no model list (BOS-3716): the reason, and the one way forward, a typed model ID. */
  function noListNote(provider: string, why: string) {
    const typed = provider === "ollama" ? `Type the model ID: an Ollama Cloud model as ollama-cloud/<name>, or a model your own Ollama has pulled by its name.` : `Type the full model ID, starting with "synthetic/".`;
    return `No model list for this ${providerLabel(provider)} source: the runner has sent ${why}. Use Refresh models on the Agents page to ask the runner again. ${typed}`;
  }

  /** Valid choices for the CEO, with the same names the Agents page shows, and what each agent runs on now. */
  async function modelOptions(companyId: string) {
    const sources = await db.select().from(fundingSources).orderBy(fundingSources.name);
    const catalog: ModelCatalog = opts.catalog ? await opts.catalog(companyId) : { runner: {}, api: [] };
    // Every live agent's current setup, so moving people off one account is a check per agent, not a guess (BOS-477).
    const live = await currentAgents(db, companyId);
    const fundingRows = await db.select({ id: fundingSources.id, name: fundingSources.name }).from(fundingSources);
    const fundingOf = new Map(fundingRows.map((f) => [f.id, f.name]));
    const rows = live.map((a) => ({ a, funding: a.fundingSourceId ? (fundingOf.get(a.fundingSourceId) ?? null) : null }));
    const current = rows.map(({ a, funding }) => {
      const source = sources.find((s) => s.id === a.fundingSourceId);
      return { id: a.id, name: a.name, role: a.role, harness: a.agentKind, harnessLabel: harnessLabel(a.agentKind), provider: source?.provider ?? null, providerLabel: source?.provider ? providerLabel(source.provider) : "not set", model: a.model, thinking: a.thinking || "default", fundingSourceId: a.fundingSourceId, fundingSourceName: funding ?? null };
    }).sort((x, y) => (x.role === "ceo" ? -1 : y.role === "ceo" ? 1 : x.name.localeCompare(y.name)));
    const apiIds = new Set(catalog.api.map((a) => a.fundingSourceId));
    // A source with no API model list still serves the models its provider owns by name (BOS-3526): an Ollama
    // account serves its Ollama Cloud models from the runner's OpenCode list, so model_options names them. Only
    // providers whose catalogue is decided by name do this; a gateway that serves a mix is judged by its list.
    const byName = sources
      .filter((s) => !apiIds.has(s.id) && (s.provider === "ollama" || s.provider === "synthetic"))
      .map((s) => {
        const models = (catalog.runner.opencode?.models ?? []).filter((m) => m.value !== "default" && !modelFitProblem("opencode", s.provider, m.value));
        // An empty list is said plainly, never an empty answer (BOS-3716): why, and that a typed ID still works.
        return { fundingSourceId: s.id, name: s.name, provider: s.provider, providerLabel: providerLabel(s.provider), models, error: models.length ? null : noListNote(s.provider, catalog.runner.opencode ? "an empty OpenCode list" : "no OpenCode list yet") };
      });
    return {
      current,
      harnesses: HARNESSES.map((h) => ({ value: h.value, label: h.label })),
      providers: FUNDING_PROVIDERS.map((value) => ({ value, label: providerLabel(value) })),
      fundingSources: sources.map((s) => ({ id: s.id, name: s.name, kind: s.kind, provider: s.provider, providerLabel: providerLabel(s.provider) })),
      models: {
        runner: Object.fromEntries(Object.entries(catalog.runner).map(([kind, list]) => [kind, offerInfinite(kind, list.models.filter((m) => m.value !== "default"))])),
        byFundingSource: [...catalog.api.map((a) => ({ fundingSourceId: a.fundingSourceId, name: a.name, provider: a.provider, providerLabel: providerLabel(a.provider), models: a.models, error: a.error })), ...byName],
        // Infinite mode (BOS-279) runs on OpenCode paid from a Synthetic plan, whatever that source's own model list says.
        infinite: sources.filter((s) => s.provider === "synthetic" && s.kind === "subscription").map((s) => ({ fundingSourceId: s.id, name: s.name, model: INFINITE_MODEL_CHOICE })),
      },
      note: "Pick a harness, a provider, a model and a funding source whose provider is the same, and a model the funding source serves (Claude models on a Claude account, OpenAI models on OpenAI, and so on). If a model list is empty, the runner or provider hasn't reported one; a valid model ID can still be used. models.infinite lists Synthetic's Infinite mode for OpenCode (free, slow, background slots; never waits for the quota). `current` lists what every live agent runs on now, including their thinking level (\"default\" when none is set). This is the level that is set. If a model doesn't offer it, the run uses the model's default. Every hire and model change waits for the owner's approval.",
    };
  }

  /** Clears stored sessions that would resume an old harness/provider on the next launch. */
  async function clearResumeSessions(agentId: string) {
    await db.update(ceoChapters).set({ acpSessionId: null }).where(and(eq(ceoChapters.agentId, agentId), isNull(ceoChapters.endedAt)));
    await db.update(wakes).set({ resumeRunId: null }).where(and(eq(wakes.agentId, agentId), inArray(wakes.status, ["queued", "deferred"])));
  }

  return {
    templates: () => ({ templates: AGENT_TEMPLATES, ceo: CEO_TEMPLATE }),

    modelOptions,

    approvals,
    /** Saves the setting and logs it; null when the company doesn't exist (nothing is written). */
    async setApprovals(companyId: string, value: AgentApprovals) {
      const [company] = await db.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId));
      if (!company) return null;
      await db.insert(settings).values({ key: `agent_approvals:${companyId}`, value }).onConflictDoUpdate({ target: settings.key, set: { value } });
      await logActivity(db, { companyId, kind: "settings", summary: `Owner set agent changes to ${value}`, detail: { setting: "agent_approvals", value } });
      return value;
    },

    /**
     * The CEO proposes a hire (BOS-128). Every hire waits for the owner, whatever the "needs
     * approval" setting says, so no model setup ever changes without them. The card carries all
     * four fields; they are validated before it is raised.
     */
    async proposeHire(companyId: string, ceoId: string, p: HireProposal): Promise<{ decisionId: string }> {
      const tpl = p.template ? AGENT_TEMPLATES.find((x) => x.id === p.template) : undefined;
      if (p.template && !tpl) throw new AgentError(422, `There's no template called ${p.template}. Templates: ${AGENT_TEMPLATES.map((x) => x.id).join(", ")}.`);
      // BOS-3335: with no source named, the model picks it, the same way the Agents page does; the card shows the value.
      // BOS-3586: a blank model is the harness's default and picks a source that can run the harness.
      const given = p.fundingSourceId?.trim() ? p : { ...p, fundingSourceId: p.harness && p.provider ? await pickFundingSource(companyId, p.harness, p.provider, p.model ?? "") : p.fundingSourceId };
      const config = await validateModelConfig(companyId, given);
      await checkSkills(companyId, p.skills ?? [], builtinSkillsForTemplate(p.template));
      const job = p.title ?? tpl?.title ?? "agent";
      const instructions = await hireInstructions(companyId, tpl, p.instructions);
      const [d] = await db
        .insert(decisions)
        .values({
          companyId,
          raisedByAgentId: ceoId,
          kind: "approval",
          tier: "owner",
          question: [`The CEO wants to hire ${p.name} as ${job}.`, labelConfig(config), p.skills?.length ? `Skills: ${p.skills.join(", ")}.` : null, p.reason ? `Why: ${p.reason}` : null, instructions ? `Their instructions:\n${instructions.slice(0, 3000)}` : null, "If you want different values, choose Don't hire and ask the CEO to propose it again; you can also change them on the Agents page after hiring."].filter(Boolean).join("\n\n"),
          options: [HIRE, DONT_HIRE],
          recommendedOption: p.reason?.trim() ? HIRE : NO_RECOMMENDATION,
          ...(p.reason?.trim() ? { recommendedWhy: cleanRecommendedWhy("the CEO asked for this; their reason is above") } : {}),
          context: { type: "hire", proposal: { ...p, ...config, model: config.model, fundingSourceId: config.fundingSourceId, harness: config.harness, provider: config.provider, instructions }, byAgentId: ceoId },
        })
        .returning({ id: decisions.id });
      return { decisionId: d!.id };
    },

    /**
     * The CEO proposes a model-setup change for an existing agent (BOS-128). It never applies
     * directly: the owner gets a card with the current and proposed values and can approve, edit
     * or reject it. The change lands between runs, never mid-run.
     */
    async proposeModelChange(agentId: string, ceoId: string, p: { harness?: string; provider?: string; model?: string | null; fundingSourceId?: string | null; reason?: string }): Promise<{ decisionId: string }> {
      const a = await agent(agentId);
      if (a.retiredAt) throw new AgentError(409, `${a.name} is retired.`);
      const [currentSource] = a.fundingSourceId ? await db.select().from(fundingSources).where(eq(fundingSources.id, a.fundingSourceId)) : [];
      const currentProvider = currentSource?.provider ?? "";
      const model = p.model ?? a.model;
      let fundingSourceId = p.fundingSourceId ?? "";
      const stagingHarness0 = p.harness ?? a.agentKind;
      // The provider that can pay for the model, judged without any source: the target provider when the current
      // source can't pay for the new model, so a model that moved to another provider is judged and re-picked
      // (BOS-3335). A blank model is the harness's default (BOS-3586): it doesn't name a provider, so the current
      // or named one decides, never an arbitrary account that happens to fit the harness.
      const kindProvider = model?.trim() ? (await fittingSources(a.companyId, stagingHarness0, model, null))[0]?.provider ?? "" : "";
      // No provider named: the source the CEO named names it; else the provider that can pay for the model; else the current one.
      const namedProvider = p.fundingSourceId ? (await db.select({ provider: fundingSources.provider }).from(fundingSources).where(eq(fundingSources.id, p.fundingSourceId)))[0]?.provider : undefined;
      let provider = p.provider?.trim() || namedProvider || kindProvider || currentProvider;
      if (!fundingSourceId) fundingSourceId = a.fundingSourceId ?? "";
      // BOS-3335: with no source named (or one that can't pay for the chosen model), it is derived the same
      // way the Agents page picks it: the current source when it fits, else the one that fits, else a
      // source of the provider. A model change therefore moves "paid from" on its own, never silently wrong.
      // The current source comes first, so a source that can't pay for the new model is re-picked.
      const stageModel = model ?? "";
      const stageProvider = provider || currentProvider;
      const fitsNow = await fittingSources(a.companyId, stagingHarness0, stageModel, a.fundingSourceId ?? null);
      const namedSource = p.fundingSourceId ? (await db.select().from(fundingSources).where(eq(fundingSources.id, p.fundingSourceId)))[0] : undefined;
      // A source the CEO named is kept as named: validateModelConfig gives the one plain fit or provider reason for it
      // (BOS-477). Only no source named is picked from the model: the current source first when it still fits, else a
      // source of the target provider, else the first fit that can pay for the model.
      if (!p.fundingSourceId) {
        fundingSourceId = (fitsNow.find((f) => f.id === a.fundingSourceId) ?? fitsNow.find((f) => f.provider === stageProvider) ?? fitsNow[0])?.id ?? (stageProvider ? await deriveFundingSource(a.companyId, stagingHarness0, stageProvider, stageModel, a.fundingSourceId ?? null) : fundingSourceId);
      }
      // A named source whose provider isn't the target's, with a model that target provider doesn't serve by kind, is
      // the real problem: refuse with that plain reason (BOS-477) rather than the pair's mismatch.
      const harness = p.harness ?? a.agentKind;
      const kindProblem = modelFitProblem(harness, stageProvider, stageModel);
      if (kindProblem && (!namedSource || namedSource.provider !== stageProvider)) throw new AgentError(422, kindProblem);
      const config = await validateModelConfig(a.companyId, { harness, provider: stageProvider, model: stageModel, fundingSourceId });
      const before: AgentModelConfig = { harness: a.agentKind, provider: currentProvider, model: a.model ?? "", fundingSourceId: a.fundingSourceId ?? "", fundingSourceName: currentSource?.name };
      const same = before.harness === config.harness && before.provider === config.provider && before.model === config.model && before.fundingSourceId === config.fundingSourceId;
      if (same) throw new AgentError(422, `${a.name} is already set up that way.`);
      const open = await db.select({ context: decisions.context }).from(decisions).where(and(eq(decisions.companyId, a.companyId), eq(decisions.status, "open")));
      if (open.some((d) => {
        const ctx = d.context as { type?: string; agentId?: string } | null;
        return ctx?.type === "model_change" && ctx.agentId === a.id;
      })) throw new AgentError(409, `A model change for ${a.name} is already waiting for the owner.`);
      const [running] = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.agentId, a.id), isNull(runs.endedAt))).limit(1);
      const when = running ? `It takes effect after their current run ends, never during it.` : `It takes effect before their next run.`;
      const [d] = await db
        .insert(decisions)
        .values({
          companyId: a.companyId,
          raisedByAgentId: ceoId,
          kind: "approval",
          tier: "owner",
          question: [`The CEO wants to change ${a.name}'s model setup.`, `Current: ${labelConfig(before)}`, `Proposed: ${labelConfig(config)}`, `Thinking stays at ${a.thinking || "default"}.`, p.reason ? `Why: ${p.reason}` : null, when].filter(Boolean).join("\n\n"),
          options: [MODEL_APPROVE, MODEL_EDIT, MODEL_REJECT],
          recommendedOption: p.reason?.trim() ? MODEL_APPROVE : NO_RECOMMENDATION,
          ...(p.reason?.trim() ? { recommendedWhy: cleanRecommendedWhy("the CEO asked for this; their reason is above") } : {}),
          context: { type: "model_change", agentId, before, proposed: config, derivedSource: !p.fundingSourceId || p.fundingSourceId !== config.fundingSourceId, runningRunId: running?.id ?? null, byAgentId: ceoId },
        })
        .returning({ id: decisions.id });
      return { decisionId: d!.id };
    },

    /** Applies an approved (or owner-edited) model change, checked again just before it is saved. */
    async applyModelChange(ctx: { agentId: string; byAgentId: string; before?: AgentModelConfig }, companyId: string, config: AgentModelConfig): Promise<{ afterRunId: string | null }> {
      const a = await agent(ctx.agentId);
      if (a.companyId !== companyId) throw new AgentError(404, "No such agent.");
      if (a.retiredAt) throw new AgentError(409, `${a.name} is retired, so their model setup can't change.`);
      // BOS-3824: never write over a change made since the card was raised (a lost update): refuse, before anything is saved.
      const stale = await staleModelCardReason(a, ctx.before);
      if (stale) throw new StaleModelCardError(stale);
      const checked = await validateModelConfig(companyId, config);
      const [running] = await db.select({ id: runs.id }).from(runs).where(and(eq(runs.agentId, a.id), isNull(runs.endedAt))).limit(1);
      // The row is updated at once, but "after the run" still holds: scheduler.launch reads the agent's
      // config when a run starts, so a run already in flight keeps the setup it launched with.
      // Approving (or editing) the card is the owner's confirmation of a move from a plan to pay-as-you-go (BOS-3335).
      await this.update(a.id, { agentKind: checked.harness, model: checked.model, fundingSourceId: checked.fundingSourceId }, ctx.byAgentId, { confirmFunding: true });
      return { afterRunId: running?.id ?? null };
    },

    /**
     * The CEO changes an agent's instructions. Applied at once with a notification and Undo in
     * its history, unless the owner wants to approve edits too.
     */
    async proposeInstructions(agentId: string, ceoId: string, instructions: string, reason?: string): Promise<{ applied: AgentRow } | { decisionId: string }> {
      const a = await agent(agentId);
      if (a.retiredAt) throw new AgentError(409, `${a.name} is retired.`);
      if ((await approvals(a.companyId)) === "hires_and_edits") {
        const [d] = await db
          .insert(decisions)
          .values({
            companyId: a.companyId,
            raisedByAgentId: ceoId,
            kind: "approval",
            tier: "owner",
            question: [`The CEO wants to change ${a.name}'s instructions.`, reason ? `Why: ${reason}` : null, `New instructions:\n${instructions.slice(0, 3000)}`].filter(Boolean).join("\n\n"),
            options: [APPLY, KEEP],
            recommendedOption: reason?.trim() ? APPLY : NO_RECOMMENDATION,
            ...(reason?.trim() ? { recommendedWhy: cleanRecommendedWhy("the CEO asked for this; their reason is above") } : {}),
            context: { type: "instructions", agentId, instructions, byAgentId: ceoId },
          })
          .returning({ id: decisions.id });
        return { decisionId: d!.id };
      }
      const applied = await this.update(agentId, { instructions }, ceoId);
      await notify({ companyId: a.companyId, agentId: ceoId, level: "note", title: `The CEO changed ${a.name}'s instructions`, body: `${reason ? `${reason}\n` : ""}See the change, or undo it, in Agents › ${a.name} › History.`, link: "#/agents" });
      return { applied };
    },

    /**
     * The CEO changes the company's standing rules (BOS-353). Like an instruction change it is
     * applied at once with a notification and Undo in the history, unless the owner wants to
     * approve edits too, in which case it waits in Decisions. Nobody else can change them.
     */
    async proposeStandingRules(companyId: string, ceoId: string, text: string, reason?: string): Promise<{ saved: Awaited<ReturnType<typeof getStandingRules>> } | { decisionId: string }> {
      // Normalise and check once, before anything is shown or saved: the text the owner reads on the
      // card is exactly the text that gets saved, so blank space can't hide the real rules (security review).
      const rules = normalizeStandingRules(text);
      const problem = standingRulesError(rules);
      if (problem) throw new AgentError(422, problem);
      if ((await approvals(companyId)) === "hires_and_edits") {
        const [d] = await db
          .insert(decisions)
          .values({
            companyId,
            raisedByAgentId: ceoId,
            kind: "approval",
            tier: "owner",
            question: [rules ? "The CEO wants to change the company's standing rules." : "The CEO wants to clear the company's standing rules.", reason ? `Why: ${reason}` : null].filter(Boolean).join("\n\n"),
            options: [APPLY, KEEP],
            recommendedOption: reason?.trim() ? APPLY : NO_RECOMMENDATION,
            ...(reason?.trim() ? { recommendedWhy: cleanRecommendedWhy("the CEO asked for this; their reason is above") } : {}),
            context: { type: "standing_rules", text: rules, byAgentId: ceoId },
          })
          .returning({ id: decisions.id });
        return { decisionId: d!.id };
      }
      const saved = await this.applyStandingRules(companyId, ceoId, rules);
      await notify({ companyId, agentId: ceoId, level: "note", title: saved.text ? "The CEO changed the standing rules" : "The CEO cleared the standing rules", body: `${reason ? `${reason}\n` : ""}Every run from now on reads them. See them, or undo the change, on the Settings page.`, link: "#/settings" });
      return { saved };
    },

    /** Saves the standing rules as the CEO (or the owner's approval of the CEO's proposal). */
    async applyStandingRules(companyId: string, ceoId: string, text: string) {
      const [ceo] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, ceoId));
      try {
        const saved = await setStandingRules(db, companyId, { text, by: ceo?.name ?? "the CEO", byAgentId: ceoId });
        await logActivity(db, { companyId, agentId: ceoId, kind: "settings", summary: saved.text ? `${ceo?.name ?? "The CEO"} updated the standing rules` : `${ceo?.name ?? "The CEO"} cleared the standing rules` });
        return saved;
      } catch (err) {
        if (err instanceof StandingRulesError) throw new AgentError(422, err.message);
        throw err;
      }
    },

    /**
     * The CEO renames an agent (BOS-265). The name is display only: the id ties tickets, runs,
     * notes and history to the agent, so nothing else moves. The CEO can't be renamed this way,
     * and the name must be new to the company. Like an instruction change it is applied with a
     * notification and Undo in the history, unless the owner wants to approve edits too.
     */
    async rename(companyId: string, ceoId: string, agentId: string, newName: string, reason?: string): Promise<{ applied: AgentRow; before: string } | { decisionId: string }> {
      const a = await agent(agentId);
      if (a.companyId !== companyId) throw new AgentError(404, "No such agent.");
      if (a.role === "ceo") throw new AgentError(409, "The CEO can't be renamed this way; the owner can rename it on the Agents page.");
      if (a.retiredAt) throw new AgentError(409, `${a.name} is retired, so they can't be renamed.`);
      const problem = speakerNameProblem(newName);
      if (problem) throw new AgentError(422, problem);
      const name = newName.trim();
      if (name.length > NAME_MAX) throw new AgentError(422, `That name is ${name.length} characters; names are at most ${NAME_MAX}.`);
      const [same] = await db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.companyId, companyId), sql`lower(${agents.name}) = lower(${name})`, isNull(agents.retiredAt), ne(agents.id, a.id)));
      if (same) throw new AgentError(409, `Another agent in this company is already called ${name}. Pick a name no one else has.`);
      if (name === a.name) throw new AgentError(422, `${a.name} is already called that.`);
      if ((await approvals(companyId)) === "hires_and_edits") {
        const open = await db.select({ context: decisions.context }).from(decisions).where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open")));
        if (open.some((d) => (d.context as { type?: string; agentId?: string } | null)?.type === "rename" && (d.context as { agentId?: string }).agentId === agentId)) throw new AgentError(409, `A rename of ${a.name} is already waiting for the owner.`);
        const [d] = await db
          .insert(decisions)
          .values({
            companyId,
            raisedByAgentId: ceoId,
            kind: "approval",
            tier: "owner",
            question: [`The CEO wants to rename ${a.name} to ${name}.`, reason ? `Why: ${reason}` : null, `Only the display name changes: their id, tickets, runs, notes and history stay with them.`].filter(Boolean).join("\n\n"),
            options: [APPLY, KEEP],
            recommendedOption: reason?.trim() ? APPLY : NO_RECOMMENDATION,
            ...(reason?.trim() ? { recommendedWhy: cleanRecommendedWhy("the CEO asked for this; their reason is above") } : {}),
            context: { type: "rename", agentId, newName: name, before: a.name, byAgentId: ceoId },
          })
          .returning({ id: decisions.id });
        return { decisionId: d!.id };
      }
      const applied = await this.applyRename(agentId, name, ceoId, reason);
      return { applied, before: a.name };
    },

    /** Applies a rename (or the owner's approval of one), re-checked here because the team may have changed since. */
    async applyRename(agentId: string, name: string, byAgentId: string | null, reason?: string): Promise<AgentRow> {
      const a = await agent(agentId);
      if (a.role === "ceo") throw new AgentError(409, "The CEO can't be renamed this way; the owner can rename it on the Agents page.");
      // Re-checked here, not only in rename(): the owner's approval comes through this path too, and a name
      // that reads as "Owner" or carries a line break would let this agent's words pass for the owner's (BOS-265 review).
      const problem = speakerNameProblem(name);
      if (problem) throw new AgentError(422, problem);
      const clean = name.trim();
      if (clean.length > NAME_MAX) throw new AgentError(422, `That name is ${clean.length} characters; names are at most ${NAME_MAX}.`);
      const [same] = await db
        .select({ id: agents.id })
        .from(agents)
        .where(and(eq(agents.companyId, a.companyId), sql`lower(${agents.name}) = lower(${clean})`, isNull(agents.retiredAt), ne(agents.id, a.id)));
      if (same) throw new AgentError(409, `Another agent in this company is already called ${clean}. Pick a name no one else has.`);
      const applied = await this.update(agentId, { name: clean }, byAgentId);
      await logActivity(db, { companyId: a.companyId, agentId: byAgentId, kind: "agent_renamed", summary: `${a.name} was renamed to ${clean}${reason?.trim() ? `: ${reason.trim()}` : ""}` });
      await notify({
        companyId: a.companyId,
        agentId: byAgentId,
        level: "note",
        title: `The CEO renamed ${a.name} to ${clean}`,
        body: `${reason?.trim() ? `${reason.trim()}\n` : ""}Only the display name changed; their tickets, runs and history stay with them. See the change, or undo it, in Agents › ${clean} › History.`,
        link: "#/agents",
      });
      return applied;
    },

    /**
     * Every other agent whose standing instructions or title still say the old name, so the CEO can
     * update them (BOS-265). Settings and review policy store agent ids, never names, so a rename
     * can't break them; this only reports the places the old name is quoted.
     */
    async colleaguesMentioning(companyId: string, agentId: string, oldName: string): Promise<Array<{ id: string; name: string; where: string }>> {
      const rows = (await currentAgents(db, companyId)).filter((a) => a.id !== agentId);
      // Word-ish match on the whole old name, so "Sam" doesn't catch "Samsung"; names ending in a
      // letter need a boundary after them, and dots in the name are literal.
      const escaped = oldName.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const mentions = (text: string | null) => !!text && new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`, "i").test(text);
      const found: Array<{ id: string; name: string; where: string }> = [];
      for (const r of rows) {
        const places = [mentions(r.instructions) ? "instructions" : null, mentions(r.title) ? "title" : null].filter((p): p is string => !!p);
        if (places.length) found.push({ id: r.id, name: r.name, where: places.join(" and ") });
      }
      return found;
    },

    /**
     * Sets an agent's picture from an image already on one of the company's tickets (BOS-265), or
     * clears it back to the template's portrait. Only PNG, JPEG or WebP bytes are taken; a picture
     * over the cap is shrunk to fit on the server rather than refused (BOS-320), and the bytes are
     * kept once per image and shared by every agent that uses it.
     */
    async setPicture(companyId: string, ceoId: string, agentId: string, choice: { imageId?: string | null; clear?: boolean }, reason?: string): Promise<{ agent: AgentRow; cleared: boolean; shrunk: boolean }> {
      const a = await agent(agentId);
      if (a.companyId !== companyId) throw new AgentError(404, "No such agent.");
      const why = reason?.trim().slice(0, REASON_MAX) || null;
      if (choice.clear) {
        if (!a.avatarAt) return { agent: a, cleared: true, shrunk: false };
        await db.delete(agentAvatars).where(eq(agentAvatars.agentId, agentId));
        const [after] = await db.update(agents).set({ avatarAt: null }).where(eq(agents.id, agentId)).returning();
        await logActivity(db, { companyId, agentId: ceoId, kind: "agent_picture", summary: `${a.name}'s picture went back to the default${why ? `: ${why}` : ""}` });
        await notify({ companyId, agentId: ceoId, level: "note", title: `The CEO set ${a.name}'s picture back to the default`, body: `${why ? `${why}\n` : ""}See it, or undo it, on the Agents page.`, link: "#/agents" });
        return { agent: after!, cleared: true, shrunk: false };
      }
      const imageId = choice.imageId?.trim();
      if (!imageId) throw new AgentError(422, "Give an image id (one attached to a ticket in this company) or set clear to go back to the default.");
      const [img] = await db.select({ id: ticketImages.id, type: ticketImages.type, size: ticketImages.size, bytes: ticketImages.bytes }).from(ticketImages).where(and(eq(ticketImages.id, imageId), eq(ticketImages.companyId, companyId)));
      if (!img) throw new AgentError(404, "No image with that id on a ticket in this company. tickets read lists a ticket's images; attach_image adds one.");
      // The bytes decide, never the stored type or a name.
      const type = pictureType(img.bytes);
      if (!type) throw new AgentError(422, `${img.size} bytes that aren't a PNG, JPEG or WebP image. Pick a picture, not a document.`);
      // Over the cap, shrink it here and keep its format rather than make the CEO go and find a smaller one (BOS-320).
      let bytes = img.bytes;
      let shrunk = false;
      if (bytes.length > AVATAR_MAX_BYTES) {
        const small = await shrinkPicture(bytes, type, AVATAR_MAX_BYTES);
        if (!small || pictureType(small) !== type) throw new AgentError(413, `That picture is ${Math.round(bytes.length / 1024)} KB and couldn't be shrunk to ${AVATAR_MAX_BYTES / 1024} KB. It may be damaged; export it again as a PNG, JPEG or WebP and attach that.`);
        bytes = small;
        shrunk = true;
      }
      await db
        .insert(agentAvatars)
        .values({ agentId, bytes, type, imageId: img.id })
        .onConflictDoUpdate({ target: agentAvatars.agentId, set: { bytes, type, imageId: img.id } });
      const [after] = await db.update(agents).set({ avatarAt: now() }).where(eq(agents.id, agentId)).returning();
      await logActivity(db, { companyId, agentId: ceoId, kind: "agent_picture", summary: `${a.name}'s picture was set from a ticket image${shrunk ? " (shrunk to fit)" : ""}${why ? `: ${why}` : ""}` });
      await notify({ companyId, agentId: ceoId, level: "note", title: `The CEO set ${a.name}'s picture`, body: `${why ? `${why}\n` : ""}It shows on the Agents page, the board and the runs list. You can undo it there.`, link: "#/agents" });
      return { agent: after!, cleared: false, shrunk };
    },

    /**
     * The CEO's team plan for a project or the company (docs/13): every proposed hire in one
     * decision, so the owner ticks the ones they want. Always asked, whatever the hire approvals.
     */
    async proposeTeam(companyId: string, ceoId: string, plan: { projectId?: string | null; covered: string; hires: TeamHire[] }) {
      const hires: TeamHire[] = [];
      for (const h of plan.hires) {
        if (h.template && !AGENT_TEMPLATES.some((x) => x.id === h.template)) throw new AgentError(422, `There's no template called ${h.template}. Templates: ${AGENT_TEMPLATES.map((x) => x.id).join(", ")}.`);
        await checkSkills(companyId, h.skills ?? [], builtinSkillsForTemplate(h.template));
        // BOS-3335: with no source named, each hire's model picks it; the plan's cost line uses the derived kind.
        // BOS-3586: a blank model is the harness's default and picks a source that can run the harness.
        const priced = h.fundingSourceId?.trim() ? h : { ...h, fundingSourceId: h.harness && h.provider ? await pickFundingSource(companyId, h.harness, h.provider, h.model ?? "") : h.fundingSourceId };
        const config = await validateModelConfig(companyId, priced);
        const [source] = await db.select({ kind: fundingSources.kind }).from(fundingSources).where(eq(fundingSources.id, config.fundingSourceId));
        hires.push({ ...h, ...config, harness: config.harness, provider: config.provider, model: config.model, fundingSourceId: config.fundingSourceId, fundingSourceName: config.fundingSourceName, fundingSourceKind: source?.kind });
      }
      const [project] = plan.projectId ? await db.select({ id: projects.id, name: projects.name }).from(projects).where(and(eq(projects.id, plan.projectId), eq(projects.companyId, companyId))) : [];
      if (plan.projectId && !project) throw new AgentError(422, "No project with that ID in this company.");
      const open = await db.select({ context: decisions.context }).from(decisions).where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open")));
      if (open.some((d) => (d.context as { type?: string; projectId?: string | null } | null)?.type === "team_plan" && ((d.context as { projectId?: string | null }).projectId ?? null) === (project?.id ?? null))) throw new AgentError(409, "A team plan for this is already waiting for the owner.");
      // BOS-2824: one plain row per hire (name, role, what they will do), a line on cost, and the model
      // setup folded into "Technical details" by the card instead of leading every row with it.
      const rows = hires.map((h) => [h.name + ((h.title ?? h.template) ? `: ${[h.title, h.template].filter(Boolean).join(" · ")}` : ""), h.reason, h.skills?.length ? `Gets from the start: ${h.skills.join(", ")}.` : null].filter(Boolean).join("\n"));
      const cost = teamCostLine(hires.map((h) => h.fundingSourceKind ?? ""), hires.map((h) => h.fundingSourceName ?? "an account"));
      const [d] = await db
        .insert(decisions)
        .values({
          companyId,
          raisedByAgentId: ceoId,
          kind: "approval",
          tier: "owner",
          question: [`Hire ${hires.length === 1 ? "1 agent" : `${hires.length} agents`} for ${project ? project.name : "the company"}?`, plan.covered ? `Already covered: ${plan.covered}` : null, cost, ...rows].filter(Boolean).join("\n\n"),
          options: [TEAM_HIRE, TEAM_NOT_NOW],
          recommendedOption: hires.some((h) => h.reason?.trim()) ? TEAM_HIRE : NO_RECOMMENDATION,
          ...(hires.some((h) => h.reason?.trim())
            ? { recommendedWhy: cleanRecommendedWhy("the CEO asked for this; their reason is above") }
            : {}),
          context: { type: "team_plan", projectId: project?.id ?? null, covered: plan.covered, costLine: cost, hires, byAgentId: ceoId },
        })
        .returning({ id: decisions.id });
      return { decisionId: d!.id };
    },

    /** Hires the ticked members of a team plan and gives each its skills; one that fails doesn't stop the rest. */
    async hireTeam(companyId: string, hires: TeamHire[], ceoId: string, give: (agentId: string, skill: string) => Promise<unknown>) {
      const hired: string[] = [];
      const failed: string[] = [];
      for (const h of hires) {
        try {
          const config = await validateModelConfig(companyId, h);
          const a = await this.hire(companyId, { name: h.name, template: h.template, title: h.title ?? undefined, agentKind: config.harness, model: config.model, fundingSourceId: config.fundingSourceId }, ceoId);
          // hire() gives the template's built-ins; here only the skills the CEO named (BOS-2631 review).
          for (const sk of h.skills ?? []) await give(a.id, sk).catch((err: Error) => failed.push(`${h.name} didn't get ${sk}: ${err.message}`));
          hired.push(h.name);
        } catch (err) {
          failed.push(`${h.name}: ${(err as Error).message}`);
        }
      }
      await notify({ companyId, agentId: ceoId, level: failed.length ? "flag" : "note", title: hired.length ? `Hired from the team plan: ${hired.join(", ")}` : "Nobody was hired from the team plan", body: failed.length ? failed.join("\n") : null, link: "#/agents" });
      return { hired, failed };
    },

    /** The owner's answer to a hire, instructions, rename or standing-rules decision. */
    async onDecision(ctx: { type: "hire"; proposal: HireProposal; byAgentId: string } | { type: "instructions"; agentId: string; instructions: string; byAgentId: string } | { type: "rename"; agentId: string; newName: string; before: string; byAgentId: string } | { type: "standing_rules"; text: string; byAgentId: string }, companyId: string, approved: boolean, give?: (agentId: string, skill: string) => Promise<unknown>) {
      if (!approved) return null;
      if (ctx.type === "rename") return this.applyRename(ctx.agentId, ctx.newName, ctx.byAgentId, "The owner approved it.");
      if (ctx.type === "standing_rules") return this.applyStandingRules(companyId, ctx.byAgentId, ctx.text);
      if (ctx.type === "hire") {
        const config = await validateModelConfig(companyId, ctx.proposal);
        // Check the skills again before hiring, so a throw still means nobody was hired: a card can sit
        // open while a skill is deleted, and the caller reopens it and says so (BOS-889 review).
        await checkSkills(companyId, ctx.proposal.skills ?? [], builtinSkillsForTemplate(ctx.proposal.template));
        const hired = await this.hire(companyId, { ...ctx.proposal, agentKind: config.harness, model: config.model, fundingSourceId: config.fundingSourceId }, ctx.byAgentId);
        // The skills go on before the new agent can be woken, so its first run starts with them (BOS-889).
        // hire() gives the template's built-ins; here only the skills the CEO named (BOS-2631 review).
        // A give that still fails after the hire never throws: the agent exists, so a retry would hire a
        // duplicate. The failures are flagged to the owner instead, the way hireTeam does it.
        const failures: string[] = [];
        for (const sk of ctx.proposal.skills ?? []) {
          if (!give) {
            failures.push(`${hired.name} didn't get ${sk} (skills can't be given here)`);
            continue;
          }
          try {
            await give(hired.id, sk);
          } catch (err) {
            failures.push(`${hired.name} didn't get ${sk}: ${(err as Error).message}`);
          }
        }
        if (failures.length) {
          await notify({
            companyId,
            agentId: ctx.byAgentId,
            level: "flag",
            title: `Hired ${hired.name}, but they didn't get every skill`,
            body: `${failures.join("\n")}\n\nGive the skills on the Skills page, so they're there before ${hired.name}'s next run.`,
            link: "#/skills",
          });
        }
        await opts.assignPlanned?.(companyId, hired, ctx.proposal.forTickets ?? []);
        return hired;
      }
      return this.update(ctx.agentId, { instructions: ctx.instructions }, ctx.byAgentId);
    },

    /** Each agent with what it's doing and what it has used this month. Retired agents come last (they show on the Agents page only, R62). */
    async list(companyId: string) {
      const t = now();
      const monthStart = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1));
      const rows = await db.select({ a: agents, funding: fundingSources.name, fundingKind: fundingSources.kind, fundingProvider: fundingSources.provider }).from(agents).leftJoin(fundingSources, eq(fundingSources.id, agents.fundingSourceId)).where(eq(agents.companyId, companyId));
      const live = await db
        .select({ agentId: runs.agentId, ticketId: runs.ticketId, ticket: tickets.title, purpose: runs.purpose })
        .from(runs)
        .leftJoin(tickets, eq(tickets.id, runs.ticketId))
        .where(and(eq(runs.companyId, companyId), isNull(runs.endedAt)));
      const money = await db
        .select({ agentId: costEvents.agentId, micros: sql<string>`coalesce(sum(${costEvents.costMicros}), 0)` })
        .from(costEvents)
        .innerJoin(fundingSources, eq(fundingSources.id, costEvents.fundingSourceId))
        .where(and(eq(costEvents.companyId, companyId), gte(costEvents.occurredAt, monthStart), ne(fundingSources.kind, "subscription")))
        .groupBy(costEvents.agentId);
      const used = await db
        .select({ agentId: runs.agentId, runs: sql<number>`count(*)::int`, tokens: sql<string>`coalesce(sum(coalesce(${runs.inputTokens}, 0) + coalesce(${runs.outputTokens}, 0)), 0)` })
        .from(runs)
        .where(and(eq(runs.companyId, companyId), gte(runs.startedAt, monthStart)))
        .groupBy(runs.agentId);
      const assigned = await db
        .select({ agentId: tickets.assigneeAgentId, n: sql<number>`count(*)::int` })
        .from(tickets)
        .where(and(eq(tickets.companyId, companyId), inArray(tickets.systemState, [...OPEN])))
        .groupBy(tickets.assigneeAgentId);
      // The WIP limit (BOS-1029): in-progress tickets against the limit, counted by the one rule in agent-wip.ts.
      const wipLimit = (await readWipLimits(db)).agent;
      const wip = await db
        .select({ agentId: tickets.assigneeAgentId, n: sql<number>`count(*)::int` })
        .from(tickets)
        .where(and(eq(tickets.companyId, companyId), eq(tickets.systemState, "in_progress"), sql`not ${cantMoveSql}`))
        .groupBy(tickets.assigneeAgentId);
      // BOS-1909: the groups that count toward no limit, per agent, for "0 of 2 tickets in progress · 2 being checked".
      const standing = await db
        .select({
          agentId: tickets.assigneeAgentId,
          beingChecked: sql<number>`(count(*) filter (where ${tickets.systemState} = 'review' and ${tickets.checkHoldAt} is not null))::int`,
          nextUp: sql<number>`(count(*) filter (where ${tickets.systemState} = 'ready' and ${tickets.nextUpAt} is not null))::int`,
        })
        .from(tickets)
        .where(eq(tickets.companyId, companyId))
        .groupBy(tickets.assigneeAgentId);
      const [pa] = await db
        .select({ total: sql<number>`count(*)::int`, posted: sql<number>`(count(*) filter (where ${paAnswers.outcome} = 'posted'))::int`, wrong: sql<number>`(count(*) filter (where ${paAnswers.verdict} = 'wrong'))::int` })
        .from(paAnswers)
        .where(eq(paAnswers.companyId, companyId));
      // BOS-3381: how much of each agent's month money has a price, so the "this month" figure names unpriced runs
      // instead of counting them as $0. One query for every agent's month window, split in code by the one rule.
      // Subscription use isn't money (as the `money` total), so it is left out, or a plan run on an unpriced model
      // would raise a false note beside a correct API figure.
      const perAgentCostCheck = await db
        .select({ agentId: runs.agentId, check: runs.costCheck, model: runs.model, provider: fundingSources.provider, n: sql<number>`count(*)::int`, tokens: sql<string>`coalesce(sum(coalesce(${runs.inputTokens}, 0) + coalesce(${runs.outputTokens}, 0)), 0)` })
        .from(runs)
        .leftJoin(fundingSources, eq(fundingSources.id, runs.fundingSourceId))
        .where(and(eq(runs.companyId, companyId), gte(runs.startedAt, monthStart), sql`not ${servedByKind("subscription", monthStart)}`))
        .groupBy(runs.agentId, runs.costCheck, runs.model, fundingSources.provider);
      const pending = await pendingPrices(db); // BOS-3485: prices being looked up read "price being looked up", not "no price known"
      const coverageOf = (agentId: string | null): PricedCoverage => coverageFromRows(perAgentCostCheck.filter((r) => r.agentId === agentId), pending);
      return rows
        .map(({ a, funding, fundingKind, fundingProvider }) => {
          const working = live.find((r) => r.agentId === a.id && isWorkingRun(r));
          return {
            ...a,
            funding,
            fundingKind,
            fundingProvider,
            // BOS-2200: while the agent is outside its working hours, when they open ("Mon 08:00") and the instant.
            offUntil: (() => {
              const next = a.retiredAt ? null : nextWorkingStart(t, a.workingHours);
              return next ? { at: next.toISOString(), label: startLabel(next, a.workingHours!.timeZone) } : null;
            })(),
            status: a.retiredAt ? "retired" : working ? "working" : a.paused ? "paused" : "idle",
            current: working?.ticketId ? { ticketId: working.ticketId, title: working.ticket } : null,
            pa: a.duty === "assistant" ? { posted: pa!.posted, escalated: pa!.total - pa!.posted, wrong: pa!.wrong } : null,
            openTickets: assigned.find((r) => r.agentId === a.id)?.n ?? 0,
            wipCount: wip.find((r) => r.agentId === a.id)?.n ?? 0,
            wipLimit,
            beingChecked: standing.find((r) => r.agentId === a.id)?.beingChecked ?? 0,
            nextUp: standing.find((r) => r.agentId === a.id)?.nextUp ?? 0,
            month: {
              costMicros: Number(money.find((m) => m.agentId === a.id)?.micros ?? 0),
              runs: used.find((u) => u.agentId === a.id)?.runs ?? 0,
              tokens: Number(used.find((u) => u.agentId === a.id)?.tokens ?? 0),
              // BOS-3381: how much of this agent's month money has a price, so the figure never shows an incomplete total.
              costCoverage: coverageOf(a.id),
            },
          };
        })
        .sort((x, y) => Number(!!x.retiredAt) - Number(!!y.retiredAt) || (x.role === "ceo" ? -1 : y.role === "ceo" ? 1 : x.name.localeCompare(y.name)));
    },

    /** Hires an agent, optionally from a template; the template fills in what isn't given. */
    async hire(companyId: string, input: { name: string; template?: string; title?: string | null; instructions?: string | null; role?: "manager" | "worker"; agentKind?: string; model?: string | null; thinking?: string | null; fundingSourceId?: string | null; reportsTo?: string | null; duty?: string | null }, byAgentId: string | null = null, hireOpts: { starterJobs?: boolean } = {}) {
      const tpl = input.template ? AGENT_TEMPLATES.find((x) => x.id === input.template) : undefined;
      if (input.template && !tpl) throw new AgentError(422, `There's no template called ${input.template}.`);
      // A plain role (no template) may carry a duty so the starter-team card finds it on a later visit (BOS-3258).
      // A new agent's name is a speaker label in agent conversations too, so the rename rules apply (BOS-265 review).
      const problem = speakerNameProblem(input.name);
      if (problem) throw new AgentError(422, problem);
      // One assistant per company (R87); it starts paused so the owner picks its (cheap) model first.
      if (tpl?.duty && (await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.duty, tpl.duty), isNull(agents.retiredAt)))).length) throw new AgentError(409, `This company already has an active ${tpl.title}; retire it first.`);
      // BOS-3257: the watchdog is on in every company but reaches nobody until a Scrum Master is picked. A Scrum
      // Master hired from the template becomes the picked one when the company has none; a company that already
      // has one keeps it, and the owner can still change the pick in Settings (watchdog.update).
      const becomesWatchdogScrumMaster = tpl?.id === "scrum-master" && !(await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.duty, SCRUM_MASTER), isNull(agents.retiredAt)))).length;
      const agentKind = input.agentKind ?? "claude";
      // BOS-3335: with a model and no "paid from", the Agents page's own rule picks the source, so a hire made
      // without one isn't left with none (only when there is a source to pick from). BOS-3586: a blank model is
      // the harness's default, so it fits any account that can run the harness and is picked the same way.
      let fundingSourceId = input.fundingSourceId ?? null;
      if (fundingSourceId) {
        // BOS-3586 review: naming another company's account directly is refused, not saved.
        await assertUsableFundingSource(companyId, fundingSourceId);
      }
      if (!fundingSourceId) {
        const all = await db.select({ id: fundingSources.id }).from(fundingSources);
        if (all.length) {
          // BOS-3586 review: an automatic pick only considers accounts this company can use, never another company's.
          const usable = await usableFundingSources(db, companyId);
          const pick = (await fittingSources(companyId, agentKind, input.model ?? "", null, usable))[0];
          if (input.model?.trim() && !pick) throw noSourceForModel(input.model, agentKind);
          fundingSourceId = pick?.id ?? null;
        }
      }
      // BOS-4794: a new hire is never saved on an account its program can't run on, model or no model.
      if (fundingSourceId) {
        const [source] = await db.select({ provider: fundingSources.provider, kind: fundingSources.kind }).from(fundingSources).where(eq(fundingSources.id, fundingSourceId));
        const pairProblem = source ? harnessProviderProblem(agentKind, source.provider, source.kind) : null;
        if (pairProblem) throw new AgentError(422, pairProblem);
      }
      const [a] = await db
        .insert(agents)
        .values({
          companyId,
          duty: tpl?.duty ?? (becomesWatchdogScrumMaster ? SCRUM_MASTER : (input.duty ?? null)),
          // A duty role starts paused for the owner to pick a model (the assistant); a role given a duty here already
          // has a model, so the starter team brings it in ready (BOS-3258).
          paused: !!tpl?.duty,
          name: input.name,
          role: input.role ?? tpl?.role ?? "worker",
          agentKind,
          model: input.model ?? null,
          thinking: input.thinking ?? null,
          fundingSourceId,
          reportsTo: input.reportsTo ?? null,
          template: tpl?.id ?? null,
          title: input.title !== undefined ? input.title : (tpl?.title ?? null),
          instructions: await hireInstructions(companyId, tpl, input.instructions),
        })
        .returning();
      // Built-ins belong to the template (a product manager's skills), so every hire route gets them
      // before the new agent can be woken, not only the CEO's propose_hire and team-plan paths (BOS-2631 review).
      await giveBuiltinsToAgent(db, companyId, a!.id, tpl?.id);
      await record(a!, "hired", null, { name: a!.name, title: a!.title, template: a!.template }, byAgentId);
      if (becomesWatchdogScrumMaster) await logActivity(db, { companyId, kind: "settings", summary: `${a!.name} was hired as the Scrum Master, so the watchdog's Scrum Master is now ${a!.name}`, detail: { scrumMasterAgentId: a!.id, previous: null, automatic: true } });
      // BOS-4645: a recommended-setup team Apply suppresses the automatic starter jobs, which have their own rows.
      if (hireOpts.starterJobs !== false) await Promise.resolve(opts.onHired?.(companyId, a!)).catch(() => undefined);
      return a!;
    },

    /**
     * Changes an agent, keeping each changed field with its old value. `deriveFunding` is set only by the owner's
     * own settings save (BOS-3335): a new model there re-picks "paid from" the same way the form shows it. Undo,
     * a retro change and an approved card restore a stored source exactly, so they leave it alone.
     */
    async update(agentId: string, patch: AgentPatch, byAgentId: string | null = null, opts2: { confirmFunding?: boolean; deriveFunding?: boolean } = {}) {
      const before = await agent(agentId);
      // BOS-3586 review: moving an agent onto an account its company can't use is refused; restoring a stored
      // value it already had (undo) stays allowed so an older setup can be put back exactly.
      if (patch.fundingSourceId != null && patch.fundingSourceId !== before.fundingSourceId)
        await assertUsableFundingSource(before.companyId, patch.fundingSourceId);
      // BOS-3335: the owner's own save re-picks "paid from" when the model or harness changes, the same way
      // the Agents page does, so a stored source that can't pay for the new setup is never left behind.
      // Undo and other restores pass no deriveFunding: they put a stored setup back exactly, never re-picking
      // silently (BOS-3586 review). BOS-3586: a blank model (the harness's default) fits any account that can
      // run the harness, so a Default save is never left unpaid when one is connected.
      const blankModel = (m: string | null | undefined) => !(m ?? "").trim();
      const modelChanged = patch.model !== undefined && (blankModel(patch.model) ? null : patch.model) !== (blankModel(before.model) ? null : before.model);
      const harnessChanged = patch.agentKind !== undefined && patch.agentKind !== before.agentKind;
      if (opts2.deriveFunding && patch.fundingSourceId === undefined && (modelChanged || harnessChanged)) {
        const harness = patch.agentKind ?? before.agentKind;
        const model = patch.model !== undefined ? (patch.model ?? "") : (before.model ?? "");
        // BOS-3586 review: an automatic re-pick only considers accounts this agent's company can use.
        const usable = await usableFundingSources(db, before.companyId);
        const fits = await fittingSources(before.companyId, harness, model, before.fundingSourceId, usable);
        const stillFits = !!before.fundingSourceId && fits.some((f) => f.id === before.fundingSourceId);
        if (!stillFits) {
          const pick = fits[0];
          if (before.fundingSourceId) {
            // The agent had an account that can't pay for the new setup: pick one that can, or refuse plainly.
            if (!pick && model.trim()) throw noSourceForModel(model, harness);
            // A Default (blank) model whose stored source can't run the new harness has nothing that fits: drop the
            // stale source rather than leave it attached, so the row says there is no account instead of the wrong one.
            patch = { ...patch, fundingSourceId: pick ? pick.id : null };
          } else if (!model.trim() && pick) {
            // A Default (blank) model with no account yet: link the account that can run the harness.
            patch = { ...patch, fundingSourceId: pick.id };
          }
        }
      }
      // One shared check, the same the CEO's tools use (BOS-3526): a save never stores a model or harness its
      // account can't serve, whichever path it takes (before this, the owner's save skipped validateModelConfig
      // and let ollama-cloud/… sit on OpenRouter). The harness and account pair is checked even without a model, so a
      // chosen account is never left on a program that can't use it (BOS-4794). Judged only when the model, harness
      // or source changes, so a stale stored setup is never blocked from an unrelated edit.
      if (patch.model !== undefined || patch.agentKind !== undefined || patch.fundingSourceId !== undefined) {
        const harness = patch.agentKind ?? before.agentKind;
        const model = patch.model !== undefined ? patch.model : before.model;
        const sourceId = patch.fundingSourceId !== undefined ? patch.fundingSourceId : before.fundingSourceId;
        if (sourceId) {
          const [source] = await db.select().from(fundingSources).where(eq(fundingSources.id, sourceId));
          if (source) {
            const pairProblem = harnessProviderProblem(harness, source.provider, source.kind);
            if (pairProblem) throw new AgentError(422, pairProblem);
            if (model) {
              const owner = modelProvider(model);
              const misfit = modelFitProblem(harness, source.provider, model) ?? (owner && owner !== source.provider ? `${providerLabel(source.provider)} can't run ${model}: it is ${providerLabel(owner)}'s model. Pick a ${providerLabel(owner)} source, or a model ${providerLabel(source.provider)} serves.` : null);
              if (misfit) throw new AgentError(422, misfit);
            }
          }
        }
      }
      // A move from a subscription (a plan) to a pay-as-you-go source is never silent: the owner confirms it (BOS-3335).
      if (!opts2.confirmFunding && patch.fundingSourceId != null && patch.fundingSourceId !== before.fundingSourceId) {
        const [from] = before.fundingSourceId ? await db.select().from(fundingSources).where(eq(fundingSources.id, before.fundingSourceId)) : [];
        const [to] = await db.select().from(fundingSources).where(eq(fundingSources.id, patch.fundingSourceId));
        if (from?.kind === "subscription" && to && to.kind !== "subscription") throw new AgentError(409, `confirm_payg:${JSON.stringify({ from: from.name, to: to.name })}`);
      }
      if (before.retiredAt && patch.paused === false) throw new AgentError(409, `${before.name} is retired. Rehire them first.`);
      if (patch.workingHours) {
        const problem = workingHoursProblem(patch.workingHours);
        if (problem) throw new AgentError(422, problem);
      }
      // Compared by value: working hours is an object.
      const changed = TRACKED.filter(([col]) => patch[col] !== undefined && JSON.stringify(patch[col]) !== JSON.stringify(before[col]));
      // Starring is the owner's own tidy-up, so it isn't kept in the history.
      if (!changed.length && (patch.starred === undefined || patch.starred === before.starred)) return before;
      const harnessOrProvider = changed.some(([col]) => col === "agentKind" || col === "fundingSourceId");
      const [after] = await db.update(agents).set(patch).where(eq(agents.id, agentId)).returning();
      // A Claude Code session must never be reopened on OpenCode, or under another provider.
      if (harnessOrProvider) await clearResumeSessions(agentId);
      for (const [col, field] of changed) await record(before, field, before[col], after![col], byAgentId);
      // BOS-3824: a setup change makes any open model-change card for this agent that was raised against the old one out of date.
      if (changed.some(([col]) => col === "model" || col === "agentKind" || col === "fundingSourceId")) await closeStaleModelCards(after!, now());
      if (changed.some(([col]) => col === "workingHours")) {
        const wh = after!.workingHours;
        const summary = wh
          ? `${before.name}'s working hours were set: ${wh.days.map((d) => DAY_NAMES[d]).join(", ")}, ${wh.start} to ${wh.end} (${wh.timeZone})`
          : `${before.name}'s working hours were turned off: available at any time`;
        await logActivity(db, { companyId: before.companyId, agentId: byAgentId, kind: "agent_working_hours", summary, detail: { before: before.workingHours ?? null, after: wh ?? null } });
        // Hours that are now open (or off) free the work that was waiting for them: don't make it wait for the old start time.
        const held = and(eq(wakes.agentId, agentId), eq(wakes.status, "deferred"), eq(wakes.statusReason, WORKING_HOURS_REASON), isNull(wakes.runId));
        const next = nextWorkingStart(now(), wh);
        if (!next) await db.update(wakes).set({ status: "queued", statusReason: null, notBefore: null }).where(held);
        else await db.update(wakes).set({ notBefore: next }).where(held);
      }
      return after!;
    },

    /**
     * Retires an agent: it stops working, its open tickets go back to unassigned, and it stops
     * watching tickets. Its runs and history stay. The CEO can't be retired.
     */
    async retire(agentId: string, byAgentId: string | null = null) {
      const a = await agent(agentId);
      if (a.role === "ceo") throw new AgentError(409, "The CEO can't be retired; change its instructions or model instead.");
      if (a.retiredAt) return { agent: a, unassigned: 0 };
      const freed = await db
        .update(tickets)
        .set({ assigneeAgentId: null, lastActivityAt: now() })
        .where(and(eq(tickets.assigneeAgentId, agentId), inArray(tickets.systemState, [...OPEN])))
        .returning({ id: tickets.id });
      const watching = await db.update(tickets).set({ watcherAgentId: null, watchedAt: null }).where(eq(tickets.watcherAgentId, agentId)).returning({ id: tickets.id });
      const [after] = await db.update(agents).set({ retiredAt: now(), paused: true }).where(eq(agents.id, agentId)).returning();
      await record(a, "retired", { paused: a.paused, tickets: freed.map((t) => t.id), watching: watching.map((t) => t.id) }, null, byAgentId);
      return { agent: after!, unassigned: freed.length };
    },

    async history(agentId: string) {
      await agent(agentId);
      return db.select({ c: agentChanges, by: agents.name }).from(agentChanges).leftJoin(agents, eq(agents.id, agentChanges.byAgentId)).where(eq(agentChanges.agentId, agentId)).orderBy(desc(agentChanges.createdAt)).limit(200);
    },

    /**
     * Puts a change back. A field goes back to its old value (if nobody has changed it again
     * since); a retirement is undone by rehiring, with the tickets it had and what it watched.
     */
    async undo(changeId: string) {
      const [c] = await db.select().from(agentChanges).where(eq(agentChanges.id, changeId));
      if (!c) throw new AgentError(404, "No such change.");
      if (c.undoneAt) throw new AgentError(409, "That change was already undone.");
      const a = await agent(c.agentId);
      if (c.field === "retired") {
        if (a.duty && (await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, a.companyId), eq(agents.duty, a.duty), isNull(agents.retiredAt)))).length) throw new AgentError(409, `This company already has an active ${a.title ?? a.duty}; retire it before rehiring ${a.name}.`);
        const was = (c.before ?? {}) as { paused?: boolean; tickets?: string[]; watching?: string[] };
        await db.update(agents).set({ retiredAt: null, paused: was.paused ?? true }).where(eq(agents.id, a.id));
        if (was.tickets?.length) await db.update(tickets).set({ assigneeAgentId: a.id }).where(and(inArray(tickets.id, was.tickets), isNull(tickets.assigneeAgentId)));
        if (was.watching?.length) await db.update(tickets).set({ watcherAgentId: a.id }).where(and(inArray(tickets.id, was.watching), isNull(tickets.watcherAgentId)));
        await record(a, "rehired", null, null, null);
      } else {
        const col = FIELD_COLUMN[c.field];
        if (!col) throw new AgentError(409, `A "${c.field}" change can't be undone.`);
        if (JSON.stringify(a[col] ?? null) !== JSON.stringify(c.after ?? null)) throw new AgentError(409, `${a.name}'s ${c.field === "funding_linked" ? "funding" : c.field} has changed again since; edit it instead.`);
        // Undo is the owner's own act on a change they can see in history, so it carries its own confirmation of a
        // move back onto pay-as-you-go; otherwise the update's confirm check turns it into a dead end (BOS-3335).
        await this.update(a.id, { [col]: c.before ?? null } as AgentPatch, null, { confirmFunding: true });
      }
      await db.update(agentChanges).set({ undoneAt: now() }).where(eq(agentChanges.id, c.id));
      return agent(a.id);
    },
  };
}
