// BOS-3181: an agent that already has an open question card on a ticket must say how a new one relates to it.
// Spotting a repeat by its wording (similarQuestion) is beaten by a reworded card, which is what happened on BOS-3053:
// the card checker refused the steps, the agent reworded the card, and each version stayed open. The rule here does not
// read words. The raise is refused unless it names the card it replaces, or says in at least ALSO_OPEN_MIN characters
// why both cards are needed (two real questions on one ticket: BOS-149, BOS-195).
import { and, eq, sql } from "drizzle-orm";
import { actsNext, ageWords, ticketRef, type ActsNextRung } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, decisions, tickets } from "../db/schema.js";

/** The fewest characters an alsoOpen reason may have: a sentence, not a word. */
export const ALSO_OPEN_MIN = 20;

export type OpenCard = { id: string; question: string; tier: "ceo" | "owner"; createdAt: Date; context: unknown };

/** The open question cards `agentId` raised on `ticketId` (plan cards and other kinds are not asks to the owner). */
export async function openQuestionCardsOnTicket(db: Db, companyId: string, agentId: string, ticketId: string): Promise<OpenCard[]> {
  const rows = await db
    .select({ id: decisions.id, question: decisions.question, tier: decisions.tier, createdAt: decisions.createdAt, context: decisions.context })
    .from(decisions)
    .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), eq(decisions.raisedByAgentId, agentId), eq(decisions.kind, "question"), sql`${decisions.context}->>'type' = 'question'`, sql`${decisions.context}->>'plan' is null`, sql`${decisions.context}->>'ticketId' = ${ticketId}`));
  return rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
}

export type MyOpenCard = OpenCard & { ref: string | null; ticketTitle: string | null; plan: boolean; forAgentId: string | null; recheck: string | null };

/**
 * BOS-3182: every open card `agentId` raised that it can still take back (a question card from raise_decision, or a plan
 * card), oldest first, with the ticket each is about. Flow cards that also record an agent (sign-off, permission, deploy)
 * are not listed: withdraw_decision refuses them, so they are not the agent's to track.
 */
export async function myOpenCards(db: Db, companyId: string, agentId: string): Promise<MyOpenCard[]> {
  const rows = await db
    .select({ id: decisions.id, question: decisions.question, tier: decisions.tier, createdAt: decisions.createdAt, context: decisions.context, kind: decisions.kind, forAgentId: decisions.forAgentId, recheckStage: decisions.recheckStage })
    .from(decisions)
    .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open"), eq(decisions.raisedByAgentId, agentId)));
  const mine = rows.filter((r) => {
    const c = r.context as { type?: string; plan?: boolean } | null;
    return (r.kind === "question" && c?.type === "question") || (c?.plan === true && (c.type === "question" || c.type === "permission"));
  });
  const prefix = (await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, companyId)))[0]?.prefix;
  const out: MyOpenCard[] = [];
  for (const r of mine) {
    const ticketId = (r.context as { ticketId?: string | null }).ticketId ?? null;
    const [t] = ticketId ? await db.select({ number: tickets.number, title: tickets.title }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, companyId))) : [];
    out.push({ id: r.id, question: r.question, tier: r.tier, createdAt: r.createdAt, context: r.context, ref: t ? ticketRef(prefix, t.number) : null, ticketTitle: t?.title ?? null, plan: (r.context as { plan?: boolean }).plan === true, forAgentId: r.forAgentId, recheck: r.recheckStage });
  }
  return out.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
}

/** What `withdraw_decision action list` answers: one line per open card, or a sentence saying there are none. */
export function myOpenCardsText(cards: MyOpenCard[], at: Date): string {
  if (cards.length === 0) return "You have no open decision cards. Anything you raised has been answered, withdrawn or closed.";
  const lines = cards.map((c) => {
    const about = c.ref ? `${c.ref} "${c.ticketTitle ?? ""}"` : "no ticket";
    const kind = c.plan ? "plan card" : "question card";
    const place = c.plan && c.tier === "ceo" && c.forAgentId ? "with the plan approver" : whereItSits(c, at);
    const recheck = c.recheck === "author" ? "; being re-checked: confirm or withdraw it" : c.recheck ? "; being re-checked by someone else" : "";
    return `- ${c.id}: ${kind} about ${about}: "${firstLine(c.question)}" (${ageWords(Math.max(0, at.getTime() - c.createdAt.getTime()))} old, ${place}${recheck})`;
  });
  return [`You have ${cards.length} open decision card${cards.length === 1 ? "" : "s"}:`, ...lines, "Reword a card with raise_decision replaces, never by raising another; take one back with withdraw_decision (action withdraw)."].join("\n");
}

/** The first line of a card's question, without the record line a server-written head may add, cut to fit a list. */
function firstLine(question: string): string {
  const line = question.split("\n").map((l) => l.trim()).find((l) => l && !l.startsWith("Boss Man's record says")) ?? question.trim();
  return line.length > 100 ? `${line.slice(0, 99)}…` : line;
}

/** Where the card sits (BOS-3447: actsNext's answer): with the CEO until the time its ladder hands it on, or on the owner's queue. */
function whereItSits(card: OpenCard, at: Date): string {
  const ladder = (card.context as { ladder?: { rung?: string; since?: string; minutes?: number; planBy?: string; planRung?: ActsNextRung } }).ladder;
  // A card on the CEO's rung only counts while its tier says the CEO has it; anything else sits on the owner's queue, as before.
  const rung: ActsNextRung = card.tier === "ceo" && ladder?.rung === "ceo" ? "ceo" : "owner";
  return actsNext({ open: true, rung, planBy: ladder?.planBy, planRung: ladder?.planRung, since: ladder?.since, minutes: ladder?.minutes }, at).where;
}

/** One line per open card: id, first line, age and place. */
export function openCardLines(cards: OpenCard[], at: Date): string[] {
  return cards.map((c) => `- ${c.id}: "${firstLine(c.question)}" (${ageWords(Math.max(0, at.getTime() - c.createdAt.getTime()))} old, ${whereItSits(c, at)})`);
}

/**
 * Why a raise is refused, or null when it may go ahead. `replaces` is the already-resolved id of the card the new one
 * replaces; `alsoOpen` is the agent's own reason. Naming a card that is not among the open ones on this ticket does not
 * pass: the agent has to say what happens to the cards that are.
 */
export function secondOpenCardRefusal(open: OpenCard[], input: { replaces?: string | string[]; alsoOpen?: string }, at: Date): string | null {
  if (open.length === 0) return null;
  // BOS-3183: replaces may be a list; naming any one open card on this ticket is enough to pass.
  const named = typeof input.replaces === "string" ? [input.replaces] : (input.replaces ?? []);
  if (named.some((id) => open.some((c) => c.id === id))) return null;
  const reason = input.alsoOpen?.trim() ?? "";
  if (reason.length >= ALSO_OPEN_MIN) return null;
  const list = openCardLines(open, at).join("\n");
  const one = open.length === 1;
  const short = reason ? ` Your alsoOpen is ${reason.length} characters; it needs at least ${ALSO_OPEN_MIN}.` : "";
  const wrongReplaces = input.replaces ? ` The card you named in replaces is not one of them.` : "";
  return [
    `You already have ${one ? "an open question card" : `${open.length} open question cards`} on this ticket, so this card was not raised:`,
    list,
    `If this card is the same ask, reworded or corrected, raise it again with replaces set to ${one ? "that card's id" : "the id of the card it corrects"}: the old card closes as superseded and the owner sees only the new one.${wrongReplaces}`,
    `If it is a different question that needs its own answer, raise it again with alsoOpen saying why both are needed (at least ${ALSO_OPEN_MIN} characters).${short}`,
    "If the older card is no longer needed, withdraw it first (withdraw_decision). Don't raise a third card to be safe: the owner is shown every open one.",
  ].join("\n");
}
