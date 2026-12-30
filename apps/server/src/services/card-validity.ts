// One ordered validity table for the cards agents raise (BOS-1193, DR-054). A card the owner sees has been
// checked: when Boss Man can see from live rows that a card is dead, it closes it by itself, with the reason
// in the card's history, instead of flagging it and leaving the owner to work it out. The first row that
// matches wins:
//   0. an owner-only question card (BOS-1755): never closed by this table; it stays open, labelled once its ticket
//      is finished, merged or cancelled. The ticket itself can't finish while the card is open (openHoldingCard).
//   1. its ticket is done or cancelled          4. a plan card, and the plan was approved on another card
//   2. its ticket is merged                     5. a plan card, and a newer plan card replaces it
//   3. a plan card, and the ticket is in review (clearsWhen, row 6, stays in alert-clearing.ts)
// Closing never counts as an answer, never touches an approval already given (BOS-371, `planApprovedAt` is only
// read), and is conditional on the card still being open, so an owner answer that races it leaves one outcome.
import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { linkWords } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { decisions, engagements, runs, ticketDependencies, tickets } from "../db/schema.js";
import { systemMoveTicket } from "./ticket-transition.js";
import { openBlockers } from "./ticket-links.js";
import { mergeContext } from "./decision-context.js";
import { record } from "./activity.js";
import { revokeApproveTokens } from "./approve-tokens.js";
import { releaseClearedKey } from "./card-keys.js";
import { leaveClosedNotice, systemClosedNotice } from "./closed-notice.js";
import { notifyCeoPlansCardClosed } from "./plan-refs.js";
import type { NotifyInput } from "./notifications.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The cards this table judges: an agent's own question or plan, never a card Boss Man raised itself (the ladder) or a sign-off. */
export const checkableCard = sql`(${decisions.raisedByAgentId} is not null and ${decisions.context}->'ladder' is null and (${decisions.context}->>'type' in ('question', 'engagement') or (${decisions.context}->>'type' = 'permission' and ${decisions.context}->>'plan' = 'true')))`;

type CardRow = { id: string; companyId: string; createdAt: Date; question: string; context: unknown };

type Ctx = { type?: string; ownerOnly?: unknown; ownerMustDo?: unknown; keptOpen?: unknown; plan?: boolean; ticketId?: string; runId?: string; criterionIndexes?: unknown; steps?: unknown; setsUp?: unknown; engagementId?: string; ladder?: { ticketId?: string | null } };

/** The same cards as `checkableCard`, for a row already in hand (answering and phone approve). */
export function isCheckableCard(d: { raisedByAgentId: string | null; context: unknown }): boolean {
  const c = d.context as Ctx;
  if (!d.raisedByAgentId || c.ladder) return false;
  return c.type === "question" || c.type === "engagement" || (c.type === "permission" && c.plan === true);
}

/** True when this plan or permission card's run is still alive: that run is waiting on the answer, so only its own end closes the card. */
export async function holdsLiveRun(db: Db, context: unknown): Promise<boolean> {
  return (await cardsHoldingLiveRun(db, [{ id: "", context }])).size > 0;
}

/** The ids of the cards for which holdsLiveRun is true, in one read however many cards there are. */
export async function cardsHoldingLiveRun(db: Db, cards: Array<Pick<CardRow, "id" | "context">>): Promise<Set<string>> {
  const runOf = new Map<string, string>(); // not state: local to this call
  for (const d of cards) {
    const c = d.context as Ctx;
    if (c.type === "permission" && typeof c.runId === "string" && UUID_RE.test(c.runId)) runOf.set(d.id, c.runId.toLowerCase());
  }
  if (!runOf.size) return new Set();
  const live = new Set((await db.select({ id: runs.id }).from(runs).where(and(inArray(runs.id, [...new Set(runOf.values())]), isNull(runs.endedAt)))).map((r) => r.id));
  return new Set([...runOf].filter(([, runId]) => live.has(runId)).map(([id]) => id));
}

/**
 * A question card marked as the owner's alone (ownerOnly kind or ownerMustDo), BOS-1755.
 * Note: ownerMustDo cards are kept open here but do not hold a merge (ownerOnlyQuestionSql reads ownerOnly only),
 * so a finished ticket's ownerMustDo card without steps now never closes on its own.
 */
export function isOwnerOnly(c: { type?: string; ownerOnly?: unknown; ownerMustDo?: unknown }): boolean {
  return c.type === "question" && (!!c.ownerOnly || c.ownerMustDo === true);
}

/** The tickets a card is about: the one it names, else the ones it holds up. */
export async function cardTickets(db: Db, d: CardRow) {
  return (await ticketsOfCards(db, [d])).get(d.id) ?? [];
}

/** cardTickets for many cards, in at most two reads however many there are. A card about no ticket has no entry. */
export async function ticketsOfCards(db: Db, cards: Array<Pick<CardRow, "id" | "companyId" | "context">>) {
  const idsOf = new Map<string, Set<string>>(); // not state: local to this call
  const unnamed: string[] = [];
  for (const d of cards) {
    const named = (d.context as Ctx).ticketId ?? (d.context as Ctx).ladder?.ticketId;
    if (typeof named === "string" && UUID_RE.test(named)) idsOf.set(d.id, new Set([named.toLowerCase()]));
    else unnamed.push(d.id);
  }
  if (unnamed.length) {
    const held = await db.select({ card: ticketDependencies.blockerDecisionId, id: ticketDependencies.blockedTicketId }).from(ticketDependencies).where(inArray(ticketDependencies.blockerDecisionId, unnamed));
    for (const h of held) if (h.card && h.id) idsOf.set(h.card, (idsOf.get(h.card) ?? new Set<string>()).add(h.id));
  }
  const ids = [...new Set([...idsOf.values()].flatMap((s) => [...s]))];
  const rows = ids.length
    ? await db.select({ id: tickets.id, companyId: tickets.companyId, number: tickets.number, title: tickets.title, state: tickets.systemState, outcome: tickets.outcome, mergeCommit: tickets.mergeCommit, planApprovedAt: tickets.planApprovedAt }).from(tickets).where(inArray(tickets.id, ids)).orderBy(tickets.number)
    : [];
  const out = new Map<string, typeof rows>(); // not state: local to this call
  for (const d of cards) {
    const mine = idsOf.get(d.id);
    const about = mine ? rows.filter((t) => mine.has(t.id) && t.companyId === d.companyId) : [];
    if (about.length) out.set(d.id, about);
  }
  return out;
}

/**
 * BOS-4818: why a plan card is dead because a later plan was sent on its ticket, or null. It holds even while the older
 * card's run is still going, so an older plan never becomes the approved one over a newer one.
 */
export async function replacedPlanReason(db: Db, d: CardRow): Promise<string | null> {
  const c = d.context as Ctx;
  if (c.plan !== true || typeof c.ticketId !== "string") return null;
  const [newer] = await db
    .select({ id: decisions.id })
    .from(decisions)
    .where(and(eq(decisions.companyId, d.companyId), inArray(decisions.status, ["open", "answered"]), ne(decisions.id, d.id), sql`${decisions.createdAt} > ${d.createdAt}`, sql`${decisions.context}->>'ticketId' = ${c.ticketId}`, sql`${decisions.context}->>'plan' = 'true'`, sql`${decisions.context}->>'type' in ('permission', 'question')`))
    .limit(1);
  return newer ? `superseded by ${newer.id}` : null;
}

/**
 * Why this card is dead, in plain words, or null while it is valid. `skipLive` leaves out a permission card whose run is alive.
 * A question card that is how the owner checks a merged ticket (a criterion, steps or an add-on setup) outlives its ticket's merge by design.
 */
export async function cardInvalidReason(db: Db, d: CardRow): Promise<string | null> {
  const c = d.context as Ctx;
  const isPlan = c.plan === true;
  if (c.type === "engagement" && typeof c.engagementId === "string") {
    // The owner's approval row lives only while the engagement still waits for it; a withdrawn or declined one is over.
    const [e] = await db.select({ status: engagements.status }).from(engagements).where(eq(engagements.id, c.engagementId));
    return !e || e.status === "requested" || e.status === "countered" ? null : `the engagement is ${e.status.replace("_", " ")}`;
  }
  if (await holdsLiveRun(db, d.context)) return replacedPlanReason(db, d);
  const ts = await cardTickets(db, d);
  const afterMerge = !isPlan && (c.criterionIndexes !== undefined || c.steps !== undefined || c.setsUp !== undefined);
  // BOS-1755: a card only the owner can answer is never closed because its ticket finished: the owner may be reading it
  // (the Jenkins card vanished that way). It stays open until they answer; closeInvalidCards labels it.
  // BOS-3690: a report card is raised BY a ticket finishing, so it must outlive that done move until the owner reads it.
  if (isOwnerOnly(c) || c.type === "report_ready") return null;
  if (ts.length && !afterMerge) {
    if (ts.every((t) => t.state === "done")) return `its ticket "${ts[0]!.title}" is finished`;
    if (ts.every((t) => t.state === "done" || t.mergeCommit)) return `its ticket "${ts[0]!.title}" is merged`;
  }
  if (!isPlan || !ts.length) return null;
  const t = ts[0]!;
  if (t.state === "review") return `work already built without this plan: "${t.title}" is in review`;
  if (t.planApprovedAt && t.planApprovedAt.getTime() > d.createdAt.getTime()) return "the plan was already approved on another card";
  return replacedPlanReason(db, d);
}

export type CloseDeps = {
  /** Marks the card's notification read and takes its push off the phone; default is decisions.ts markDecisionNotificationRead. */
  markRead?: (decisionId: string, at: Date) => Promise<unknown>;
  /** Moves a ticket that waited on the card back to ready once nothing else holds it, and wakes its assignee; default moves it without the wake. */
  release?: (ticketId: string) => Promise<unknown>;
  now?: () => Date;
  /** The card that replaced this one (BOS-1219), stored on the withdrawal so screens can name it without parsing the note. */
  newer?: { id: string; author: string | null; at: string };
  /** Tells the owner's feed when they had the card open (BOS-1691); without it the Decisions notice is still left. */
  notify?: (n: NotifyInput) => Promise<unknown>;
};

/** A ticket that waited only on closed cards, tickets and engagements goes back to ready (the same test as decisions.ts releaseIfFree). */
async function releaseWhenFree(db: Db, ticketId: string, at: Date) {
  if ((await openBlockers(db, ticketId)).length) return null;
  return systemMoveTicket(db, { ticketId, from: ["blocked"], to: "ready", reason: "Boss Man: its last blocker finished", now: at });
}

/**
 * Closes one open card by Boss Man's own say-so: withdrawn by "system" with the reason, never answered. Revokes the card's
 * approve links, takes its notification off the phone, drops the ticket hold and releases the ticket. False when the card was
 * no longer open (someone answered first).
 */
export async function closeCardBySystem(db: Db, d: { id: string; companyId: string; question: string }, note: string, deps: CloseDeps): Promise<boolean> {
  const at = (deps.now ?? (() => new Date()))();
  const closed = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(decisions)
      .set({ status: "withdrawn", answeredAt: at, dedupeKey: null, context: mergeContext({ withdrawn: { by: "system", note, at: at.toISOString(), ...(deps.newer ? { newer: deps.newer } : {}) } }) })
      .where(and(eq(decisions.id, d.id), eq(decisions.status, "open")))
      .returning({ id: decisions.id });
    if (row) await revokeApproveTokens(tx as unknown as Db, d.id, at);
    return row;
  });
  if (!closed) return false;
  // Loaded here, not at the top: decisions.ts imports this module, and the settled-card listener lives there.
  await (deps.markRead ?? (async (id: string, when: Date) => (await import("./decisions.js")).markDecisionNotificationRead(db, id, when)))(d.id, at);
  const freed = await db.delete(ticketDependencies).where(eq(ticketDependencies.blockerDecisionId, d.id)).returning({ ticketId: ticketDependencies.blockedTicketId });
  for (const f of freed) if (f.ticketId) await (deps.release ? deps.release(f.ticketId) : releaseWhenFree(db, f.ticketId, at));
  const ticketId = freed.find((f) => f.ticketId)?.ticketId;
  await record(db, { companyId: d.companyId, ...(ticketId ? { ticketId } : {}), kind: "decision_withdrawn", summary: `Boss Man closed "${linkWords(d.question).slice(0, 120)}" by itself: ${note}`, at });
  await leaveSystemNotice(db, d.id, note, deps, at);
  await notifyCeoPlansCardClosed(db, d.companyId, d.id, { how: "closed by Boss Man", detail: note });
  return true;
}

/**
 * BOS-4788: the code saw the problem gone. Closes the card still open under `key` (left unanswered it would hide the next
 * one) and frees an answered one, so the problem's return is a new card with that day's figures.
 */
export async function closeClearedCard(db: Db, key: string, note: string, deps: CloseDeps = {}): Promise<void> {
  const [open] = await db
    .select({ id: decisions.id, companyId: decisions.companyId, question: decisions.question })
    .from(decisions)
    .where(and(eq(decisions.dedupeKey, key), eq(decisions.status, "open")));
  if (open) await closeCardBySystem(db, open, note, deps);
  await releaseClearedKey(db, key);
}

/**
 * BOS-1755: an owner-only card whose ticket has finished stays open; it is labelled once (context.keptOpen) so the
 * screen can say the ticket is done but the owner's answer is still wanted. The ticket is not reopened.
 */
async function labelKeptOpen(db: Db, d: CardRow, deps: CloseDeps) {
  const c = d.context as Ctx;
  if (!isOwnerOnly(c) || c.keptOpen) return;
  const ts = await cardTickets(db, d);
  if (!ts.length || !ts.every((t) => t.state === "done" || t.mergeCommit)) return;
  const at = (deps.now ?? (() => new Date()))();
  const cancelled = ts.every((t) => t.state === "done" && t.outcome === "cancelled");
  const note = cancelled
    ? `Its ticket "${ts[0]!.title}" was cancelled, but this question is yours alone and nobody has answered it, so it stays open until you answer or dismiss it.`
    : `Its ticket "${ts[0]!.title}" is finished, but this question is yours alone and nobody has answered it, so it stays open until you do.`;
  await db.update(decisions).set({ context: mergeContext({ keptOpen: { note, at: at.toISOString() } }) }).where(and(eq(decisions.id, d.id), eq(decisions.status, "open")));
}

/**
 * BOS-1691: a card the owner could see that Boss Man closed leaves a "closed because…" line in Decisions for two hours
 * (the BOS-739 notice, which only setup cards had), and an owner who had it open in the last 30 minutes gets a feed note.
 * leaveClosedNotice skips a card that never reached the owner. Never fails the close.
 */
async function leaveSystemNotice(db: Db, id: string, note: string, deps: CloseDeps, at: Date) {
  try {
    const newerId = deps.newer?.id ?? /^superseded by ([0-9a-f-]{36})/i.exec(note)?.[1];
    const [n] = newerId && UUID_RE.test(newerId) ? await db.select({ question: decisions.question }).from(decisions).where(eq(decisions.id, newerId)) : [];
    const label = n ? linkWords(n.question).split("\n")[0]?.slice(0, 120) : undefined;
    const notice = systemClosedNotice({ note, ...(newerId ? { newer: { id: newerId, author: deps.newer?.author ?? null, ...(label ? { label } : {}) } } : {}), now: at });
    await leaveClosedNotice(db, id, notice, { notify: deps.notify ?? (async () => undefined), now: () => at, title: notice.why === "newer" ? "A card you had open was replaced" : "A card you had open was closed" });
  } catch {
    // The card is closed either way; the notice is a courtesy.
  }
}

/**
 * Runs the table over open cards (every checkable agent card in the company, or the ones named) and closes the dead ones.
 * Returns how many it closed. The first run after a deploy also clears the leftovers the older flagging left behind.
 */
export async function closeInvalidCards(db: Db, deps: CloseDeps = {}, input: { companyId?: string; ids?: string[] } = {}): Promise<number> {
  const rows = await db
    .select({ id: decisions.id, companyId: decisions.companyId, createdAt: decisions.createdAt, question: decisions.question, context: decisions.context })
    .from(decisions)
    .where(and(eq(decisions.status, "open"), checkableCard, ...(input.companyId ? [eq(decisions.companyId, input.companyId)] : []), ...(input.ids ? [inArray(decisions.id, input.ids)] : [])));
  let closed = 0;
  for (const d of rows) {
    const reason = await cardInvalidReason(db, d);
    if (reason && (await closeCardBySystem(db, d, reason, deps))) closed++;
    else if (!reason) await labelKeptOpen(db, d, deps);
  }
  return closed;
}
