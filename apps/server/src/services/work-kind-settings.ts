// BOS-3538: how far each kind of work outside tickets is turned down, per company. The positions, their words and their
// effect are in the shared list (work-kind-positions.ts); this file reads and saves them.
//
// A choice with no older home is kept in one settings row per company, work_kinds:<companyId>, holding only what the
// owner changed from the default. A switch that existed before this list (the wiki keeper's pause, the watchdog's Scrum
// Master, "CEO manages at risk" on milestones, search by meaning, the second opinion) is read and written where it always
// was, so there is no second copy to disagree and nothing for the owner to move after an update.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { positionOf, positionRefusal, savedPositionsOf, straightWarning, WORK_KIND_ORDER, WORK_KIND_SWITCHES, WORK_KINDS, type SavedPositions, type WorkKind } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, milestones, objectives, settings, wakes } from "../db/schema.js";
import { record } from "./activity.js";
import { releaseAnsweredKey, REPEAT_AFTER_MS } from "./card-keys.js";
import { findWikiKeeper } from "./project-brief.js";
import type { SecondOpinionSettings } from "./second-opinion.js";
import { serverCompany } from "./server-company.js";
import { DEFAULTS as SEMANTIC_DEFAULTS, type SemanticSettings } from "./wiki-semantic.js";

const keyOf = (companyId: string) => `work_kinds:${companyId}`;
export const DAILY_KEY_PREFIX = "work_kinds_daily:";
export const dailyKeyOf = (companyId: string) => `${DAILY_KEY_PREFIX}${companyId}`;

/** What a wake says when the owner turned wiki upkeep down before it started. */
export const WIKI_TURNED_DOWN = "wiki upkeep was turned down in Settings";

/** A refusal with a sentence for the owner; the route answers with `status`. */
export class WorkKindError extends Error {
  constructor(
    message: string,
    readonly status = 422,
  ) {
    super(message);
  }
}

/** The company's own row: only what the owner changed. */
export async function readSavedPositions(db: Db, companyId: string): Promise<SavedPositions> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, keyOf(companyId)));
  return savedPositionsOf(row?.value);
}

/**
 * BOS-5039: whether this kind is set to "Straight to me". Update and host alerts follow the company chosen to look
 * after this server (serverCompany); if the setting can't be read, falls back to false ("CEO first").
 */
export async function isStraightToOwner(db: Db, companyId: string, kind: "manager_cards" | "update_alerts" | "security"): Promise<boolean> {
  try {
    const targetCompanyId = kind === "update_alerts" ? ((await serverCompany(db)) ?? companyId) : companyId;
    return positionOf(kind, await readSavedPositions(db, targetCompanyId)) === "straight";
  } catch {
    return false;
  }
}

const FOURTEEN_DAYS_MS = 14 * 86_400_000;
const ANSWERED_BY_CEO_SQL = sql`(
  ${decisions.status} = 'answered'
  and (
    ${decisions.context}->'advice'->>'state' = 'handled'
    or (
      coalesce(${decisions.context}->'settled'->>'by', '') <> 'judge'
      and ${decisions.context}->'settled'->>'agentId' is not null
      and exists (
        select 1 from ${agents}
        where ${agents.id}::text = ${decisions.context}->'settled'->>'agentId'
          and ${agents.role} = 'ceo'
      )
    )
  )
)`;
const UPDATE_ALERT_CARD_SQL = sql`(${decisions.context}->'ladder'->>'kind' = 'host_warning' or ${decisions.context}->'fault'->>'kind' = 'update-wait-overdue')`;
const SECURITY_ALERT_CARD_SQL = sql`(${decisions.context}->'ladder'->>'kind' = 'github_watch')`;

/** BOS-5039: how many cards the CEO handled in the last 14 days, for the warning beside "Straight to me". */
export async function ceoHandledCardsLast14Days(db: Db, companyId: string, at: Date, kind: "manager_cards" | "update_alerts" | "security"): Promise<number> {
  const targetCompanyId = kind === "update_alerts" ? ((await serverCompany(db)) ?? companyId) : companyId;
  const since = new Date(at.getTime() - FOURTEEN_DAYS_MS).toISOString();
  const when = sql`coalesce(${decisions.answeredAt}, ${decisions.createdAt})`;
  const kindFilter = kind === "update_alerts" ? UPDATE_ALERT_CARD_SQL : kind === "security" ? SECURITY_ALERT_CARD_SQL : undefined;
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(decisions)
    .where(and(eq(decisions.companyId, targetCompanyId), ANSWERED_BY_CEO_SQL, sql`${when} >= ${since}::timestamptz`, kindFilter));
  return row?.n ?? 0;
}

/**
 * BOS-5039: raises one owner card in place of a wake-only update/host or security alert when the owner chose
 * "Straight to me". Deduplicated by `dedupeKey` when given, so a repeated pass never raises a second card.
 * Returns the new (or already-open) card's id, or null when no card could be raised.
 */
export async function raiseStraightCard(
  db: Db,
  input: { companyId: string; question: string; dedupeKey?: string; options?: string[]; recommendedOption?: string; at?: Date },
): Promise<string | null> {
  const options = input.options ?? ["Got it"];
  const recommendedOption = input.recommendedOption ?? options[0] ?? "Got it";
  if (input.dedupeKey) await releaseAnsweredKey(db, input.dedupeKey, REPEAT_AFTER_MS, input.at ?? new Date());
  const [row] = await db
    .insert(decisions)
    .values({
      companyId: input.companyId,
      kind: "question",
      question: input.question,
      options,
      recommendedOption,
      tier: "owner",
      ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
      context: { type: "question", ownerOnly: "owner_choice", ownerOnlyWhy: "you chose “Straight to me” for this kind of alert" },
      ...(input.at ? { createdAt: input.at } : {}),
    })
    .onConflictDoNothing()
    .returning({ id: decisions.id });
  if (row) return row.id;
  if (!input.dedupeKey) return null;
  const [open] = await db.select({ id: decisions.id }).from(decisions).where(and(eq(decisions.dedupeKey, input.dedupeKey), eq(decisions.status, "open"))).limit(1);
  return open?.id ?? null;
}

/** Saves one kind, merged in the database so two saves at once can't lose one another. The default is stored as nothing. */
async function writeSavedPosition(db: Db, companyId: string, kind: WorkKind, position: string) {
  const stored = position === WORK_KIND_SWITCHES[kind].default ? null : position;
  const current = sql`(case when jsonb_typeof(${settings.value}) = 'object' then ${settings.value} else '{}'::jsonb end)`;
  const value = stored ? sql`${current} || ${JSON.stringify({ [kind]: stored })}::jsonb` : sql`${current} - ${kind}::text`;
  await db
    .insert(settings)
    .values({ key: keyOf(companyId), value: stored ? { [kind]: stored } : {} })
    .onConflictDoUpdate({ target: settings.key, set: { value } });
}

/** Notes that the wiki keeper has something to do at the day's one run (work-kind-gate.ts). False when that was noted already. */
export async function markDailyWiki(db: Db, companyId: string, at: Date): Promise<boolean> {
  const set = await db.insert(settings).values({ key: dailyKeyOf(companyId), value: { askedAt: at.toISOString() } }).onConflictDoNothing().returning({ key: settings.key });
  return set.length > 0;
}

export type WorkKindView = {
  kind: WorkKind;
  label: string;
  /** The position in use now; null for a kind with no switch. */
  position: string | null;
  /** False when nothing acts on the choice yet. */
  live: boolean;
  /** Something the owner should know about the position shown. */
  note?: string;
  /** BOS-5039: warning beside "Straight to me" showing how many cards the CEO handled in the last 14 days. */
  warning?: string;
  /** BOS-5039: the 14-day count of cards the CEO handled, carried by `warning`. */
  ceoHandled14d?: number;
};

type Deps = {
  watchdog: {
    status(companyId: string): Promise<{ scrumMaster: { id: string; name: string; paused: boolean } | null }>;
    update(companyId: string, patch: { scrumMasterAgentId: string | null }): Promise<unknown>;
  };
  setCeoManagesRisk(companyId: string, on: boolean): Promise<{ changed: number }>;
  semantic: { settings(companyId: string): Promise<SemanticSettings>; setSettings(companyId: string, patch: Partial<SemanticSettings>): Promise<unknown>; reindexAll(companyId: string): Promise<unknown> };
  secondOpinion: { settings(companyId: string): Promise<SecondOpinionSettings>; setSettings(companyId: string, s: SecondOpinionSettings): Promise<unknown> };
  now?: () => Date;
};

export function workKindSettingsService(db: Db, deps: Deps) {
  const now = deps.now ?? (() => new Date());

  async function companyExists(companyId: string) {
    const [c] = await db.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId));
    if (!c) throw new WorkKindError("No such company.", 404);
  }

  async function wikiKeeper(companyId: string): Promise<{ id: string; name: string; paused: boolean } | null> {
    const keeper = await findWikiKeeper(db, companyId);
    if (!keeper) return null;
    const [a] = await db.select({ id: agents.id, name: agents.name, paused: agents.paused }).from(agents).where(eq(agents.id, keeper.id));
    return a ?? null;
  }

  async function managedMilestones(companyId: string) {
    const [n] = await db
      .select({ all: sql<number>`count(*)::int`, managed: sql<number>`(count(*) filter (where ${milestones.ceoManagesRisk}))::int` })
      .from(milestones)
      .innerJoin(objectives, eq(objectives.id, milestones.objectiveId))
      .where(eq(objectives.companyId, companyId));
    return { all: n?.all ?? 0, managed: n?.managed ?? 0 };
  }

  /** The position of a kind whose switch lives in an older store, with anything worth saying about it. */
  async function elsewhere(companyId: string, kind: WorkKind): Promise<{ position: string; note?: string }> {
    switch (kind) {
      case "stuck_watch": {
        const { scrumMaster } = await deps.watchdog.status(companyId);
        if (!scrumMaster) return { position: "boss_only" };
        return { position: "scrum_master", note: scrumMaster.paused ? `${scrumMaster.name} is the Scrum Master but is paused, so nobody is woken until you press Start next to their name on the Agents page.` : `${scrumMaster.name} is the Scrum Master.` };
      }
      case "plan_at_risk": {
        const { all, managed } = await managedMilestones(companyId);
        if (!managed) return { position: "roadmap_only" };
        return { position: "ceo_replans", ...(managed < all ? { note: `On for ${managed} of ${all} milestones.` } : {}) };
      }
      case "meaning_search":
        return { position: (await deps.semantic.settings(companyId)).enabled ? "on" : "words_only" };
      default:
        return { position: (await deps.secondOpinion.settings(companyId)).enabled ? "on" : "rules_only" };
    }
  }

  async function setElsewhere(companyId: string, kind: WorkKind, position: string, agentId?: string | null) {
    switch (kind) {
      case "stuck_watch": {
        if (position === "boss_only") return void (await deps.watchdog.update(companyId, { scrumMasterAgentId: null }));
        const current = (await deps.watchdog.status(companyId)).scrumMaster;
        if (!agentId && !current) throw new WorkKindError("First choose which agent is the Scrum Master, under Settings → Watchdog.");
        if (agentId && agentId !== current?.id) await deps.watchdog.update(companyId, { scrumMasterAgentId: agentId });
        return;
      }
      case "plan_at_risk": {
        const { all } = await managedMilestones(companyId);
        if (position === "ceo_replans" && !all) throw new WorkKindError("There is no milestone to watch yet. Add one on the Roadmap first.");
        await deps.setCeoManagesRisk(companyId, position === "ceo_replans");
        return;
      }
      case "meaning_search": {
        const s = await deps.semantic.settings(companyId);
        // The address filled in from the start is a paid service's: with no key it would look on and find nothing.
        if (position === "on" && (!s.baseUrl || !s.model || (!s.secretId && s.baseUrl === SEMANTIC_DEFAULTS.baseUrl))) throw new WorkKindError("First fill in the provider address, the model and the API key under “Semantic search” on the Wiki page. Your own server may not need a key.");
        await deps.semantic.setSettings(companyId, { enabled: position === "on" });
        // As the wiki's own settings do: pages written while it was off are read in now.
        if (position === "on" && !s.enabled) await deps.semantic.reindexAll(companyId);
        return;
      }
      default: {
        const s = await deps.secondOpinion.settings(companyId);
        if (position === "on" && (!s.baseUrl || !s.model)) throw new WorkKindError("First fill in the provider address and the model under Settings → Permissions → Second opinion.");
        await deps.secondOpinion.setSettings(companyId, { ...s, enabled: position === "on" });
      }
    }
  }

  /** Turning upkeep down also stops a wake that hasn't started; at "Once a day" its work moves to the day's run. */
  async function turnDownWaitingWiki(companyId: string, position: string) {
    const dropped = await db
      .update(wakes)
      .set({ status: "dropped", statusReason: WIKI_TURNED_DOWN })
      .where(and(eq(wakes.companyId, companyId), eq(wakes.reason, "wiki upkeep"), inArray(wakes.status, ["queued", "deferred"]), isNull(wakes.runId)))
      .returning({ id: wakes.id });
    if (position === "once_a_day" && dropped.length) await markDailyWiki(db, companyId, now());
  }

  async function current(companyId: string, kind: WorkKind, saved: SavedPositions): Promise<{ position: string | null; note?: string }> {
    const s = WORK_KIND_SWITCHES[kind];
    if (s.store === "none") return { position: null };
    if (s.store === "elsewhere") return elsewhere(companyId, kind);
    if (kind === "wiki_upkeep") {
      // Pausing the wiki keeper was the only switch before this one, and it still turns upkeep off.
      const keeper = await wikiKeeper(companyId);
      if (!keeper) return { position: positionOf(kind, saved), note: "No agent looks after the wiki, so nothing is filed whichever you choose." };
      if (keeper.paused) return { position: "off", note: `${keeper.name}, the wiki keeper, is paused, so nothing is filed until you start them again.` };
    }
    return { position: positionOf(kind, saved) };
  }

  const manyCompanies = async () => (await db.select({ id: companies.id }).from(companies).limit(2)).length > 1;

  return {
    /** Every kind the owner can see, in the shared order, with the position in use. */
    async overview(companyId: string): Promise<{ kinds: WorkKindView[] }> {
      await companyExists(companyId);
      const [saved, many] = await Promise.all([readSavedPositions(db, companyId), manyCompanies()]);
      const kinds: WorkKindView[] = [];
      for (const kind of WORK_KIND_ORDER) {
        const s = WORK_KIND_SWITCHES[kind];
        if (s.multiCompanyOnly && !many) continue;
        const extra =
          kind === "manager_cards" || kind === "update_alerts" || kind === "security"
            ? await ceoHandledCardsLast14Days(db, companyId, now(), kind).then((ceoHandled14d) => ({ ceoHandled14d, warning: straightWarning(ceoHandled14d) }))
            : {};
        kinds.push({ kind, label: WORK_KINDS[kind].label, live: s.live, ...(await current(companyId, kind, saved)), ...extra });
      }
      return { kinds };
    },

    /** Saves one kind's position. Throws WorkKindError with a sentence for the owner when it can't be set. */
    async set(companyId: string, input: { kind: string; position: string; agentId?: string | null }): Promise<{ kinds: WorkKindView[] }> {
      await companyExists(companyId);
      const refusal = positionRefusal(input.kind, input.position);
      if (refusal) throw new WorkKindError(refusal);
      const kind = input.kind as WorkKind;
      const s = WORK_KIND_SWITCHES[kind];
      if (s.multiCompanyOnly && !(await manyCompanies())) throw new WorkKindError("There is only one company on this server, so no other company can send a request.");
      const saved = await readSavedPositions(db, companyId);
      const before = (await current(companyId, kind, saved)).position;
      if (s.store === "elsewhere") {
        await setElsewhere(companyId, kind, input.position, input.agentId);
      } else {
        if (kind === "wiki_upkeep") {
          const keeper = await wikiKeeper(companyId);
          if (keeper?.paused && input.position !== "off") throw new WorkKindError(`${keeper.name}, the wiki keeper, is paused, so wiki upkeep is off. Press Start next to their name on the Agents page first.`);
        }
        await writeSavedPosition(db, companyId, kind, input.position);
        if (kind === "wiki_upkeep" && input.position !== "after_work") await turnDownWaitingWiki(companyId, input.position);
      }
      // The watchdog and the second opinion write their own line.
      if (before !== input.position && kind !== "stuck_watch" && kind !== "second_opinion") {
        const label = s.positions.find((p) => p.id === input.position)!.label;
        await record(db, { companyId, kind: "settings", summary: `Owner set “${WORK_KINDS[kind].label}” to “${label}”`, detail: { setting: "work_kinds", workKind: kind, from: before, to: input.position }, at: now() });
      }
      return this.overview(companyId);
    },
  };
}
