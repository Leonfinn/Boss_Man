// BOS-4616: who hears that the runner isn't starting Google's agy, and in what words. The CEO does, since it can move the
// agents to another model. When the CEO can't act (it is on Google itself, so the same stop holds it; or it is paused, missing
// or out of usage) a card to it would wait unread until the stop ends, so the owner gets one they can act on instead.
//
// BOS-4653: the owner gets one card and one notice per stop. The card closes while the CEO can work and is opened again if the
// CEO gets stuck again; its dedupe key stays with it until the stop is over (alert-clearing.ts check, releaseStoppedCards), so
// the next stop makes a new card. While it is open its words follow what is true now (refreshOwnerCards).
import { and, eq, inArray, isNull, like, ne, sql } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, fundingSources, runners } from "../db/schema.js";
import { record } from "./activity.js";
import { currentAgents } from "./agents.js";
import { mergeContext } from "./decision-context.js";

const OWNER_KEY = "google-agy-stopped-owner:";
export const stoppedKey = (companyId: string) => `google-agy-stopped:${companyId}`;
export const stoppedOwnerKey = (companyId: string) => `${OWNER_KEY}${companyId}`;

type CanRun = (companyId: string) => Promise<boolean>;

/** Everything that keeps the CEO from acting, so the card can give the step for each. `name` null: the company has no CEO. */
export type StuckCeo = { name: string | null; google: boolean; paused: boolean; cannotRun: boolean };

/** Why the company's CEO can't act on a card now, or null when it can. In a paused company nobody works, so its cards wait with it. */
export async function stuckCeo(db: Db, companyId: string, ceoCanRun: CanRun): Promise<StuckCeo | null> {
  const [company] = await db.select({ paused: companies.paused }).from(companies).where(eq(companies.id, companyId));
  if (!company || company.paused) return null;
  const [ceo] = await db
    .select({ name: agents.name, paused: agents.paused, provider: fundingSources.provider })
    .from(agents)
    .leftJoin(fundingSources, eq(fundingSources.id, agents.fundingSourceId))
    .where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
  if (!ceo) return { name: null, google: false, paused: false, cannotRun: false };
  const cannotRun = !(await ceoCanRun(companyId));
  if (!cannotRun && !ceo.paused) return null;
  return { name: ceo.name, google: cannotRun && ceo.provider === "google", paused: ceo.paused, cannotRun };
}

/** Closes the owner's card: the CEO can deal with it from here. Not while the company is paused, when nobody works. */
export async function ceoCanAct(db: Db, companyId: string, ceoCanRun: CanRun): Promise<boolean> {
  const [company] = await db.select({ paused: companies.paused }).from(companies).where(eq(companies.id, companyId));
  return !!company && !company.paused && !(await stuckCeo(db, companyId, ceoCanRun));
}

/** The company's current agents set to run on Google: the ones a stop keeps waiting. */
export async function googleAgents(db: Db, companyId: string): Promise<Array<{ id: string; name: string }>> {
  const current = await currentAgents(db, companyId);
  if (!current.length) return [];
  const googleIds = new Set(
    (
      await db
        .select({ id: fundingSources.id })
        .from(fundingSources)
        .where(eq(fundingSources.provider, "google"))
    ).map((r) => r.id),
  );
  return current
    .filter((a) => a.fundingSourceId && googleIds.has(a.fundingSourceId))
    .map((a) => ({ id: a.id, name: a.name }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The owner's steps, by the names on the Agents page. */
const moveSteps = (name: string | null) =>
  `on the Agents page, open the menu on ${name ? `${name}'s row and press Edit ${name}` : "the agent's row and press Edit"}, choose an Agent other than Antigravity (Google), choose a Model, check the account shown under Paid from, then press Save`;

/** The card's words, for the CEO (`stuck` null) or for the owner. */
export function googleStoppedText(reason: string, waiting: string[], stuck: StuckCeo | null): string {
  const start = `${reason} Waiting here: ${waiting.join(", ")}. Signing in to Google again doesn't help.`;
  const end = "This card closes by itself once the runner starts Google's tool again";
  const endNoCeo = `${end}, or once no agent here is on Google.`;
  if (!stuck) return `${start} If their work can't wait, move them to another model. ${endNoCeo}`;
  const ownerEnd = `${end}, once no agent here is on Google, or once the CEO can work.`;
  const { name } = stuck;
  if (stuck.google) {
    const both = stuck.paused ? ` Then, on the same page, press Start on ${name}'s row, since it is paused too.` : "";
    const others = waiting.length > 1 ? " The CEO can then move the others." : "";
    return `${start} Your CEO, ${name}, is ${waiting.length > 1 ? "one of them" : "the one waiting"}${stuck.paused ? " and is paused too" : ""}, so it can't deal with this and you are told instead. To get work going again, move the CEO off Google: ${moveSteps(name)}.${both}${others} ${ownerEnd}`;
  }
  const move = "move each waiting agent to another model";
  const cantWait = `If the work can't wait, ${move}: ${moveSteps(null)}.`;
  if (name === null) return `${start} This company has no CEO, so you are told instead. ${cantWait} ${endNoCeo}`;
  if (stuck.cannotRun) {
    const why = stuck.paused ? "is paused, and couldn't work if you started it" : "can't work right now";
    return `${start} Your CEO, ${name}, ${why}: its account has reached a usage limit, or was refused because of its sign-in, key or credit. So you are told instead. ${cantWait} ${ownerEnd}`;
  }
  return `${start} Your CEO, ${name}, is paused, so you are told instead. To let the CEO deal with it, press Start on ${name}'s row on the Agents page. Or ${move} yourself: ${moveSteps(null)}. ${ownerEnd}`;
}

const reword = async (db: Db, id: string, was: string, question: string) => {
  if (was !== question) await db.update(decisions).set({ question }).where(and(eq(decisions.id, id), eq(decisions.status, "open")));
};

/**
 * The owner's card of the stop that is on, if it has one: reworded while open, opened again when Boss Man closed it because the
 * CEO could work. The row keeps its notice, so the owner isn't told twice. False: there is no card yet, or a person dealt with it;
 * the raise then follows the rule for every answered alert (card-keys.ts, BOS-4788: quiet for a day, then a new card).
 */
export async function ownerCardAgain(db: Db, companyId: string, question: string): Promise<boolean> {
  const [card] = await db.select({ id: decisions.id, status: decisions.status, question: decisions.question }).from(decisions).where(eq(decisions.dedupeKey, stoppedOwnerKey(companyId))).limit(1);
  if (!card) return false;
  if (card.status === "open") {
    await reword(db, card.id, card.question, question);
    return true;
  }
  const [back] = await db
    .update(decisions)
    .set({ status: "open", answeredAt: null, question, context: sql`${mergeContext({})} - 'withdrawn'` })
    .where(and(eq(decisions.id, card.id), eq(decisions.status, "withdrawn"), sql`${decisions.context}->'withdrawn'->>'by' = 'system'`))
    .returning({ id: decisions.id });
  if (!back) return false;
  await record(db, { companyId, kind: "decision_reopened", summary: `Boss Man opened "${question.slice(0, 120)}" again: the CEO can't deal with it after all` });
  return true;
}

/** Rewords every open owner card whose facts changed (the CEO was moved off Google, started or paused; an agent moved). No notice. */
export async function refreshOwnerCards(db: Db, ceoCanRun: CanRun): Promise<void> {
  const open = await db
    .select({ id: decisions.id, companyId: decisions.companyId, question: decisions.question, stop: runners.agyStopReason })
    .from(decisions)
    .innerJoin(runners, eq(runners.companyId, decisions.companyId))
    .where(and(eq(decisions.status, "open"), like(decisions.dedupeKey, `${OWNER_KEY}%`)));
  for (const card of open) {
    if (!card.stop) continue;
    const waiting = await googleAgents(db, card.companyId);
    const stuck = await stuckCeo(db, card.companyId, ceoCanRun);
    if (stuck && waiting.length) await reword(db, card.id, card.question, googleStoppedText(card.stop, waiting.map((a) => a.name), stuck));
  }
}

/** A stop is over (or a new one begins): its closed and answered cards let go of their keys, so the next stop makes a new card. */
export async function releaseStoppedCards(db: Db, companyId: string): Promise<void> {
  await db
    .update(decisions)
    .set({ dedupeKey: null })
    .where(and(inArray(decisions.dedupeKey, [stoppedKey(companyId), stoppedOwnerKey(companyId)]), ne(decisions.status, "open")));
}
