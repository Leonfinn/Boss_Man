// R52 (BOS-1911): a ticket asked for in an owner chat is reported back in that chat when it closes or hands out follow-ups.
// Before this the ticket did not know it came from chat, so the CEO's "I'll bring you the recommendation" was kept only
// by memory: BOS-1905 closed and nobody went back to the chat. Now:
//   1. a chat run that creates or changes a ticket marks it (reportInChatAgentId, reportInChatAt);
//   2. when a marked ticket goes done, or to review with follow-ups opened, it is due (chatReportDueAt) and that chat's
//      agent gets one ordinary chat wake: its next chat run's prompt carries the ticket's facts and says to answer in the chat;
//   3. when that chat run ends, a reply naming the ticket's reference (BOS-n) keeps the promise; if there is none,
//      Boss Man posts a line in the chat itself from the facts. The promise never depends on a run going well.
// The wake is an ordinary owner_chat wake (same class, same merge into a waiting wake, same recovery after a restart),
// so a wake queued across a runner swap still fires; the due list is on the ticket row, not in memory.
import { and, asc, desc, eq, gt, inArray, isNotNull, lte, ne, or, sql } from "drizzle-orm";
import { ASK_A_QUESTION, saysStillWrong, ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, companies, decisions, ownerChatMessages, runs, tickets, wikiPages } from "../db/schema.js";
import { liveWikiPage } from "./wiki.js";
import { closeCardBySystem, type CloseDeps } from "./card-validity.js";

const clock = (d: Date) => `${d.toISOString().slice(11, 16)} UTC`;
const REPORTS_MAX = 5;

// BOS-4167: a card that names a wiki page links the page's title, not its address, so the owner opens the report in
// one click and still sees the page's name. The address is the page's stored slug, folder and all (engineering/bos-3455-…),
// with the company id so the link opens on every screen a card shows (Decisions, the board's Your review lane, the
// ticket page). Balanced square brackets in a title stay as written; an unbalanced one is softened so it can never break
// the link. Cards raised before this still carry the old plain "(page <slug>)" text; the shared card renderer (links.ts)
// links that literal address too (BOS-4494), without making the number inside the slug a ticket link.
const balancedBrackets = (title: string) => {
  let depth = 0;
  for (const ch of title) {
    if (ch === "[") depth++;
    else if (ch === "]" && --depth < 0) return false;
  }
  return depth === 0;
};
const pageLink = (companyId: string, p: { title: string; slug: string }) => {
  const title = balancedBrackets(p.title) ? p.title : p.title.replace(/\[/g, "(").replace(/\]/g, ")");
  return `[${title}](#/wiki/${companyId}/${p.slug})`;
};

/** A chat run changed this ticket: it is to be reported back in that run's agent's chat. The first chat run to touch it keeps the mark. */
export async function markReportInChat(db: Db, runId: string, ticketId: string, now: Date = new Date()): Promise<void> {
  const [r] = await db.select({ companyId: runs.companyId, agentId: runs.agentId, purpose: runs.purpose, duty: agents.duty }).from(runs).innerJoin(agents, eq(agents.id, runs.agentId)).where(eq(runs.id, runId));
  // A PA's chat is read-only and escalates to the CEO, whose own run marks what it creates.
  if (r?.purpose !== "chat" || !r.agentId || r.duty === "assistant") return;
  const [t] = await db.select({ at: tickets.reportInChatAt }).from(tickets).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, r.companyId)));
  if (!t || t.at) return;
  await db.update(tickets).set({ reportInChatAgentId: r.agentId, reportInChatAt: now }).where(and(eq(tickets.id, ticketId), eq(tickets.companyId, r.companyId)));
}

/** The CEO sets or clears the mark with update_ticket (reportInChat). */
export async function setReportInChat(db: Db, companyId: string, ticketId: string, on: boolean, agentId: string, now: Date = new Date()): Promise<boolean> {
  const rows = await db
    .update(tickets)
    .set(on ? { reportInChatAgentId: agentId, reportInChatAt: now } : { reportInChatAgentId: null, reportInChatAt: null, chatReportDueAt: null })
    .where(and(eq(tickets.id, ticketId), eq(tickets.companyId, companyId)))
    .returning({ id: tickets.id });
  return rows.length > 0;
}

/**
 * A marked ticket closed or handed out follow-ups: its chat is owed a report. Returns the agent to wake, or null when the
 * ticket did not come from chat. An agent that has since been retired is replaced by the CEO, so the report still goes to a chat.
 */
export async function dueChatReport(db: Db, ticketId: string, now: Date = new Date(), byRunId?: string | null): Promise<{ agentId: string } | null> {
  const [t] = await db.select({ companyId: tickets.companyId, agentId: tickets.reportInChatAgentId, due: tickets.chatReportDueAt, marked: tickets.reportInChatAt }).from(tickets).where(eq(tickets.id, ticketId));
  if (!t?.marked || !t.agentId) return null;
  // The chat run that closes it is already talking to the owner: its own reply says so, and no second chat run is started for it.
  if (byRunId) {
    const [by] = await db.select({ purpose: runs.purpose, agentId: runs.agentId }).from(runs).where(eq(runs.id, byRunId));
    if (by?.purpose === "chat" && by.agentId === t.agentId) return null;
  }
  const team = await db.select({ id: agents.id, role: agents.role, retiredAt: agents.retiredAt }).from(agents).where(eq(agents.companyId, t.companyId));
  const mine = team.find((a) => a.id === t.agentId);
  const target = mine && !mine.retiredAt ? mine.id : team.find((a) => a.role === "ceo" && !a.retiredAt)?.id;
  if (!target) return null;
  await db.update(tickets).set({ reportInChatAgentId: target, chatReportDueAt: t.due ?? now }).where(eq(tickets.id, ticketId));
  return { agentId: target };
}

type Due = typeof tickets.$inferSelect & { ref: string };

/** The tickets this chat is owed a report on that fell due before `before` (the run's start, so the prompt and the end-of-run check agree). */
async function dueFor(db: Db, companyId: string, agentId: string, before: Date): Promise<Due[]> {
  const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, companyId));
  const rows = await db
    .select()
    .from(tickets)
    .where(and(eq(tickets.companyId, companyId), eq(tickets.reportInChatAgentId, agentId), isNotNull(tickets.chatReportDueAt), lte(tickets.chatReportDueAt, before)))
    .orderBy(asc(tickets.chatReportDueAt));
  return rows.map((t) => ({ ...t, ref: ticketRef(c?.prefix, t.number) ?? t.id.slice(0, 8) }));
}

/** What the ticket produced and handed on, from the record: its wiki pages and the follow-ups opened on it. */
async function factsOf(db: Db, t: Due): Promise<{ pages: string[]; followUps: string[] }> {
  const pages = await db.select({ title: wikiPages.title, slug: wikiPages.slug }).from(wikiPages).where(and(eq(wikiPages.ticketId, t.id), eq(wikiPages.companyId, t.companyId), liveWikiPage)).limit(REPORTS_MAX);
  const ups = await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, t.id), eq(activity.kind, "follow_up")));
  const ids = ups.map((u) => (u.detail as { followUpTicketId?: string } | null)?.followUpTicketId).filter((x): x is string => !!x);
  const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, t.companyId));
  const made = ids.length ? await db.select({ number: tickets.number, title: tickets.title }).from(tickets).where(and(inArray(tickets.id, ids), eq(tickets.companyId, t.companyId))) : [];
  return {
    pages: pages.map((p) => pageLink(t.companyId, p)),
    followUps: made.sort((a, b) => (a.number ?? 0) - (b.number ?? 0)).map((f) => `${ticketRef(c?.prefix, f.number) ?? "a ticket"} "${f.title}"`),
  };
}

const outcomeWords = (t: Due) => (t.systemState === "done" ? (t.outcome === "cancelled" ? "was cancelled" : "is done") : `went to ${t.systemState}`);

/**
 * BOS-4264: the first line of a "finished" message. When the owner's last answer said the problem is still there, the line
 * leads with that, so the report never reads as if the problem were solved (on BOS-3970 the ticket closed on "it's changed
 * but still wrong, the account is $0 at the moment" and was then reported as finished).
 */
const appliesStillWrong = (outcome: string, said: string) => `${outcome}, but the owner's last answer on this ticket said it is still not right: "${said}".`;

/** BOS-3690: the option that clears a report card. */
export const REPORT_CARD_ACK = "Got it";

/** The close a report card is deduped on: the time the ticket last changed state, so a second close of the same close adds no card. */
const closeStamp = (t: typeof tickets.$inferSelect) => t.stateChangedAt.toISOString();

/**
 * Whether a card was answered by the owner herself: not a CEO's settle, a judge's allow, the CEO's handled route,
 * an auto-settled repeat, the watchdog, or a routine permission card ("Allow once" is not a reading of the fix).
 */
const answeredByOwner = (kind: string, context: unknown): boolean => {
  if (kind === "permission") return false;
  const c = (context ?? {}) as { settled?: unknown; settledByRepeat?: unknown; advice?: { state?: string }; ladder?: { settledByBossMan?: unknown } };
  return !c.settled && !c.settledByRepeat && c.advice?.state !== "handled" && !c.ladder?.settledByBossMan;
};

function answerText(context: unknown, answer: string | null): string {
  const c = (context ?? {}) as { answerNote?: string | null };
  return [answer ?? "", c.answerNote ?? ""].join(" ").trim();
}

/**
 * BOS-4264: the owner's own newest answer on each of these tickets, quoted when those words say the problem remains.
 * The "is done" card then leads with that, so a "finished" message never hides it (on BOS-3970 the owner answered
 * "it's changed but still wrong, the account is $0 at the moment" and the ticket closed and was reported as finished).
 * Only the newest one is read (BOS-4264 review): an owner who said "still wrong", then saw the fix and answered
 * "looks good", must not have the old complaint quoted on their ticket. "The owner's last answer" is the last card of
 * any kind they answered on this ticket, not only a criterion card: what they said last is what they think now.
 * One query covers all due tickets; a card that also held a ticket (BOS-1591) counts for it too.
 */
async function lastStillWrongAnswers(db: Db, companyId: string, ticketIds: string[]): Promise<Map<string, string>> {
  const ids = [...new Set(ticketIds)];
  // A per-call local, not state: the in-memory-state lint also matches 2-space indented locals.
  const out = new Map<string, string>();
  if (!ids.length) return out;
  const heldArray = sql`ARRAY[${sql.join(ids.map((id) => sql`${id}::text`), sql`, `)}]::text[]`;
  const rows = await db
    .select({ answer: decisions.answer, context: decisions.context, kind: decisions.kind })
    .from(decisions)
    .where(
      and(
        eq(decisions.companyId, companyId),
        eq(decisions.status, "answered"),
        isNotNull(decisions.answeredAt),
        ne(decisions.kind, "permission"),
        or(inArray(sql`(${decisions.context}->>'ticketId')`, ids), sql`(${decisions.context}->'alsoBlockedTicketIds') ?| ${heldArray}`),
      ),
    )
    .orderBy(desc(decisions.answeredAt));
  // Newest first: the first owner answer about a ticket decides it, so an older complaint never overrides a later "fine".
  // A per-call local, not state: forgotten when the call returns.
  const seen = new Set<string>();
  for (const r of rows) {
    if (!answeredByOwner(r.kind, r.context)) continue;
    const c = (r.context ?? {}) as { ticketId?: string; alsoBlockedTicketIds?: string[] };
    const about = ids.filter((id) => c.ticketId === id || (c.alsoBlockedTicketIds ?? []).includes(id));
    if (!about.length) continue;
    const said = answerText(r.context, r.answer);
    const wrong = saysStillWrong(said);
    for (const id of about) {
      if (seen.has(id)) continue;
      seen.add(id);
      if (wrong) out.set(id, said.replace(/\s+/g, " ").trim().slice(0, 200));
    }
    if (seen.size === ids.length) break;
  }
  return out;
}

/**
 * BOS-3690 (cock-ups, 5 Dec): a report the owner asked for in chat finished, and they were told only in chat. The owner
 * watches the Decisions queue for finished work, so a marked ticket that closes (done or cancelled) with no code of its
 * own to merge, or with a wiki page to show, gets one plain "Got it" card naming the ticket, the page it wrote and any
 * follow-ups. Boss Man raises it (no agent), owner-only, never urgent; one per close, deduped on the ticket and its
 * close. The R52 chat wake is unchanged and does not wait on this. Returns the ids of the cards it raised.
 */
export async function raiseReportCard(db: Db, ticketId: string, now: Date = new Date()): Promise<string[]> {
  const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
  if (!t?.reportInChatAt || t.systemState !== "done") return [];
  const [c] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, t.companyId));
  const due: Due = { ...t, ref: ticketRef(c?.prefix, t.number) ?? t.id.slice(0, 8) };
  const pages = await db.select({ title: wikiPages.title, slug: wikiPages.slug }).from(wikiPages).where(and(eq(wikiPages.ticketId, t.id), eq(wikiPages.companyId, t.companyId), liveWikiPage)).limit(REPORTS_MAX);
  // A code ticket with no page produced nothing the owner can read; its chat report stands. A noCode report always closes.
  if (!t.noCode && !pages.length) return [];
  const f = await factsOf(db, due);
  // BOS-4264: if the owner's last answer said the problem is still there, the "is done" card says so first, so a
  // "finished" message never hides it.
  const stillWrong = (await lastStillWrongAnswers(db, t.companyId, [t.id])).get(t.id) ?? null;
  const parts = [
    `${due.ref} "${t.title}" ${stillWrong ? appliesStillWrong(outcomeWords(due), stillWrong) : `${outcomeWords(due)}.`}`,
    ...(pages.length ? [`The report: ${pages.map((p) => pageLink(t.companyId, p)).join(", ")}.`] : []),
    ...(f.followUps.length ? [`Handed on: ${f.followUps.join("; ")}.`] : []),
  ];
  const [row] = await db
    .insert(decisions)
    .values({
      companyId: t.companyId,
      kind: "question",
      question: parts.join(" "),
      // BOS-3865: a plain "Ask a question" beside "Got it". It reveals a hidden "Your question" box (no note flag, so
      // the card never shows a paste prompt), so the owner can ask about the report without it looking like a hand-over.
      options: [REPORT_CARD_ACK, ASK_A_QUESTION],
      recommendedOption: REPORT_CARD_ACK,
      recommendedWhy: "the work is finished and nothing more is needed; Got it just closes this card",
      // Boss Man raises it itself: no raising agent, so no agent can answer it, and not a system card, so the CEO can't either.
      tier: "owner",
      dedupeKey: `report-ready:${t.id}:${closeStamp(t)}`,
      context: { type: "report_ready", ticketId, ownerOnly: "owner_choice", ownerOnlyWhy: "the owner asked for this report and only they read the result", raisedAt: now.toISOString() },
    })
    .onConflictDoNothing()
    .returning({ id: decisions.id });
  return row ? [row.id] : [];
}

export const REPORT_CARD_DAYS = 7;

/**
 * BOS-4786: the owner's queue holds what needs them, so a report card nobody answered closes itself after
 * REPORT_CARD_DAYS. "Ask a question" answers the card; "Ask the CEO for advice" leaves it open with `advice`,
 * and a card carrying that is theirs to close. Returns how many it closed.
 */
export async function closeOldReportCards(db: Db, deps: CloseDeps = {}): Promise<number> {
  const before = (deps.now ?? (() => new Date()))().getTime() - REPORT_CARD_DAYS * 86_400_000;
  const open = await db
    .select({ id: decisions.id, companyId: decisions.companyId, question: decisions.question, context: decisions.context, createdAt: decisions.createdAt })
    .from(decisions)
    .where(and(eq(decisions.status, "open"), sql`${decisions.context}->>'type' = 'report_ready'`));
  let closed = 0;
  for (const d of open) {
    const c = d.context as { raisedAt?: string; advice?: unknown };
    if (c.advice || (c.raisedAt ? Date.parse(c.raisedAt) : d.createdAt.getTime()) > before) continue;
    const note = `Nobody answered this report card in ${REPORT_CARD_DAYS} days, so it closed by itself. The report is still in chat, on its ticket and on any wiki page it wrote.`;
    if (await closeCardBySystem(db, d, note, deps)) closed++;
  }
  return closed;
}

/** The chat prompt's section: what to report, and that the answer goes in this chat naming each reference. Empty when nothing is due. */
export async function reportBackSection(db: Db, companyId: string, agentId: string, before: Date): Promise<string[]> {
  const due = (await dueFor(db, companyId, agentId, before)).slice(0, REPORTS_MAX);
  if (!due.length) return [];
  const stillWrongByTicket = await lastStillWrongAnswers(db, companyId, due.map((t) => t.id));
  const lines: string[] = [];
  for (const t of due) {
    const f = await factsOf(db, t);
    const stillWrong = stillWrongByTicket.get(t.id) ?? null;
    lines.push(
      `- ${t.ref} "${t.title}" ${outcomeWords(t)} (${clock(t.stateChangedAt)}).${stillWrong ? ` The owner's last answer on it said it is still not right: "${stillWrong}", so say that plainly, not that it is finished.` : ""}${t.stateNote ? ` Its note: ${t.stateNote.slice(0, 600)}` : ""}${f.pages.length ? ` Pages it wrote: ${f.pages.join(", ")}.` : ""}${f.followUps.length ? ` Follow-ups opened: ${f.followUps.join("; ")}.` : ""} Link: #/tickets/${t.id}`,
    );
  }
  return [
    "",
    "## Report back to the owner now (Boss Man: you asked for these tickets in this chat)",
    "Tell the owner, in this chat, how each of these turned out, in plain words: what finished, where the result is, and what comes next. Name each ticket by its reference (for example BOS-12) so Boss Man knows you kept the promise. If you promised something in the conversation below (a recommendation, a page, a decision), bring it now. If you don't answer, Boss Man posts a short line from the facts itself.",
    ...lines,
  ];
}

/**
 * A chat run of this agent ended: each ticket it was owed a report on is kept when a reply of this agent since it fell due names its
 * reference; otherwise Boss Man posts a line in the chat from the facts. Either way the ticket is no longer due. Returns how many lines it posted.
 */
export async function settleReports(db: Db, companyId: string, agentId: string, startedAt: Date, runId: string | null): Promise<number> {
  const due = await dueFor(db, companyId, agentId, startedAt);
  const stillWrongByTicket = await lastStillWrongAnswers(db, companyId, due.map((t) => t.id));
  let posted = 0;
  for (const t of due) {
    const replies = await db
      .select({ text: ownerChatMessages.text })
      .from(ownerChatMessages)
      .where(and(eq(ownerChatMessages.companyId, companyId), eq(ownerChatMessages.agentId, agentId), eq(ownerChatMessages.role, "assistant"), gt(ownerChatMessages.createdAt, t.chatReportDueAt!)));
    // The reference as a whole word, so BOS-19 is not kept by a reply that says BOS-190.
    const named = new RegExp(`(^|[^A-Za-z0-9-])${t.ref.replace(/[-]/g, "\\-")}(?![0-9])`, "i");
    // Cleared first: a second end-of-run pass, or a reply landing now, never posts it twice.
    const cleared = await db.update(tickets).set({ chatReportDueAt: null }).where(and(eq(tickets.id, t.id), eq(tickets.chatReportDueAt, t.chatReportDueAt!))).returning({ id: tickets.id });
    if (!cleared.length || replies.some((r) => named.test(r.text))) continue;
    const f = await factsOf(db, t);
    // BOS-4264: the line Boss Man posts itself says so too when the owner's last answer said the problem remains.
    const stillWrong = stillWrongByTicket.get(t.id) ?? null;
    const parts = [
      `${t.ref} "${t.title}" ${stillWrong ? appliesStillWrong(`${outcomeWords(t)} at ${clock(t.stateChangedAt)}`, stillWrong) : `${outcomeWords(t)} at ${clock(t.stateChangedAt)}.`}`,
      ...(f.pages.length ? [`Pages: ${f.pages.join(", ")}.`] : []),
      ...(f.followUps.length ? [`Follow-ups: ${f.followUps.join("; ")}.`] : []),
      `Open it: #/tickets/${t.id}`,
    ];
    await db.insert(ownerChatMessages).values({ companyId, agentId, role: "system", text: `Boss Man: ${parts.join(" ")}`, runId });
    posted++;
  }
  return posted;
}
