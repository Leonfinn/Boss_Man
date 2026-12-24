// BOS-4616: who hears that the runner isn't starting Google's agy, and in what words. The CEO does, since it can move the
// agents to another model. When the CEO can't act (it is on Google itself, so the same stop holds it; or it is paused, missing
// or out of usage) a card to it would wait unread until the stop ends, so the owner gets one they can act on instead.
import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { agents, companies, fundingSources } from "../db/schema.js";

export type StuckCeo = { name: string | null; why: "google" | "paused" | "missing" | "cannot_run" };

/** Why the company's CEO can't act on a card now, or null when it can. In a paused company nobody works, so its cards wait with it. */
export async function stuckCeo(db: Db, companyId: string, ceoCanRun: (companyId: string) => Promise<boolean>): Promise<StuckCeo | null> {
  const [company] = await db.select({ paused: companies.paused }).from(companies).where(eq(companies.id, companyId));
  if (!company || company.paused) return null;
  const [ceo] = await db
    .select({ name: agents.name, paused: agents.paused, provider: fundingSources.provider })
    .from(agents)
    .leftJoin(fundingSources, eq(fundingSources.id, agents.fundingSourceId))
    .where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
  if (!ceo) return { name: null, why: "missing" };
  const cannotRun = !(await ceoCanRun(companyId));
  if (cannotRun && ceo.provider === "google") return { name: ceo.name, why: "google" };
  if (ceo.paused) return { name: ceo.name, why: "paused" };
  return cannotRun ? { name: ceo.name, why: "cannot_run" } : null;
}

/** Closes the owner's card: the CEO can deal with it from here. Not while the company is paused, when nobody works. */
export async function ceoCanAct(db: Db, companyId: string, ceoCanRun: (companyId: string) => Promise<boolean>): Promise<boolean> {
  const [company] = await db.select({ paused: companies.paused }).from(companies).where(eq(companies.id, companyId));
  return !!company && !company.paused && !(await stuckCeo(db, companyId, ceoCanRun));
}

/** The owner's steps, by the names on the Agents page. */
const moveSteps = (name: string | null) =>
  `on the Agents page, open the menu on ${name ? `${name}'s row and press Edit ${name}` : "the agent's row and press Edit"}, choose an Agent other than Antigravity (Google), a Model and a Paid from account, then press Save`;

/** The card's words, for the CEO (`stuck` null) or for the owner. */
export function googleStoppedText(reason: string, waiting: string[], stuck: StuckCeo | null): string {
  const start = `${reason} Waiting here: ${waiting.join(", ")}. Signing in to Google again doesn't help.`;
  const end = "This card closes by itself once the runner starts Google's tool again";
  if (!stuck) return `${start} If their work can't wait, move them to another model. ${end}.`;
  if (stuck.why === "google") {
    return `${start} Your CEO, ${stuck.name}, is one of them, so it can't deal with this and you are told instead. To get work going again, move the CEO off Google: ${moveSteps(stuck.name)}. The CEO can then move the others. ${end}, or once the CEO can work.`;
  }
  const why = stuck.why === "missing" ? "This company has no CEO" : stuck.why === "paused" ? `Your CEO, ${stuck.name}, is paused` : `Your CEO, ${stuck.name}, can't run right now either (its usage or sign-in)`;
  return `${start} ${why}, so you are told instead. If their work can't wait, move each one to another model: ${moveSteps(null)}. ${end}, or once the CEO can work.`;
}
