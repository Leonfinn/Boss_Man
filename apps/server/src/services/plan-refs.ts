// BOS-3953: a CEO plan line (a milestone's, or a ticket's) is checked against the live cards and tickets it names.
//
// On 7 Dec the Roadmap said card ad04bd56 was waiting on the owner. It had been answered on 3 Dec: the plan was saved
// exactly as typed, and nothing looked at it again. One helper, planRefs(), reads the cards and ticket numbers a plan
// names; three callers use it, and nothing is stored (so there is no flag to keep in sync):
//   - planSaveCheck(): on save, a plan naming a card that is no longer open is refused, a done ticket is a warning, and the
//     settled-facts lint runs over the text (roadmap set_plan, update_ticket ceoPlan).
//   - planLiveNote(): when shown, the Roadmap and the ticket page add "Out of date: card <id> closed <date>" and the
//     live state of each ticket the plan names.
//   - plansNamingCard() and notifyCeoPlansCardClosed(): when a card closes (answered, withdrawn or closed by Boss Man),
//     the plans that name it, so the CEO is told once to rewrite or clear them.
// planRefs() is written so card questions and owner-visible state notes can call it later; that is not part of this ticket.
import { and, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { settledFactRefusal, stateWordsInSentence } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, milestones, objectives, tickets } from "../db/schema.js";
import { CARD_REF } from "./owner-todo.js";

/** The most refs one plan is looked up for: a plan is a few lines, so more than this is not a plan. */
const MAX_REFS = 20;

const TICKET_REF = /\b([A-Za-z][A-Za-z0-9]{0,9})-(\d{1,9})\b/g;

/** What a plan names: card refs (8 or more hex digits, as a reply quotes them) and ticket numbers of the company's prefix. */
export type PlanRefs = { cards: string[]; tickets: number[] };

/** The cards (by CARD_REF) and the BOS-n tickets a plan names. `prefix` is the company's ticket prefix (BOS). */
export function planRefs(text: string, prefix: string | null = null): PlanRefs {
  const cards = [...new Set([...text.matchAll(CARD_REF)].map((m) => m[0].toLowerCase()).filter((r) => r.replace(/-/g, "").length >= 8))].slice(0, MAX_REFS); // local to one call, gone when it returns
  const want = (prefix || "T").toLowerCase();
  const nums = [...new Set([...text.matchAll(TICKET_REF)].filter((m) => m[1]!.toLowerCase() === want).map((m) => Number(m[2])))].slice(0, MAX_REFS); // local to one call, gone when it returns
  return { cards, tickets: nums };
}

export type PlanCard = { id: string; status: "open" | "answered" | "withdrawn"; answer: string | null; closedAt: Date | null };

/** The company's cards whose id starts with each ref (a full id or an 8+ character prefix); a ref that matches no card (a commit hash, a date) is dropped. */
export async function cardsNamed(db: Db, companyId: string, refs: string[]): Promise<PlanCard[]> {
  const out: PlanCard[] = [];
  for (const ref of refs.slice(0, MAX_REFS)) {
    const rows = await db
      .select({ id: decisions.id, status: decisions.status, answer: decisions.answer, closedAt: decisions.answeredAt })
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), sql`replace(${decisions.id}::text, '-', '') like ${`${ref.replace(/-/g, "")}%`}`))
      .limit(3);
    for (const r of rows) if (!out.some((o) => o.id === r.id)) out.push(r);
  }
  return out;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "3 Dec", in UTC (the server's own clock; the plan line has no time zone to ask). */
const dayOf = (d: Date | null): string => (d ? `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}` : "an earlier day");

type TicketLive = { number: number; ref: string; state: string };

async function companyPrefix(db: Db, companyId: string): Promise<string | null> {
  const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, companyId));
  return c?.prefix ?? null;
}

async function ticketsNamed(db: Db, companyId: string, prefix: string | null, numbers: number[]): Promise<TicketLive[]> {
  if (!numbers.length) return [];
  const rows = await db.select({ number: tickets.number, state: tickets.systemState, outcome: tickets.outcome }).from(tickets).where(and(eq(tickets.companyId, companyId), inArray(tickets.number, numbers), isNotNull(tickets.number)));
  return rows.map((r) => ({ number: r.number!, ref: `${prefix || "T"}-${r.number}`, state: r.state === "done" && r.outcome === "cancelled" ? "cancelled" : r.state }));
}

/** The refusal a plan naming a closed card is given; the wording of waitsOn addCards, plus the way out. */
const closedCardRefusal = (cards: PlanCard[]): string =>
  `Not saved. This plan names ${cards.length === 1 ? "card" : "cards"} ${cards.map((c) => `${c.id.slice(0, 8)} (${c.status === "answered" ? "answered" : "withdrawn"} ${dayOf(c.closedAt)})`).join(", ")}, already answered or closed, so nothing waits on ${cards.length === 1 ? "it" : "them"}: the owner would be told about a to-do that no longer exists. Read the answer (decisions read) and act on it. If you mean it was settled, say so without the id ("the owner settled it on ${dayOf(cards[0]!.closedAt)}"), or take the line out.`;

/**
 * On save: `refusal` when the plan names a card that is not open or uses wording the owner has ruled out (the
 * settled-facts lint, the same one an update_ticket body gets), and `warning` (text for the reply, or "") when it names a
 * ticket that is already done. A ref that matches no card is left alone: it is a commit hash or a number, not a card.
 */
export async function planSaveCheck(db: Db, companyId: string, text: string): Promise<{ refusal: string | null; warning: string }> {
  const settled = settledFactRefusal([text], { how: "ticket" });
  if (settled) return { refusal: settled.replace("This ticket text", "This plan"), warning: "" };
  const prefix = await companyPrefix(db, companyId);
  const refs = planRefs(text, prefix);
  const closed = (await cardsNamed(db, companyId, refs.cards)).filter((c) => c.status !== "open");
  if (closed.length) return { refusal: closedCardRefusal(closed), warning: "" };
  const done = (await ticketsNamed(db, companyId, prefix, refs.tickets)).filter((t) => t.state === "done" || t.state === "cancelled");
  return { refusal: null, warning: done.length ? ` Heads-up: ${done.map((t) => `${t.ref} is ${t.state === "cancelled" ? "already cancelled" : "already done"}`).join(", ")}, so the plan should not say ${done.length === 1 ? "it is" : "they are"} still open.` : "" };
}

/**
 * When shown: what to add after the plan text, or "" when nothing needs saying. A card the plan names that is no longer
 * open reads "Out of date: card ad04bd56 closed 3 Dec."; each ticket it names reads with its live state. Nothing is stored.
 */
export async function planLiveNote(db: Db, companyId: string, text: string | null | undefined): Promise<string> {
  if (!text?.trim()) return "";
  const prefix = await companyPrefix(db, companyId);
  const refs = planRefs(text, prefix);
  if (!refs.cards.length && !refs.tickets.length) return "";
  const closed = (await cardsNamed(db, companyId, refs.cards)).filter((c) => c.status !== "open");
  const live = await ticketsNamed(db, companyId, prefix, refs.tickets);
  const parts: string[] = [];
  for (const c of closed) parts.push(`Out of date: card ${c.id.slice(0, 8)} closed ${dayOf(c.closedAt)}.`);
  if (live.length) parts.push(`Now: ${live.sort((a, b) => a.number - b.number).map((t) => `${t.ref} ${stateWordsInSentence(t.state)}`).join(", ")}.`);
  return parts.length ? ` (${parts.join(" ")})` : "";
}

/** The plan text with its live note after it, for the Roadmap and the ticket page; null stays null. */
export async function planShown(db: Db, companyId: string, text: string | null | undefined): Promise<string | null> {
  if (!text) return text ?? null;
  return `${text}${await planLiveNote(db, companyId, text)}`;
}

export type PlanNamingCard = { kind: "milestone" | "ticket"; title: string; ref: string | null };

/**
 * The plans (milestones' and tickets') of this company that name a card, by its full id or its 8-character prefix. The
 * query narrows by the prefix text; planRefs() then confirms the plan names it as a card ref, so a longer hex run that only
 * contains the prefix is not counted.
 */
export async function plansNamingCard(db: Db, companyId: string, cardId: string): Promise<PlanNamingCard[]> {
  const hex = cardId.toLowerCase().replace(/-/g, "");
  const named = (plan: string | null, prefix: string | null) => !!plan && planRefs(plan, prefix).cards.some((r) => r.replace(/-/g, "").length >= 8 && hex.startsWith(r.replace(/-/g, "")));
  const prefix = await companyPrefix(db, companyId);
  const like = `%${cardId.slice(0, 8)}%`;
  const out: PlanNamingCard[] = [];
  const ms = await db
    .select({ title: milestones.title, plan: milestones.ceoPlan })
    .from(milestones)
    .innerJoin(objectives, eq(objectives.id, milestones.objectiveId))
    .where(and(eq(objectives.companyId, companyId), isNotNull(milestones.ceoPlan), sql`${milestones.ceoPlan} ilike ${like}`));
  for (const m of ms) if (named(m.plan, prefix)) out.push({ kind: "milestone", title: m.title, ref: null });
  const ts = await db
    .select({ title: tickets.title, number: tickets.number, plan: tickets.ceoPlan })
    .from(tickets)
    .where(and(eq(tickets.companyId, companyId), ne(tickets.systemState, "done"), isNotNull(tickets.ceoPlan), sql`${tickets.ceoPlan} ilike ${like}`));
  for (const t of ts) if (named(t.plan, prefix)) out.push({ kind: "ticket", title: t.title, ref: t.number ? `${prefix || "T"}-${t.number}` : null });
  return out;
}

/** How a card closed, in words the CEO reads in the wake note. */
export type PlanCardClose = { how: "answered" | "withdrawn" | "closed by Boss Man"; detail: string };

/** A wake hook with the same shape as the decisions service's and the scheduler's notify. */
export type PlanWake = (input: { agentId: string; reason: string; priority?: number; note: string }) => Promise<unknown>;

// Wired once by app.ts to scheduler.notify, so every close path can wake the CEO without threading a hook through each service.
// shortcut: one hook per process, set at start-up; lost on restart, harmless because start-up registers it again.
let planWake: PlanWake | null = null;

export function setPlanWakeHook(hook: PlanWake | null) {
  planWake = hook;
}

/** The one wake note for the CEO when a card named in plans closes; null when no plan names it. */
export function planCardClosedNote(cardId: string, close: PlanCardClose, plans: PlanNamingCard[]): string | null {
  if (!plans.length) return null;
  const id = cardId.slice(0, 8);
  const detail = close.detail.replace(/\s+/g, " ").trim().slice(0, 200) || close.how;
  const how = `${close.how}: ${detail}`;
  const lines = plans.slice(0, 5).map((p) => `Your plan for ${p.kind === "milestone" ? `the milestone "${p.title}"` : `${p.ref ?? "a ticket"} "${p.title}"`} names card ${id}, which just closed (${how}).`);
  const kinds = new Set(plans.map((p) => p.kind));
  const howTo = kinds.size > 1 ? "roadmap set_plan or update_ticket ceoPlan" : kinds.has("milestone") ? "roadmap set_plan" : "update_ticket ceoPlan";
  return `${lines.join("\n")}${plans.length > 5 ? `\n(${plans.length - 5} more plans name it too.)` : ""}\nRewrite or clear ${plans.length === 1 ? "it" : "them"} (${howTo}, plan null clears): until then the owner is shown the plan marked "Out of date".`;
}

/**
 * Shared close hook: when a card closes, wake the CEO once if any milestone or ticket plan names it. Call it only after
 * the close has committed (so a retry or a second close path finds nothing to close and cannot wake twice). `wake`
 * overrides the module hook where a service has its own; without either hook nothing is sent.
 */
export async function notifyCeoPlansCardClosed(
  db: Db,
  companyId: string,
  cardId: string,
  close: PlanCardClose,
  opts?: { wake?: PlanWake | null; log?: (message: string) => void },
): Promise<boolean> {
  const wake = opts?.wake !== undefined ? opts.wake : planWake;
  if (!wake) return false;
  try {
    const plans = await plansNamingCard(db, companyId, cardId);
    const note = planCardClosedNote(cardId, close, plans);
    if (!note) return false;
    const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
    if (!ceo) return false;
    await wake({ agentId: ceo.id, reason: "decision answered", priority: 3, note });
    return true;
  } catch (err) {
    opts?.log?.(`looking for CEO plans that name card ${cardId} failed: ${(err as Error).message}`);
    return false;
  }
}
