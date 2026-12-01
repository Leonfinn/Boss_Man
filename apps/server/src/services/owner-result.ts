// BOS-2555: a card that asks the owner for information (a pasted log, a screenshot, a value) must come back to them with
// the result and the next step, where they are: a flag in their feed and a line in their chat. On 24 Nov the owner pasted a
// deploy log into a card; the cause was found within minutes and written only on the ticket's conversation, which the owner
// doesn't watch, so they had to ask in the chat what happened.
//
// Who tells them: the agent that raised the card, not a guess by Boss Man. The contract is enforced here, at the one place
// every answer goes through:
//   1. the card's own words make it an information request (`infoAskOf`), accepted only on a plain question card; or
//      (BOS-2593) the owner's answer carries their own words, a note or a picture on any agent's question card (`ownContentOf`);
//   2. answering it puts a line and a flag in the owner's chat and feed at once ("your answer is with X; a result follows"),
//      and wakes the raiser with a note that says how to report back (BOS-2291: only the raiser, not every assignee);
//   3. the raiser's status-only reply on the card's ticket is accepted (`ticket_reply` with notAnAsk on that ticket), and the
//      reply is posted into the owner's chat too, so the result arrives even if no run starts; an interim "still working"
//      reply does not count, and a line the raiser posts in the owner's chat counts too (Rex's review of BOS-2555);
//   4. if nothing has reached the owner 30 minutes after the answer, the CEO is woken to post the result, and the owner gets
//      a line and a flag saying who is on it. The sweep reads the card's own row, so a restart loses nothing. A card with no
//      ticket of its own is matched on the raiser alone, and its wake carries no empty ticket id (Rex's review of BOS-2555).
//   5. (BOS-2594) the loop stays open after the first result: for FOLLOW_HOURS, every later non-interim reply from the raiser
//      or the CEO on the card's ticket (or the ticket it blocks) is mirrored into the owner's chat, so a correction travels
//      the same road as the first answer (25 Nov: "press again", then "don't press", were written only on tickets). The
//      window opens wherever the first result is settled (the raiser's reply, a line in chat, or the CEO's escalation) and
//      closes early when the raiser or the CEO sends a reply with closesOwnerLoop.
import { and, desc, eq, gt, inArray, isNotNull, isNull, lte } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, companies, decisions, ownerChatMessages, tickets } from "../db/schema.js";
import type { NotifyInput } from "./notifications.js";
import { ATTACHMENT_LINK } from "./ticket-images.js";

/** How long the raiser has to report back before the CEO is asked to (BOS-2555, the ticket's "e.g. 30 minutes"). */
export const INFO_ASK_MINUTES = 30;

/** How long after the first result later corrections and updates still go to the owner's chat (BOS-2594). */
export const FOLLOW_HOURS = 24;

const followUntil = (now: Date) => new Date(now.getTime() + FOLLOW_HOURS * 60 * 60_000);

/** Why a run started when the result never arrived is told to report back (a wake class of its own). */
export const INFO_RESULT_REASON = "a result for the owner";

type Decision = typeof decisions.$inferSelect;

/**
 * The words a card uses when its purpose is to get information from the owner. Deliberately narrow: an approval, a
 * choice between options or a to-do for the owner is not this, and neither is a card that merely asks a yes/no question.
 */
const ASK_INFO = [
  /\b(?:paste|send|share|attach|upload|forward|include|give|show)\b[^.;:\n]{0,40}\b(?:log|logs|output|error|errors|message|messages|trace|stack|screenshot|screen shot|picture|photo|image|file|csv|json|number|value|code|token|key|contents?|text)\b/i,
  /\b(?:reply|come back|get back|follow up|respond)\b[^.;:\n]{0,20}\bwith\b[^.;:\n]{1,60}/i,
  /\bwhat (?:does|did) [^.;:\n?]{1,60}\b(?:say|show)\b/i,
  /\b(?:let me know|tell me)\b[^.;:\n]{0,40}\b(?:what|how|which|when|where|who|whether)\b/i,
  /\b(?:can|could|would) you (?:paste|send|share|attach|upload|forward)\b/i,
];

/**
 * The sentence that marks a card as an information request, or null. Only a plain question card qualifies: a permission,
 * a sign-off, a deploy or a to-do is never turned into one, whatever its text says.
 */
export function infoAskOf(d: Pick<Decision, "kind" | "question" | "context">): string | null {
  if (d.kind !== "question") return null;
  const ctx = (d.context ?? {}) as { type?: string; plan?: boolean; steps?: string[]; ownerMustDo?: boolean; clearWhen?: unknown };
  if (ctx.type !== "question" || ctx.plan || ctx.ownerMustDo || (ctx.steps?.length ?? 0) > 0 || ctx.clearWhen) return null;
  const question = d.question.replace(/\s+/g, " ").trim();
  // The first paragraph is the ask; the rest is detail (triedFirst, a link, a bigger job's steps).
  const ask = question.split(/\n\n/)[0]!;
  const hit = ASK_INFO.map((r) => r.exec(ask)).find(Boolean);
  if (!hit) return null;
  return hit[0].replace(/\s+/g, " ").trim().slice(0, 120);
}

/**
 * BOS-2593 (DR-076 B): the second trigger. An owner answer that carries their own content (a picture or file, a note, or
 * words beyond the button label) owes them a reply in their chat, whatever the card's wording, steps cards included: on
 * 25 Nov "I think step 4 failed" and a screenshot on a release steps card went unanswered for over an hour.
 *
 * Only an agent's own question card (`type: "question"`, which is what plan, steps and to-do cards are): its raiser is woken
 * with the answer and the report-back note on every such card. Left out on purpose: a permission card (the note goes
 * straight into the asking run, which acts on it), a system card (Boss Man's own; its words go to the CEO through
 * raiseOwnerHandBack, and a deadline no raiser can clear would always escalate), and the other agent card types (a rule
 * proposal answered with a button wakes no raiser, so the report-back note would never arrive).
 */
export function ownContentOf(
  d: Pick<Decision, "kind" | "context" | "raisedByAgentId" | "options">,
  answer: string,
  extra: { custom?: boolean; note?: string | null },
): string | null {
  if (d.kind !== "question" || !d.raisedByAgentId) return null;
  if (((d.context ?? {}) as { type?: string }).type !== "question") return null;
  const note = extra.note?.trim() ?? "";
  if (ATTACHMENT_LINK.test(answer) || ATTACHMENT_LINK.test(note)) return "the owner attached a picture or file";
  if (note) return "the owner added a note of their own";
  // Built here, not at module level: ticket-images.ts sits in an import cycle with decisions.ts, so ATTACHMENT_LINK can
  // still be undefined while this module loads (attachment-link.test.ts loads it in that order).
  const words = answer.replace(new RegExp(ATTACHMENT_LINK.source, "g"), " ").trim();
  const options = (d.options as string[] | null) ?? [];
  if (extra.custom && words && !options.includes(words)) return "the owner answered in their own words";
  return null;
}

const short = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n);

/**
 * What the owner reads the moment their answer goes in: who has it, and that a result follows. It says the answer is
 * with the raiser (the answer path wakes them in the same step), never that they are looking at it: no run backs that
 * yet (settled fact who-is-acting, BOS-3243).
 */
export function answerReceivedLine(raiser: string, question: string, ticketId: string | null): string {
  return `Boss Man: your answer to "${short(question, 120)}" is in. It is with ${raiser}, and the result and the next step will come to you here, without you asking.${ticketId ? ` Ticket: #/tickets/${ticketId}` : ""}`;
}

/** The owner's feed flag at the same moment. */
export function answerReceivedFlag(raiser: string, question: string, ticketId: string | null): { title: string; body: string; link: string } {
  return {
    title: `Your answer is with ${raiser}`,
    body: `You sent what "${short(question, 120)}" needed. It is with ${raiser}, and the result and the next step will come to you here, without you asking.`,
    link: ticketId ? `#/tickets/${ticketId}` : "#/notifications",
  };
}

/** What the raiser reads when its card is answered with information: how to report back, in the two places the owner looks. */
export function reportBackNote(input: { ownerVoice: string; question: string; ticketId: string; ref: string | null }): string {
  return [
    `${input.ownerVoice} answered your card with the information it asked for: "${short(input.question, 200)}". What they sent is posted on this ticket's conversation.`,
    `Now report back to them. They don't read ticket pages, so two things reach them:`,
    `- Post the result on this ticket as a short status-only reply: ticket_reply with notAnAsk set to true (it asks nothing of them, so the server lets it through; an ask is still held). Say in plain words what happened and what comes next: a step they press, or "nothing to do". It is posted into their chat for them.`,
    `- Also say one line in the owner chat (the CEO's chat): the same two things in a sentence or two, naming this ticket (${input.ref ?? input.ticketId}). A line there counts too, so a result said only in the chat still reaches them.`,
    `Never put a question back to them in either; if something else is needed from them, raise a new card for that.`,
    `Only the real result counts. An interim note ("checking now, back shortly") does not: say that if you must, but keep the deadline, and post the result itself when you have it. If you cannot report at all, the CEO is asked 30 minutes after their answer and will tell them for you.`,
    `After the result, for ${FOLLOW_HOURS} hours, any later reply you or the CEO post on this ticket (a correction, a changed next step) goes into their chat too, so never leave a correction only on a ticket. When the matter is settled, send your last reply with closesOwnerLoop set to true; later replies then stay on the ticket.`,
  ].join("\n");
}

/** The owner's line when 30 minutes pass with no report: who is on it now. */
export function resultWaitingLine(raiser: string, ceo: string, question: string, ticketId: string | null): string {
  return `Boss Man: ${INFO_ASK_MINUTES} minutes on, ${raiser} hasn't reported the result of "${short(question, 120)}" yet, so I've asked ${ceo} to find out and tell you here.${ticketId ? ` Ticket: #/tickets/${ticketId}` : ""}`;
}

/** The owner's feed flag at that point. */
export function resultWaitingFlag(raiser: string, ceo: string, question: string, ticketId: string | null): { title: string; body: string; link: string } {
  return { title: `No result yet on "${short(question, 60)}"`, body: `${raiser} hasn't posted what your answer showed yet, so ${ceo} is asked to find out and tell you here.`, link: ticketId ? `#/tickets/${ticketId}` : "#/notifications" };
}

/** What the CEO reads when it is woken to post the result. */
export function ceoResultNote(input: { ownerVoice: string; raiser: string; question: string; answer: string; ticketId: string | null; ref: string | null; received: boolean }): string {
  return [
    `${input.ownerVoice} answered "${short(input.question, 200)}"${input.ref ? ` (${input.ref})` : ""} with information of their own (what the card asked for, or their own words, note or picture). ${INFO_ASK_MINUTES} minutes later nothing has reached them: ${input.raiser} didn't post a result, and the owner hasn't heard what their answer showed.`,
    `Their answer: ${short(input.answer, 300)}${input.received && input.ticketId ? " (what they sent is on the ticket's conversation; read it there, pictures and files included)" : ""}`,
    input.ticketId
      ? `Post the result for the owner now: read what they sent on ticket #/tickets/${input.ticketId}, work out what it showed, and tell them in plain words in the owner chat: what happened, and the next step (what to press, or nothing to do). You may also reply on the ticket with notAnAsk. If it needs real work, open a ticket and say so in the same line.`
      : `Post the result for the owner now: this card wasn't about a ticket, so ask ${input.raiser} what it showed (a card open on its answer), then tell the owner in plain words in their chat: what happened, and the next step (what to press, or nothing to do). If it needs real work, open a ticket and say so in the same line.`,
    ...(input.ticketId ? [`For the next ${FOLLOW_HOURS} hours, later replies from you or ${input.raiser} on that ticket (a correction, a changed next step) go into the owner's chat too; send the last one with closesOwnerLoop set to true once the matter is settled.`] : []),
  ].join("\n");
}

/** The tickets a card is about: its own, or the one it holds. */
async function aboutTickets(db: Db, d: Decision): Promise<string[]> {
  const ctx = (d.context ?? {}) as { ticketId?: unknown; blockedTicketId?: unknown };
  const own = typeof ctx.ticketId === "string" ? [ctx.ticketId] : [];
  const blocked = typeof ctx.blockedTicketId === "string" ? [ctx.blockedTicketId] : [];
  return [...new Set([...own, ...blocked])];
}

async function refOf(db: Db, companyId: string, ticketId: string | null): Promise<string | null> {
  if (!ticketId) return null;
  const [row] = await db
    .select({ number: tickets.number, prefix: companies.ticketPrefix })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(eq(tickets.id, ticketId), eq(tickets.companyId, companyId)));
  return row ? ticketRef(row.prefix, row.number) : null;
}

async function ceoOf(db: Db, companyId: string): Promise<{ id: string; name: string } | null> {
  const team = await db.select({ id: agents.id, name: agents.name, role: agents.role, retiredAt: agents.retiredAt }).from(agents).where(eq(agents.companyId, companyId));
  const ceo = team.find((a) => a.role === "ceo" && !a.retiredAt);
  return ceo ? { id: ceo.id, name: ceo.name } : null;
}

/** The owner's chat line, if one exists for this company's CEO. */
async function postOwnerLine(db: Db, input: { companyId: string; cardId: string; agentId?: string; text: string }): Promise<boolean> {
  const [line] = await db.select({ id: ownerChatMessages.id }).from(ownerChatMessages).where(and(eq(ownerChatMessages.companyId, input.companyId), eq(ownerChatMessages.infoAskCardId, input.cardId)));
  if (line) return false;
  const agentId = input.agentId ?? (await ceoOf(db, input.companyId))?.id;
  if (!agentId) return false;
  await db.insert(ownerChatMessages).values({ companyId: input.companyId, agentId, role: "system", text: input.text, infoAskCardId: input.cardId });
  return true;
}

/** A further line after the first (the result, or who is on it): the chat marks one line per card, so this one carries no id. */
async function postFollowerLine(db: Db, input: { companyId: string; cardId: string; agentId?: string; text: string }): Promise<boolean> {
  const agentId = input.agentId ?? (await ceoOf(db, input.companyId))?.id;
  if (!agentId) return false;
  await db.insert(ownerChatMessages).values({ companyId: input.companyId, agentId, role: "system", text: input.text });
  return true;
}

/**
 * After a card is answered: mark it as one the owner must hear back about, and put the line and flag in front of them at once.
 * The answer path wakes the raiser itself, with `reportBackNote`. Never throws: the answer is already saved.
 */
export async function startedInfoAnswer(
  db: Db,
  d: Decision,
  why: string,
  deps: { notify: ((n: NotifyInput) => Promise<unknown>) | null; log: (m: string) => void; now: Date },
): Promise<void> {
  const due = new Date(deps.now.getTime() + INFO_ASK_MINUTES * 60_000);
  await db.update(decisions).set({ infoAskWhy: short(why, 200), infoAskDueAt: due }).where(eq(decisions.id, d.id));
  const [raiser] = d.raisedByAgentId ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, d.raisedByAgentId)) : [];
  const name = raiser?.name ?? "the team";
  const ticketId = (await aboutTickets(db, d))[0] ?? null;
  try {
    await postOwnerLine(db, { companyId: d.companyId, cardId: d.id, text: answerReceivedLine(name, d.question, ticketId) });
  } catch (err) {
    deps.log(`answering card ${d.id} was saved, but the owner's chat line failed: ${(err as Error).message}`);
  }
  if (!deps.notify) return;
  try {
    await deps.notify({ companyId: d.companyId, agentId: null, level: "flag", ...answerReceivedFlag(name, d.question, ticketId) });
  } catch (err) {
    deps.log(`answering card ${d.id} was saved, but the owner's "answer received" flag failed: ${(err as Error).message}`);
  }
}

/**
 * A reply that only says work is still going: the deadline stays, and nobody treats it as the result (Rex's review of BOS-2555).
 * A real result can contain these words, so a line is checked for a next step before it is taken as interim.
 */
const INTERIM = /\b(?:still (?:looking|checking|investigating|digging|working)|checking (?:now|it|this|into)|back shortly|will (?:report|update|follow up|get back|come back)|more (?:soon|shortly)|stand ?by|give me (?:a|some) (?:moment|minute|hour)|nothing to report yet|not yet)\b/i;

/** Whether a reply is only an interim "still working" note, which never counts as the result. */
export function isInterimReply(text: string): boolean {
  return INTERIM.test(text);
}

/**
 * Whether the raiser has said the result in the owner's chat, for this card, since the answer (Rex's review of BOS-2555: the
 * note tells the raiser to say a line there, so that line has to clear the deadline too). A line in the raiser's own thread is
 * the owner reading it, which is the whole point, so any non-interim reply from the raiser since the answer counts; an interim
 * "still working" line does not.
 */
export async function reportedInChat(db: Db, d: Decision, since: Date, raiserAgentId: string | null): Promise<boolean> {
  if (!raiserAgentId) return false;
  const replies = await db
    .select({ text: ownerChatMessages.text })
    .from(ownerChatMessages)
    .where(and(eq(ownerChatMessages.companyId, d.companyId), eq(ownerChatMessages.agentId, raiserAgentId), eq(ownerChatMessages.role, "assistant"), gt(ownerChatMessages.createdAt, since)))
    .orderBy(desc(ownerChatMessages.createdAt))
    .limit(20);
  return replies.some((r) => r.text && !isInterimReply(r.text));
}

type SweepDeps = {
  /** Sends a flag to the owner's feed. */
  notify: (n: NotifyInput) => Promise<unknown>;
  /** Wakes an agent (the scheduler's notify). */
  wake: (input: { agentId: string; reason: string; note: string; ticketId?: string | null; priority?: number }) => Promise<unknown>;
  log?: (m: string) => void;
};

/**
 * BOS-2555 step 3: an information card whose answer has had no outcome for INFO_ASK_MINUTES wakes the CEO to post it, and
 * puts a line and a flag in front of the owner saying so. Cleared before the wake, so a pass and a restart never double-post.
 */
export async function reportDueInfoAnswers(db: Db, now: Date, deps: SweepDeps): Promise<{ woken: number }> {
  const due = await db
    .select()
    .from(decisions)
    .where(and(isNotNull(decisions.infoAskDueAt), lte(decisions.infoAskDueAt, now), eq(decisions.status, "answered")))
    .limit(20);
  let woken = 0;
  for (const d of due) {
    // A result already posted in the owner's chat (the raiser was told to say one line there) means nobody needs waking.
    if (await reportedInChat(db, d, d.answeredAt ?? d.infoAskDueAt!, d.raisedByAgentId)) {
      await db.update(decisions).set({ infoAskDueAt: null, infoAskFollowUntil: followUntil(now) }).where(and(eq(decisions.id, d.id), eq(decisions.infoAskDueAt, d.infoAskDueAt!)));
      continue;
    }
    // The CEO is now on it: its later replies on the ticket (and the raiser's late ones) reach the owner too (BOS-2594).
    const [claimed] = await db
      .update(decisions)
      .set({ infoAskDueAt: null, infoAskNaggedAt: now, infoAskFollowUntil: followUntil(now) })
      .where(and(eq(decisions.id, d.id), eq(decisions.infoAskDueAt, d.infoAskDueAt!)))
      .returning({ id: decisions.id });
    if (!claimed) continue;
    try {
      if (await escalateToCeo(db, d, now, deps)) woken++;
    } catch (err) {
      deps.log?.(`reporting the result of card ${d.id} failed: ${(err as Error).message}`);
      // Put the deadline back, an hour out, so a broken wake doesn't spin on every pass.
      await db.update(decisions).set({ infoAskDueAt: new Date(now.getTime() + 60 * 60_000), infoAskNaggedAt: null, infoAskFollowUntil: null }).where(eq(decisions.id, d.id));
    }
  }
  return { woken };
}

async function escalateToCeo(db: Db, d: Decision, now: Date, deps: SweepDeps): Promise<boolean> {
  const ceo = await ceoOf(db, d.companyId);
  if (!ceo) {
    // No CEO to hand it to: keep the deadline, a day out, and log it, rather than losing the result silently (Rex's review).
    deps.log?.(`card ${d.id} asked the owner for information and no result came, but this company has no CEO to post it.`);
    await db.update(decisions).set({ infoAskDueAt: new Date(now.getTime() + 24 * 60 * 60_000), infoAskNaggedAt: null, infoAskFollowUntil: null }).where(eq(decisions.id, d.id));
    return false;
  }
  const [raiser] = d.raisedByAgentId ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, d.raisedByAgentId)) : [];
  const name = raiser?.name ?? "the team";
  const ticketId = (await aboutTickets(db, d))[0] ?? null;
  const ref = await refOf(db, d.companyId, ticketId);
  // Written before the wake, so the owner hears from the facts even if no run starts; one line per card.
  try {
    await postFollowerLine(db, { companyId: d.companyId, cardId: d.id, text: resultWaitingLine(name, ceo.name, d.question, ticketId) });
  } catch (err) {
    deps.log?.(`telling the owner no result arrived on card ${d.id} failed: ${(err as Error).message}`);
  }
  const flag = resultWaitingFlag(name, ceo.name, d.question, ticketId);
  await deps.notify({ companyId: d.companyId, agentId: null, level: "flag", ...flag });
  // The CEO is woken on the ticket, so its run opens with the conversation (what the owner sent) in front of it. A card with
  // no ticket of its own wakes on the raiser alone, and the note says where to read the answer instead of a dead ticket link.
  await deps.wake({ agentId: ceo.id, reason: INFO_RESULT_REASON, ticketId, priority: 4, note: ceoResultNote({ ownerVoice: "The owner", raiser: name, question: d.question, answer: d.answer ?? "", ticketId, ref, received: true }) });
  return true;
}

/**
 * BOS-2555: the result of an information card, in the owner's chat (a line from the facts) and their feed. The first line for
 * the card is the raiser's, in their own thread; later lines go to the CEO chat, where the owner was already told it was with
 * someone. An interim "still working" reply is not the result and leaves the deadline running. Never throws: the ticket reply
 * itself is already saved.
 */
export async function noteResultReported(db: Db, input: { companyId: string; ticketId: string; agentId: string; text: string; closes?: boolean }, deps: { notify: (n: NotifyInput) => Promise<unknown>; log?: (m: string) => void; now?: Date }): Promise<boolean> {
  try {
    // Only cards still owed their first result: a card already reported stays open for corrections (mirrorLaterReply), and
    // must not shadow a newer card on the same ticket that is still waiting (BOS-2594).
    const cards = await db
      .select()
      .from(decisions)
      .where(and(eq(decisions.companyId, input.companyId), eq(decisions.raisedByAgentId, input.agentId), eq(decisions.status, "answered"), isNotNull(decisions.infoAskWhy), isNotNull(decisions.infoAskDueAt)))
      .orderBy(desc(decisions.answeredAt))
      .limit(10);
    const about = await Promise.all(cards.map(async (c) => ({ card: c, tickets: await aboutTickets(db, c) })));
    // An interim "still working" reply is not the result: it stays on the ticket, and the deadline runs on (Rex's review).
    if (isInterimReply(input.text)) return false;
    // A card with no ticket of its own can't be matched by ticket: the raiser is the only link, so its newest such card counts.
    const card = about.find((x) => x.tickets.includes(input.ticketId)) ?? about.find((x) => x.tickets.length === 0);
    if (!card) return false;
    // Cleared first, conditional on the deadline: a second reply, or the 30-minute sweep, never posts a second result. The
    // same write opens the window for later corrections, unless this reply already closes the matter (BOS-2594).
    const [claimed] = await db
      .update(decisions)
      .set({ infoAskDueAt: null, infoAskFollowUntil: input.closes ? null : followUntil(deps.now ?? new Date()) })
      .where(and(eq(decisions.id, card.card.id), isNotNull(decisions.infoAskDueAt)))
      .returning({ id: decisions.id });
    if (!claimed) return false;
    const [raiser] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, input.agentId));
    const name = raiser?.name ?? "The team";
    const ref = await refOf(db, input.companyId, input.ticketId);
    const text = short(input.text, 600);
    const [line] = await db.select({ id: ownerChatMessages.id, agentId: ownerChatMessages.agentId }).from(ownerChatMessages).where(and(eq(ownerChatMessages.companyId, input.companyId), eq(ownerChatMessages.infoAskCardId, card.card.id)));
    const body = `${name} checked what you sent. Result: ${text}${ref ? ` Ticket: #/tickets/${input.ticketId}` : ""}`;
    if (line) {
      // In the thread the owner was told it was in (the CEO chat): a message there, so it reads as the answer, not a note.
      await db.insert(ownerChatMessages).values({ companyId: input.companyId, agentId: line.agentId, role: "assistant", text: body });
    } else {
      // A card with no line to the owner (answered before this existed, or a company with no CEO chat): their own thread gets it.
      await postOwnerLine(db, { companyId: input.companyId, cardId: card.card.id, agentId: input.agentId, text: body });
    }
    await deps.notify({ companyId: input.companyId, agentId: null, level: "flag", title: `Result on "${short(card.card.question, 60)}"`, body: `${name} reported back${ref ? ` on ${ref}` : ""}: ${short(text, 400)}`, link: `#/tickets/${input.ticketId}` });
    return true;
  } catch (err) {
    deps.log?.(`posting the result of a card answer in the owner's chat failed: ${(err as Error).message}`);
    return false;
  }
}

/**
 * BOS-2594: a reply after the first result, from the raiser or the CEO, on a ticket an open loop is about, goes into the owner's
 * chat (one line and one flag per reply, however many cards it matches). An interim note does not. `closes` posts it as the
 * last word and ends the loop. A card with no ticket of its own is left out: only the raiser links it, so every reply that
 * agent wrote on any ticket would be mirrored. Never throws: the ticket reply itself is already saved.
 */
export async function mirrorLaterReply(
  db: Db,
  input: { companyId: string; ticketId: string; agentId: string; text: string; closes?: boolean },
  deps: { notify: (n: NotifyInput) => Promise<unknown>; log?: (m: string) => void; now?: Date },
): Promise<boolean> {
  try {
    const now = deps.now ?? new Date();
    if (!input.closes && isInterimReply(input.text)) return false;
    const open = await db
      .select()
      .from(decisions)
      .where(and(eq(decisions.companyId, input.companyId), eq(decisions.status, "answered"), isNull(decisions.infoAskDueAt), gt(decisions.infoAskFollowUntil, now)))
      .orderBy(desc(decisions.answeredAt))
      .limit(20);
    if (!open.length) return false;
    const ceo = await ceoOf(db, input.companyId);
    const writerMay = (c: Decision) => c.raisedByAgentId === input.agentId || ceo?.id === input.agentId;
    const mine = [];
    for (const c of open) if (writerMay(c) && (await aboutTickets(db, c)).includes(input.ticketId)) mine.push(c);
    if (!mine.length) return false;
    const card = mine[0]!;
    if (input.closes) await db.update(decisions).set({ infoAskFollowUntil: null }).where(inArray(decisions.id, mine.map((c) => c.id)));
    const [writer] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, input.agentId));
    const name = writer?.name ?? "The team";
    const ref = await refOf(db, input.companyId, input.ticketId);
    const text = short(input.text, 600);
    // The thread the owner was told the answer is in (the CEO chat, by default); else the CEO's, else the writer's own.
    const [line] = await db.select({ agentId: ownerChatMessages.agentId }).from(ownerChatMessages).where(and(eq(ownerChatMessages.companyId, input.companyId), eq(ownerChatMessages.infoAskCardId, card.id)));
    const agentId = line?.agentId ?? ceo?.id ?? input.agentId;
    const body = `${name}, a later word on "${short(card.question, 120)}": ${text}${input.closes ? " (This matter is now closed.)" : ""} Ticket: #/tickets/${input.ticketId}`;
    await db.insert(ownerChatMessages).values({ companyId: input.companyId, agentId, role: "assistant", text: body });
    await deps.notify({ companyId: input.companyId, agentId: null, level: "flag", title: `Update on "${short(card.question, 60)}"`, body: `${name}${ref ? ` on ${ref}` : ""}: ${short(text, 400)}`, link: `#/tickets/${input.ticketId}` });
    return true;
  } catch (err) {
    deps.log?.(`posting a later reply on a card answer into the owner's chat failed: ${(err as Error).message}`);
    return false;
  }
}

