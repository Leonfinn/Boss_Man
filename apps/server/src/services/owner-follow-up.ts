// "The CEO has not answered" notices to the owner (BOS-3397): host_warning_owner (BOS-2721) and idle_slots_owner (BOS-2358).
// One helper for every kind that follows a CEO-tier card (ALERT_KINDS rows with `followsCeoCard`). The notice is raised only
// while the CEO's card is still open and no open ticket names the cause; it closes when the card is answered
// (`ceoCardAnswered`) or such a ticket appears; and its text is rewritten as the handling changes, so it never says
// "the CEO has not answered" about something the CEO has explained. On 2 Dec the notice for a host warning reached the owner
// after the CEO had opened BOS-3364 for it, and nothing closed it.
import { and, asc, desc, eq, ne, or, sql } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, runs, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { mergeContext } from "./decision-context.js";
import { notifyCeoPlansCardClosed } from "./plan-refs.js";
import type { WarningTicket } from "./host-warnings.js";

const hhmm = (d: Date) => `${d.toISOString().slice(11, 16)} UTC`;

/** For the closer: null while the CEO's card is open, otherwise why the owner notice that follows it can go. */
export async function ceoCardAnsweredReason(db: Db, decisionId: string): Promise<string | null> {
  const [d] = await db.select({ status: decisions.status }).from(decisions).where(eq(decisions.id, decisionId));
  if (!d) return "the CEO's card is no longer on record";
  if (d.status === "open") return null;
  return d.status === "answered" ? "the CEO answered the card this notice follows" : `the CEO's card this notice follows was ${d.status}`;
}

/**
 * The open ticket that names a cause (its key in the title or body), newest first, with its assignee and their first work run
 * on it (BOS-2737). `companyId` limits it to one company; the host-warning panel looks across the install.
 */
export async function openTicketNaming(db: Db, key: string, companyId?: string): Promise<WarningTicket | null> {
  const [t] = await db
    .select({ id: tickets.id, title: tickets.title, number: tickets.number, prefix: companies.ticketPrefix, agentId: tickets.assigneeAgentId, agent: agents.name })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .leftJoin(agents, eq(agents.id, tickets.assigneeAgentId))
    .where(and(ne(tickets.systemState, "done"), companyId ? eq(tickets.companyId, companyId) : undefined, or(sql`position(${key} in ${tickets.title}) > 0`, sql`position(${key} in coalesce(${tickets.body}, '')) > 0`)))
    .orderBy(desc(tickets.createdAt))
    .limit(1);
  const ref = t ? ticketRef(t.prefix, t.number) : null;
  if (!t || !ref) return null;
  // BOS-2737: the assignee and their first work run on it, so the panel's actionClaim line says who is on it, from facts.
  const [run] = t.agentId
    ? await db.select({ at: runs.startedAt }).from(runs).where(and(eq(runs.ticketId, t.id), eq(runs.agentId, t.agentId), sql`${runs.purpose} is distinct from 'chat'`)).orderBy(asc(runs.startedAt)).limit(1)
    : [];
  return { ref, title: t.title, agent: t.agent ?? null, ...(run ? { startedAt: run.at.toISOString() } : {}) };
}

export type FollowUpHandling = {
  /** The CEO's answer on the card, once it has one. */
  answer?: string | null;
  ticket?: WarningTicket | null;
  /** Whether a CEO run has started on the card; undefined when the alert can't tell. */
  ceoRan?: boolean;
};

/** What is being done about the cause right now, in plain words: the CEO's answer, the ticket and who has it, or nobody. */
export function handlingLine(h: FollowUpHandling): string {
  const parts: string[] = [];
  if (h.answer) parts.push(`The CEO answered: "${h.answer.slice(0, 300)}".`);
  if (h.ticket) {
    const who = h.ticket.agent ? `with ${h.ticket.agent}` : "not assigned to anyone yet";
    const run = h.ticket.agent ? (h.ticket.startedAt ? `, work started ${hhmm(new Date(h.ticket.startedAt))}` : ", no work run started yet") : "";
    parts.push(`${h.ticket.ref} "${h.ticket.title.slice(0, 120)}" is open for it, ${who}${run}.`);
  }
  if (!parts.length) parts.push(h.ceoRan === true ? "The CEO has had a run on it but has not answered or opened a ticket yet." : h.ceoRan === false ? "Nobody has looked yet: no run of the CEO has started on it." : "Nobody has looked yet.");
  return parts.join(" ");
}

export type FollowUpSpec = {
  companyId: string;
  /** The CEO's card this notice follows, by id (an answered card's dedupe key is freed, so the key can't find it). */
  ceoCard: { id: string; status: string; createdAt: Date; answer: string | null };
  /** How long after the CEO's card was raised the notice may go out. */
  afterMs: number;
  ownerKey: string;
  /** The open ticket that names the cause, if any. */
  ticket: WarningTicket | null;
  ceoRan?: boolean;
  /** The notice's text from the handling line: the same at raise and at every refresh, so it only changes when the handling does. */
  question: (handling: string) => string;
  /** The rest of the raise: kind, why, clearWhen (the cause's own closer) and context. `from`, the key and the question are set here. */
  alert: { kind: string; why: string; clearWhen: Array<Record<string, unknown>>; context?: Record<string, unknown>; about?: string[] };
};

export type FollowUpResult = "raised" | "refreshed" | "closed" | "skipped";

/**
 * One pass for one notice. Not raised unless the CEO's card is open and unanswered for `afterMs` and no ticket names the
 * cause. An open notice whose ticket now exists is withdrawn here (the key is only known in the pass, so no stored closer
 * can say it); one whose card was answered is left to `ceoCardAnswered`, which it carries. An open notice that stays gets its
 * text rewritten to the live handling.
 */
export function ownerFollowUp(db: Db, deps: { now: () => Date; raise: (input: Record<string, unknown>) => Promise<unknown> }) {
  return async (s: FollowUpSpec): Promise<FollowUpResult> => {
    const [open] = await db.select({ id: decisions.id, question: decisions.question }).from(decisions).where(and(eq(decisions.dedupeKey, s.ownerKey), eq(decisions.status, "open"))).limit(1);
    const t = deps.now();
    if (s.ticket) {
      if (!open) return "skipped";
      const note = `${s.ticket.ref} is open for it, so the owner does not need this notice`;
      const [done] = await db
        .update(decisions)
        .set({ status: "withdrawn", answeredAt: t, dedupeKey: null, context: mergeContext({ withdrawn: { by: "system", note, at: t.toISOString() } }) })
        .where(and(eq(decisions.id, open.id), eq(decisions.status, "open")))
        .returning({ question: decisions.question });
      if (!done) return "skipped";
      await record(db, { companyId: s.companyId, kind: "decision_withdrawn", summary: `Boss Man closed "${done.question.slice(0, 120)}" by itself: ${note}`, at: t });
      await notifyCeoPlansCardClosed(db, s.companyId, open.id, { how: "closed by Boss Man", detail: note });
      return "closed";
    }
    if (s.ceoCard.status !== "open") return "skipped"; // answered: an open notice goes by its ceoCardAnswered closer
    if (t.getTime() - s.ceoCard.createdAt.getTime() < s.afterMs) return "skipped";
    const question = s.question(handlingLine({ answer: s.ceoCard.answer, ceoRan: s.ceoRan }));
    if (open) {
      if (open.question === question) return "skipped";
      await db.update(decisions).set({ question }).where(and(eq(decisions.id, open.id), eq(decisions.status, "open")));
      return "refreshed";
    }
    const sent = await deps.raise({
      companyId: s.companyId,
      ...s.alert,
      question,
      from: "owner",
      dedupeKey: s.ownerKey,
      clearWhen: [...s.alert.clearWhen, { kind: "ceoCardAnswered", decisionId: s.ceoCard.id }],
    });
    return sent === null ? "skipped" : "raised"; // the ladder answers null when it raised nothing (a folded or suppressed raise)
  };
}
