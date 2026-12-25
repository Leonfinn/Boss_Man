// Stale "waiting on you" requests (BOS-123): when the owner acts, the state notes about the same ticket (or anything
// waiting on it) are marked "after this was written, …", so whoever reads them next knows. A request the owner has
// already answered is refused, quoting the earlier answer.
//
// BOS-3682 (BOS-3250 step 2, DR-085): nobody is woken for this any more, and no card is put into "being re-checked".
// The "checking an old card" re-read wakes are gone: a card Boss Man can see is dead closes by itself (the validity
// table, card-validity.ts, every sweep), a card that named its own end closes by it (clearsWhen, alert-clearing.ts),
// a go-live card shows the open security alerts on its face, and every other card keeps its own route and deadline
// (CEO first, then the owner) and the ladder's climb. A card still in a re-check from before this change goes back
// on the owner's list at its deadline (recheckDeadlines), with no wake.
import { and, desc, eq, gt, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, decisions, deploys, runs, ticketDependencies, ticketMessages, tickets } from "../db/schema.js";
import { RECHECK_AUTHOR_MS, RECHECK_CEO_MS } from "./card-validity.js";
import { GIT_RETRY_CARD_NOTE, GIT_RETRY_NOTE } from "./git-transport-fault.js";
import { isHeldBeforeReview, overlapLinkBlockers } from "./overlap-hold.js";
import { ticketBlockerFinished } from "./ticket-links.js";

type DecisionRow = typeof decisions.$inferSelect;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The tickets a decision is about: what it holds up, plus a ticket named in its context. */
export async function decisionTicketIds(db: Db, d: Pick<DecisionRow, "id" | "context">): Promise<string[]> {
  const c = d.context as { type?: string; ticketId?: unknown; runId?: string; deployId?: string; blockedTicketId?: string; engagementId?: string };
  const own = typeof c.ticketId === "string" ? [c.ticketId] : [];
  switch (c.type) {
    case "permission":
    case "stalled_run": {
      const [r] = c.runId && UUID.test(c.runId) ? await db.select({ ticketId: runs.ticketId }).from(runs).where(eq(runs.id, c.runId)) : [];
      return [...new Set([...own, ...(r?.ticketId ? [r.ticketId] : [])])];
    }
    case "deploy": {
      const [r] = c.deployId && UUID.test(c.deployId) ? await db.select({ ticketId: deploys.ticketId }).from(deploys).where(eq(deploys.id, c.deployId)) : [];
      return r?.ticketId ? [r.ticketId] : own;
    }
    case "stale_blocker":
      return [...new Set([...(c.blockedTicketId ? [c.blockedTicketId] : []), ...own])];
    case "engagement": {
      const rows = c.engagementId
        ? await db.select({ id: ticketDependencies.blockedTicketId }).from(ticketDependencies).where(eq(ticketDependencies.blockerEngagementId, c.engagementId))
        : [];
      return [...new Set([...rows.map((r) => r.id), ...own])];
    }
    default: {
      const rows = await db.select({ id: ticketDependencies.blockedTicketId }).from(ticketDependencies).where(eq(ticketDependencies.blockerDecisionId, d.id));
      return [...new Set([...rows.map((r) => r.id), ...own])];
    }
  }
}

export type DependentsOpts = {
  /** BOS-4177: do not traverse same-files overlap links (hold-before-review or urgent yieldTo); those only order merges. */
  skipOverlapLinks?: boolean;
  /** What just happened on the root ticket: "merged" keeps root until="merged" links; "done" skips already-merged until="merged" links; "other" skips any already-resolved link. */
  rootEvent?: "merged" | "done" | "other";
};

/** Every ticket that (transitively) waits on this one, nearest first. */
export async function dependentsOf(db: Db, ticketId: string, opts: DependentsOpts = {}): Promise<string[]> {
  // not state: built per call and thrown away.
  const seen = new Set<string>();
  // not state: per-call cache of each dependent's overlap-link blockers.
  const overlapCache = new Map<string, Set<string>>();
  const isOverlapEdge = async (blockedId: string, blockerId: string) => {
    let set = overlapCache.get(blockedId);
    if (!set) {
      set = await overlapLinkBlockers(db, blockedId);
      overlapCache.set(blockedId, set);
    }
    return set.has(blockerId);
  };
  const rootEvent = opts.rootEvent ?? "other";
  let frontier = [ticketId];
  for (let depth = 0; frontier.length && depth < 10; depth++) {
    const blockerRows = await db
      .select({ id: tickets.id, systemState: tickets.systemState, mergeCommit: tickets.mergeCommit })
      .from(tickets)
      .where(inArray(tickets.id, frontier));
    // not state: per-iteration lookup of the frontier blockers' state and merge commit.
    const blockerById = new Map(blockerRows.map((b) => [b.id, b]));
    const rows = await db
      .select({
        blockedId: ticketDependencies.blockedTicketId,
        blockerId: ticketDependencies.blockerTicketId,
        until: ticketDependencies.until,
      })
      .from(ticketDependencies)
      .where(inArray(ticketDependencies.blockerTicketId, frontier));
    const next: string[] = [];
    for (const r of rows) {
      if (!r.blockerId || seen.has(r.blockedId)) continue;
      const blocker = blockerById.get(r.blockerId);
      if (!blocker) continue;
      // BOS-4177: never traverse an already-resolved dependency edge. At depth 0, a merge event still walks its
      // own until="merged" links (that is what just resolved), and a done event skips until="merged" links whose
      // blocker already merged earlier (they were resolved at merge, not by closing an after-merge watch).
      if (depth === 0) {
        if (rootEvent === "done" && r.until === "merged" && blocker.mergeCommit) continue;
        if (rootEvent === "other" && ticketBlockerFinished({ ticketState: blocker.systemState, mergeCommit: blocker.mergeCommit, until: r.until })) continue;
      } else if (ticketBlockerFinished({ ticketState: blocker.systemState, mergeCommit: blocker.mergeCommit, until: r.until })) {
        continue;
      }
      if (opts.skipOverlapLinks && (await isOverlapEdge(r.blockedId, r.blockerId))) continue;
      seen.add(r.blockedId);
      next.push(r.blockedId);
    }
    frontier = next;
  }
  return [...seen];
}

/** BOS-3752 / BOS-4177: non-root tickets currently parked in Blocked behind an active same-files overlap hold. */
async function currentlyHeldBeforeReview(db: Db, ids: string[]): Promise<Set<string>> {
  // not state: a local filled and returned within this call.
  const out = new Set<string>();
  for (const id of ids) {
    if (await isHeldBeforeReview(db, id)) {
      out.add(id);
      continue;
    }
    const [t] = await db.select({ state: tickets.systemState, needsMainMergedAt: tickets.needsMainMergedAt }).from(tickets).where(eq(tickets.id, id));
    if (t?.state === "review" && t.needsMainMergedAt) out.add(id);
  }
  return out;
}

/**
 * The owner (or the CEO, or a merge) did something on these tickets: the state notes about them, and about everything that
 * waits on them, are marked "after this was written, <reason>". A note already marked is left alone. Nobody is woken and no
 * card is touched (BOS-3682): the next run on the ticket reads the mark, and cards keep their own route and deadline.
 */
export async function ownerActed(db: Db, input: { companyId: string; ticketIds: string[]; reason: string; now?: Date; /** BOS-3752: kept for callers; BOS-4177 skips overlap links and held-before-review dependents on every ownerActed call. */ skipOverlapHeld?: boolean; /** BOS-4177: what happened on the root tickets, so resolved until="merged" links don't mark dependents on later events. */ rootEvent?: "merged" | "done" | "other" }): Promise<{ flaggedTickets: string[] }> {
  const now = input.now ?? new Date();
  const roots = [...new Set(input.ticketIds.filter((id): id is string => !!id))];
  if (!roots.length) return { flaggedTickets: [] };
  const dependents = (await Promise.all(roots.map((id) => dependentsOf(db, id, { skipOverlapLinks: true, rootEvent: input.rootEvent ?? "other" })))).flat();
  const scope = [...new Set([...roots, ...dependents])];

  // A finished ticket's own note no longer matters; the ones that wait on it do.
  const notedRows = await db
    .select({ id: tickets.id })
    .from(tickets)
    // BOS-1860: the merge gate's own "retrying after a push/fetch failure" flag gives way to a real event like this one.
    .where(and(eq(tickets.companyId, input.companyId), inArray(tickets.id, scope), or(isNull(tickets.stateNoteStaleAt), inArray(tickets.stateNoteStaleReason, [GIT_RETRY_NOTE, GIT_RETRY_CARD_NOTE])), sql`${tickets.stateNote} is not null`, ne(tickets.systemState, "done")));
  // BOS-3752 / BOS-4177: a ticket currently held before review (overlap-hold.ts) is not asked to re-check its note
  // because of an upstream ticket's action: its hold posts its own "Still held" / "No longer held" line and the lift
  // returns it to review or sends one "unblocked" wake. Direct actions on the held ticket itself (in `roots`) still apply.
  const heldBehind = await currentlyHeldBeforeReview(db, notedRows.map((n) => n.id).filter((id) => !roots.includes(id)));
  const noted = notedRows.filter((n) => !heldBehind.has(n.id));
  const flaggedTickets = noted.map((n) => n.id);
  if (flaggedTickets.length) await db.update(tickets).set({ stateNoteStaleAt: now, stateNoteStaleReason: input.reason }).where(inArray(tickets.id, flaggedTickets));
  return { flaggedTickets };
}

/**
 * Drains the re-checks left from before BOS-3682, run from the sweep. No card enters a re-check any more, so nobody is
 * woken for one: a card still in the author's stage 30 minutes on, or the CEO's stage 30 minutes on, goes back on the
 * owner's list as an ordinary card (flag cleared), not as "lapsed", which would blame an agent that was never asked.
 */
export async function recheckDeadlines(db: Db, input: { now?: Date }) {
  const now = input.now ?? new Date();
  const due = or(
    and(eq(decisions.recheckStage, "author"), sql`${decisions.recheckStageAt} <= ${new Date(now.getTime() - RECHECK_AUTHOR_MS)}`),
    and(eq(decisions.recheckStage, "ceo"), sql`${decisions.recheckStageAt} <= ${new Date(now.getTime() - RECHECK_CEO_MS)}`),
  );
  const back = await db
    .update(decisions)
    .set({ staleAt: null, staleReason: null, recheckStage: null, recheckStageAt: null })
    .where(and(eq(decisions.status, "open"), due))
    .returning({ id: decisions.id });
  return { returned: back.map((b) => b.id) };
}

export type OwnerAnswer ={ kind: "decision" | "message"; question: string | null; answer: string; at: Date; /** The answered card, for a decision (BOS-1591). */ cardId?: string; /** The ticket the card was about, like "BOS-976" (BOS-1591). */ ticketRef?: string | null; /** The owner's note on the card answer (BOS-1593). */ note?: string };

/**
 * Whether an answered card's answer stays true, so the same question asked again is a repeat (BOS-1591):
 * not one the CEO settled (not the owner's word), and not a plan or a job for the owner's hands ("Done"),
 * which can be asked again. Shared with the owner-answer search's refusal (BOS-1593).
 */
export function answerHoldsAsFact(ctx: { settled?: unknown; plan?: boolean; ownerMustDo?: boolean; steps?: unknown[] } | null | undefined): boolean {
  if (!ctx) return true;
  return !ctx.settled && !ctx.plan && !ctx.ownerMustDo && !ctx.steps?.length;
}

/** How far back a company-wide look for an answered question goes (BOS-1591). */
export const ANSWERED_LOOKBACK_MS = 30 * 86_400_000;

/**
 * The ask itself, without the record line a card may carry at its head (BOS-2739): two raises of one question are the
 * same ask whether or not Boss Man's record answered it when they were raised, so the repeat check compares this.
 */
export function askedQuestion(s: string): string {
  const i = s.indexOf("\n\n");
  if (i < 0) return s;
  return s.slice(0, i).startsWith("Boss Man's record says:") ? s.slice(i + 2) : s;
}

/**
 * True when two asks are the same one repeated (BOS-123): the same words, however they are cased, spaced or
 * punctuated. Word overlap is deliberately not enough (BOS-2739): it made "do after another card" and "do before
 * another card" one ask, so a later, different card closed itself as a repeat.
 */
export function similarQuestion(a: string, b: string): boolean {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return norm(askedQuestion(a)) === norm(askedQuestion(b));
}

/**
 * The latest thing the owner said or answered on these tickets recently, for the duplicate check.
 * Pass decisionTypes to count only the kinds that answer this sort of ask; pass question to count
 * only an ask close enough to be the same one, so a different question never blocks a fresh ask
 * (BOS-123, BOS-175). Pass decisionId to ask about one card rather than the tickets.
 */
export async function recentOwnerAnswer(db: Db, input: {
  companyId: string;
  ticketIds: string[];
  since?: Date;
  /** Count what the owner wrote on the ticket as well as answered decisions; off for the duplicate-ask check and when one card is named. */
  includeMessages?: boolean;
  /** Decision context types that count; default every kind. */
  decisionTypes?: string[];
  /**
   * Count only this card being settled (BOS-175), not any answer about these tickets: a reminder
   * or a refusal asks about one card, and another card's answer or a plain message doesn't settle it.
   */
  decisionId?: string | null;
  /** Only a decision whose question closely matches `question` counts, whoever asked it (BOS-175). */
  question?: string;
  /**
   * Look at every question the owner answered in the company, not only cards about `ticketIds` (BOS-1591):
   * the answer to "is the repo public?" sits on whichever ticket asked first. Needs `question`; defaults to
   * the last 30 days; leaves out a question the CEO settled, which isn't the owner's word.
   */
  companyWide?: boolean;
}): Promise<OwnerAnswer | null> {
  const ids = [...new Set(input.ticketIds.filter((id): id is string => !!id))];
  const wide = !!input.companyWide && input.question !== undefined && !input.decisionId;
  const since = input.since ?? new Date(Date.now() - (wide ? ANSWERED_LOOKBACK_MS : 7 * 86_400_000));
  const found: OwnerAnswer[] = [];

  // The ticket ids this card holds up are already known, so the check is one row read, no extra query.
  const one = async (id: string | null) => {
    if (!id) return null;
    const [d] = await db
      .select({ context: decisions.context, question: decisions.question, answer: decisions.answer, answeredAt: decisions.answeredAt })
      .from(decisions)
      .where(and(eq(decisions.id, id), eq(decisions.companyId, input.companyId), eq(decisions.status, "answered"), gt(decisions.answeredAt, since)))
      .limit(1);
    return d ?? null;
  };

  if (input.decisionId) {
    const d = await one(input.decisionId);
    if (!d?.answer || !d.answeredAt) return null;
    const type = (d.context as { type?: string } | null)?.type;
    if (input.decisionTypes && !input.decisionTypes.includes(type ?? "")) return null;
    if (input.question !== undefined && !similarQuestion(input.question, d.question)) return null;
    found.push({ kind: "decision", question: d.question, answer: d.answer, at: d.answeredAt });
  } else if (wide) {
    const answered = await db
      .select({ id: decisions.id, context: decisions.context, question: decisions.question, answer: decisions.answer, answeredAt: decisions.answeredAt })
      .from(decisions)
      .where(and(eq(decisions.companyId, input.companyId), eq(decisions.status, "answered"), gt(decisions.answeredAt, since)))
      .orderBy(desc(decisions.answeredAt))
      .limit(500);
    for (const d of answered) {
      if (!d.answer || !d.answeredAt) continue;
      const ctx = (d.context as { type?: string; ticketId?: string; settled?: unknown; plan?: boolean; ownerMustDo?: boolean; steps?: unknown[] } | null) ?? {};
      if (input.decisionTypes && !input.decisionTypes.includes(ctx.type ?? "")) continue;
      if (!answerHoldsAsFact(ctx)) continue;
      if (!similarQuestion(input.question!, d.question)) continue;
      let ticketId = ctx.ticketId ?? null;
      if (!ticketId) {
        const [dep] = await db.select({ id: ticketDependencies.blockedTicketId }).from(ticketDependencies).where(eq(ticketDependencies.blockerDecisionId, d.id)).limit(1);
        ticketId = dep?.id ?? null;
      }
      // The company's own prefix (BOS-1593: it was always "BOS-", wrong for every other company).
      const [tk] = ticketId ? await db.select({ number: tickets.number, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, ticketId)) : [];
      const note = (d.context as { answerNote?: unknown } | null)?.answerNote;
      // The owner's note is often the real answer ("Yes" + "Done, I've made it public."), so it is quoted too (BOS-1593).
      found.push({ kind: "decision", question: d.question, answer: d.answer, at: d.answeredAt, cardId: d.id, ticketRef: tk ? ticketRef(tk.prefix, tk.number) : null, ...(typeof note === "string" && note.trim() ? { note: note.trim() } : {}) });
      break; // newest first: the latest match is the one quoted
    }
  } else if (ids.length) {
    // A card is about a ticket when its context names it by id, or when it blocks one. Both filters
    // run in SQL, so an owner action doesn't run one query per answered card (BOS-175). Compared as
    // text, so a context value that isn't an id simply doesn't match rather than failing to cast.
    const named = inArray(sql`(${decisions.context} ->> 'ticketId')`, ids);
    const blocking = sql`exists (select 1 from ${ticketDependencies} where ${ticketDependencies.blockerDecisionId} = ${decisions.id} and ${inArray(ticketDependencies.blockedTicketId, ids)})`;
    const answered = await db
      .select({ id: decisions.id, context: decisions.context, question: decisions.question, answer: decisions.answer, answeredAt: decisions.answeredAt })
      .from(decisions)
      .where(and(eq(decisions.companyId, input.companyId), eq(decisions.status, "answered"), gt(decisions.answeredAt, since), or(named, blocking)))
      .orderBy(desc(decisions.answeredAt));
    for (const d of answered) {
      if (!d.answer || !d.answeredAt) continue;
      const type = (d.context as { type?: string } | null)?.type;
      if (input.decisionTypes && !input.decisionTypes.includes(type ?? "")) continue;
      // Similarity always applies, even to the same agent's ask (BOS-175): an answered question
      // doesn't make every later, unrelated question from that agent a repeat.
      if (input.question !== undefined && !similarQuestion(input.question, d.question)) continue;
      found.push({ kind: "decision", question: d.question, answer: d.answer, at: d.answeredAt });
    }
  }

  if (input.includeMessages !== false && !input.decisionId && ids.length) {
    const said = await db
      .select({ text: ticketMessages.text, at: ticketMessages.createdAt })
      .from(ticketMessages)
      .where(and(eq(ticketMessages.companyId, input.companyId), eq(ticketMessages.author, "owner"), inArray(ticketMessages.ticketId, ids), gt(ticketMessages.createdAt, since)))
      .orderBy(desc(ticketMessages.createdAt));
    for (const m of said) found.push({ kind: "message", question: null, answer: m.text, at: m.at });
  }

  return found.sort((a, b) => b.at.getTime() - a.at.getTime())[0] ?? null;
}

/**
 * The duplicate-ask check every new owner card and "needs you" notice runs (BOS-123, BOS-1591): an answer to a
 * close question on this ticket or the tickets it waits on, else one anywhere in the company in the last 30 days.
 */
export async function answeredBefore(db: Db, input: { companyId: string; ticketId?: string | null; question: string }): Promise<OwnerAnswer | null> {
  const ticketIds: string[] = [];
  if (input.ticketId) {
    const blockers = await db.select({ id: ticketDependencies.blockerTicketId }).from(ticketDependencies).where(eq(ticketDependencies.blockedTicketId, input.ticketId));
    ticketIds.push(input.ticketId, ...blockers.map((b) => b.id).filter((id): id is string => !!id));
  }
  const base = { companyId: input.companyId, includeMessages: false, decisionTypes: ["question"], question: input.question };
  return (ticketIds.length ? await recentOwnerAnswer(db, { ...base, ticketIds }) : null) ?? (await recentOwnerAnswer(db, { ...base, ticketIds: [], companyWide: true }));
}

/** A short quoted reading of an earlier owner answer, for a refusal or a card. */
export function quotedAnswer(a: OwnerAnswer, at = (d: Date) => d.toISOString().slice(0, 16).replace("T", " ")): string {
  const what = a.kind === "decision" && a.question ? `your question "${a.question}"` : "this ticket";
  const where = a.cardId ? ` (card ${a.cardId}${a.ticketRef ? ` on ${a.ticketRef}` : ""})` : "";
  return `The owner already answered ${what}${where} on ${at(a.at)} UTC: "${a.answer}"${a.note ? `; their note: "${a.note.length > 300 ? `${a.note.slice(0, 299)}…` : a.note}"` : ""}`;
}
