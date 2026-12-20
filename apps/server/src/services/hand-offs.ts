// BOS-1361: a ticket that closes by handing work to someone must open that work. Two parts:
// the follow-ups an agent lists on set_ticket_state (opened as linked tickets), and the plain
// wording check that refuses "done" when the summary or last reply hands work on and no follow-up
// or reason was given. The wording check is deliberately simple and listed here, in one place: a
// false positive is cleared with noFollowUpReason, so it never blocks for good. Boss Man never
// guesses a follow-up from text and opens it itself.
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { acceptanceCriteriaSchema, carriedCriteria, criteriaText, criterionText, isTaskSize, isUsabilityCriterion, needsLiveCheck, readCriteria, readVerdicts, ticketRef, type Criterion } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, companies, features, ticketMessages, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { foldFollowUpIntoCheck, openLongWatchChecks } from "./after-merge-check-tickets.js";
import { similarTickets } from "./duplicate-titles.js";
import type { workService } from "./work.js";

type Work = ReturnType<typeof workService>;

/** The wording that reads as "someone else will do the next bit". Edit this list only; the tests sample it against ordinary summaries. */
const SUBJECT_NOT_A_NAME = "(?:It|This|That|They|There|We|I|The|These|Those|He|She|You|Tests|All|Nothing|Everything)";
const HAND_ON_VERBS = "(?:attach|create|open|file|add|write|pick up|follow up|take over|take it|handle|finish|build|do the|do it|decide|fix|schedule|raise|wire)";
export const HAND_OFF_WORDING: readonly { label: string; re: RegExp }[] = [
  { label: '"the CEO will / should / needs to"', re: /\bceo (?:will|should|needs to|must)\b/i },
  { label: '"for <someone> to <do something>"', re: new RegExp(`\\bfor (?:the )?[\\w-]+ to ${HAND_ON_VERBS}\\b`, "i") },
  { label: '"hand(ed) (off/over) to"', re: /\bhand(?:ed|s|ing)?\s+(?:it |this |that |them |the work |the rest )?(?:off |over )?to\b/i },
  { label: '"next: <someone>"', re: /\bnext:\s*\S/i },
  { label: '"<Name> will <do something>"', re: new RegExp(`\\b(?!${SUBJECT_NOT_A_NAME}\\b)[A-Z][\\w-]+ will ${HAND_ON_VERBS}\\b`) },
];

/** The first hand-off phrase found in the texts, or null. */
export function handOffPhrase(...texts: (string | null | undefined)[]): { label: string; quote: string } | null {
  for (const t of texts) {
    if (!t) continue;
    for (const { label, re } of HAND_OFF_WORDING) {
      const m = re.exec(t);
      if (m) return { label, quote: t.slice(Math.max(0, m.index - 20), m.index + m[0].length + 30).replace(/\s+/g, " ").trim() };
    }
  }
  return null;
}

/**
 * BOS-2682: a delivered feature is baselined. Adding a ticket to a released feature (create_ticket featureId,
 * update_ticket featureId, the feature's own "add a ticket" route) is refused unless the caller gives an
 * exceptionReason, and then the reason is kept on the ticket and in the activity log. The typical exception is a
 * bug fix that restores what the released feature promised. Returns the refusal, or null when it may join.
 */
export function baselineRefusal(feature: { title: string; status: string; id: string }, exceptionReason: string | undefined | null): string | null {
  if (feature.status !== "released") return null;
  if (exceptionReason?.trim()) return null;
  return `The feature "${feature.title}" is released, so it is baselined: its promised work is delivered, and new work on it is filed as its own feature (create_feature) instead of a ticket that never lets it close. If this restores what the feature promised (a bug fix), pass exceptionReason (one line saying what is broken) and the ticket joins it.`;
}

/**
 * BOS-2682: whether a follow-up inherits the closing ticket's feature. Only when the feature is not released yet
 * and the follow-up carries a failed or unreported criterion of it: the feature's promised work isn't delivered
 * without that. Anything else (an enhancement, a tidy-up) is filed with no feature, so the feature can close.
 */
export function followUpJoinsFeature(feature: { status: string } | null | undefined, carried: readonly unknown[]): boolean {
  return !!feature && feature.status !== "released" && carried.length > 0;
}

export const followUpInheritsLine = (feature: { title: string; status: string }): string =>
  `**Why it is in the feature "${feature.title}":** it carries work the feature (not released yet) still promises, so it belongs to it.`;

/**
/**
 * BOS-2679: wording that names a known edge case or limitation. Such a case needs a follow-up ticket, a ticket id in the
 * same sentence, or noFollowUpReason. Edit this list only; a false positive is cleared with noFollowUpReason.
 */
export const EDGE_CASE_WORDING: readonly { label: string; re: RegExp }[] = [
  { label: '"edge case"', re: /\bedge[- ]cases?\b/i },
  { label: '"known limitation / issue / gap"', re: /\bknown (?:limitations?|issues?|gaps?|caveats?|problems?)\b/i },
  { label: '"limitation(s)" or "caveat(s)"', re: /\b(?:limitations?|caveats?)\b/i },
  { label: '"not handled"', re: /\b(?:not|isn['’]t|aren['’]t|n['’]t|never) (?:yet )?handled\b|\bunhandled\b|\b(?:does not|doesn['’]t|do not|don['’]t|won['’]t|will not|can['’]t|cannot) (?:yet )?(?:handle|cover)\b/i },
  { label: '"may/can still hide or miss"', re: /\b(?:may|can|could|might) (?:still )?(?:hide|miss|show a stale)\b/i },
];
const TICKET_ID_IN_SENTENCE = /\b[A-Z]{2,6}-\d{1,6}\b/;

/** The first edge-case phrase found whose sentence names no ticket id, or null. */
export function edgeCasePhrase(...texts: (string | null | undefined)[]): { label: string; quote: string } | null {
  for (const t of texts) {
    if (!t) continue;
    for (const sentence of t.split(/(?<=[.!?;])\s+|\n+/)) {
      if (TICKET_ID_IN_SENTENCE.test(sentence)) continue;
      for (const { label, re } of EDGE_CASE_WORDING) {
        const m = re.exec(sentence);
        if (m) return { label, quote: sentence.replace(/\s+/g, " ").trim().slice(0, 120) };
      }
    }
  }
  return null;
}

/** The line in the reviewer's brief (BOS-2679). */
export const EDGE_CASE_REVIEW_LINE = "Known edge cases (BOS-2679): if the summary or the author's replies name an edge case, limitation, caveat or \"not handled\" case and no ticket id, followUps entry or noFollowUpReason covers it, request changes: it must be ticketed, not just mentioned.";

/**
 * BOS-3954, from the escapes of 30 Nov to 7 Dec: BOS-3863 and BOS-3882 (animated read), BOS-3563, BOS-3287 and BOS-3942
 * (clock date), BOS-3396 (count-all). The numbers stay out of the line: on anyone else's Boss Man they point at nothing.
 */
export const TEST_SHAPES_REVIEW_LINE =
  'Tests that pass at the gate and fail on GitHub or later: for every test the branch adds or changes, request changes on three shapes. (1) Animated read: a read of the page taken straight after a browser action that animates (scroll, focus, a transition) instead of waiting on the state with a deadline. (2) Clock date: a fixed calendar date or time, or a ratio of two wall-clock timings, instead of a date worked out from the clock or a count of what happened. (3) Count-all: an assertion that counts every row or card of the page instead of only its own kind, so the next ticket\'s new card breaks it.';
export const FOLLOW_UP_HELP = "followUps: work you are handing on, one entry each {title, assignee (an agent's name, or \"CEO\"), why, criterion?}. Boss Man opens each as a ticket in the same project, linked to this one, and wakes the assignee. It is NOT put under this ticket's feature: a delivered feature is baselined, and an enhancement to it is a new feature (create_feature), unless the follow-up is carrying a criterion this ticket's feature still promises and the feature is not released yet (then it joins the feature, and the ticket says why). When this ticket's criteria leave one failed or not reported, the follow-up gets that criterion's text, unchanged, as its own acceptance criterion (all of them when the entry names no criterion): the new ticket then has to show the outcome, not just do the task. criterion names one, by its number, to carry exactly that one. A carried after-merge criterion that needs a watch of a day or more (\"over 3 days live\", \"a week on\", \"for 48 hours\") or waits on a future event (\"after the next beta release\", \"one real install\") is opened as its own check ticket, waiting on the follow-up's merge, so the follow-up can close once it is live. BOS-2927: with more than one follow-up (or any entry that names a criterion), every criterion this ticket left failed (on done, also not reported) must be carried by exactly one follow-up, named by its number; an entry that names none carries none. When one criterion spans several follow-ups, each of them names it and gives its own share as criteria: [\"its own text\"] (different for each); the original text is then not carried. Your own criteria take the same shapes as create_ticket: a string (before merge) or {text, after: \"merge\"} (once live); one written before-merge that says it needs the live host or live data (\"on the live\", \"live data\", \"after deploy\") is refused once, naming it, and the same call again goes through (BOS-3244). A carried criterion that is after merge, or needs a real host, a watch or a future event, is never a before-merge criterion of the follow-up: it is opened as a check ticket that waits on the follow-up's merge. Give each follow-up its own criteria (the carried ones, or criteria: [text, ...]) and a size (1, 2, 3, 5 or 8): one with no criteria besides the usability gate, or no size, is opened in backlog with no assignee and a \"needs criteria and size\" line, and assign_ticket refuses it until it has both (update_ticket sets them). Boss Man never writes criteria for you. Only the CEO or a manager can assign a follow-up to a colleague; from anyone else a named colleague is kept as a suggested assignee and the ticket goes to the CEO. An entry whose title is similar to an open ticket in the same project is not opened; the move's result names that open ticket, and the entry's notDuplicateReason opens it anyway (the same check create_ticket makes). Opened only on a real change of state. Use it whenever the summary or a reply says someone else will do something next. noFollowUpReason: when nothing is handed on although the wording sounds like it (up to 240 characters).";

export const followUpsSchema = z.array(z.object({ title: z.string().trim().min(1).max(200), assignee: z.string().trim().min(1).max(100), why: z.string().trim().min(1).max(1500), criterion: z.number().int().min(1).max(10).optional().describe("The number (1-based) of this ticket's criterion to carry into the follow-up, when only one applies. Left out, every failed or not-yet-reported criterion is carried when this is the only follow-up; with several follow-ups an entry that names none carries none."), criteria: acceptanceCriteriaSchema.max(5).optional().describe("The follow-up's own acceptance criteria (up to 5), written by you: added to any it carries. Each is a string (checked before merge) or {text, after: \"merge\"} (checked once the work is live), the same shapes as create_ticket. When one criterion spans several follow-ups, each gives its own share here."), size: z.number().int().refine(isTaskSize, "size is 1, 2, 3, 5 or 8").optional().describe("The follow-up's size (1, 2, 3, 5 or 8). Without it, the follow-up stays in backlog until someone sets it."), notDuplicateReason: z.string().trim().max(240).optional().describe("One line: why this follow-up is different from an open ticket in the project with a similar title. Boss Man does not open a follow-up whose title is similar to an open ticket in the same project (as create_ticket refuses one); the move's result names that open ticket. Give this to open it anyway; the reason is kept on the new ticket.") })).max(20);
export type FollowUpInput = z.infer<typeof followUpsSchema>[number];

/** BOS-2927: the 1-based numbers of the criteria a hand-on carries: reported fail, and on a move to done also not reported. */
function handedOnNumbers(criteria: readonly Criterion[], note: string | null | undefined, state: string): number[] {
  return readVerdicts(criteria, note).flatMap((r, i) => (r.verdict === "fail" || (state === "done" && r.verdict !== "pass") ? [i + 1] : []));
}

/** BOS-2927: with several follow-ups, or one naming a criterion, a follow-up carries only the criteria it names. */
const spreadOut = (followUps: readonly FollowUpInput[]): boolean => followUps.length > 1 || followUps.some((f) => f.criterion !== undefined);

/**
 * BOS-2927 (item 1): the refusal for a hand-on that leaves a handed-on criterion with no follow-up, or gives one to two
 * follow-ups without each having its own share (its own text, different from the other's); null when fine.
 */
export function carryAssignmentRefusal(criteriaRaw: unknown, note: string | null | undefined, followUps: readonly FollowUpInput[], state: string): string | null {
  if (!spreadOut(followUps)) return null;
  const criteria = readCriteria(criteriaRaw);
  // not state: a local built and dropped within this call
  const claims = new Map<number, FollowUpInput[]>();
  for (const f of followUps) if (f.criterion !== undefined) claims.set(f.criterion, [...(claims.get(f.criterion) ?? []), f]);
  for (const [n, who] of claims) {
    if (who.length < 2) continue;
    const names = who.map((f) => `"${f.title}"`).join(" and ");
    const shares = who.map((f) => (f.criteria ?? []).map((s) => criterionText(s).toLowerCase().replace(/\s+/g, " ")).join("\n"));
    if (shares.some((s) => !s)) return `Criterion ${n} ("${criterionText(criteria[n - 1] ?? "")}") is carried by ${names}. A criterion goes to one follow-up. If it spans several, give each its own share: criteria: ["<the part this follow-up shows>"] on every entry that names criterion ${n}, with different text for each. Otherwise drop criterion ${n} from all but one.`;
    if (new Set(shares).size < shares.length) return `Criterion ${n} is carried by ${names} with the same share text. Each follow-up needs its own share (different text) of criterion ${n}, or drop it from all but one.`;
  }
  const loose = handedOnNumbers(criteria, note, state).filter((n) => !claims.has(n));
  if (loose.length) return `${loose.length === 1 ? "Criterion" : "Criteria"} ${loose.join(", ")} ("${loose.map((n) => criterionText(criteria[n - 1] ?? "")).join('", "')}") ${loose.length === 1 ? "is" : "are"} failed${state === "done" ? " or not reported" : ""} but no follow-up carries ${loose.length === 1 ? "it" : "them"}, so the outcome would be lost. Put criterion: ${loose[0]} on the follow-up that does it (an entry that names no criterion carries none when there are several), or report ${loose.length === 1 ? "it" : "each"} pass first.`;
  return null;
}

/**
 * BOS-2927: the criteria follow-up number `i` gets: the ones it carries (see spreadOut; a criterion shared with another
 * follow-up is replaced by this one's own share) plus its own, with any that can only be settled live marked after merge
 * so they open as check tickets and never become before-merge criteria of the follow-up.
 */
export function followUpCriteria(criteriaRaw: unknown, note: string | null | undefined, followUps: readonly FollowUpInput[], i: number): Criterion[] {
  const f = followUps[i]!;
  const criteria = readCriteria(criteriaRaw);
  const shared = f.criterion !== undefined && followUps.filter((g) => g.criterion === f.criterion).length > 1;
  const carried = shared || (f.criterion === undefined && spreadOut(followUps)) ? [] : (carriedCriteria(criteria, note, f.criterion !== undefined ? [f.criterion] : undefined) ?? []);
  return [...carried, ...(f.criteria ?? [])].map((c) => (needsLiveCheck(c) && typeof c === "string" ? { text: c, after: "merge" as const } : c));
}

/**
 * BOS-3244: wording that says a before-merge criterion can only be settled on the live host or live data (BOS-3206: three
 * such criteria were filed before-merge and all three reviews asked for changes). Edit this list only. It is a hint, so a
 * false positive costs one refusal: the same call again goes through.
 */
export const LIVE_DATA_WORDING = /\b(?:on (?:the )?live\b|live (?:data|host|server|site|system)\b|on (?:the )?(?:real |production |owner'?s )?(?:server|host)\b|after (?:the )?(?:deploy|go-?live|release|rollout)\w*|after (?:the )?(?:correction|backfill|migration|sweep|cleanup|repair|job)s? (?:runs?|has run|have run|finish(?:es)?|completes?)\b|in production|on production)/i;

/** BOS-3244: the follow-up criteria written as plain strings (before merge) that read as live-host or live-data checks. */
export function liveDataCriteria(followUps: readonly FollowUpInput[]): { title: string; text: string }[] {
  return followUps.flatMap((f) => (f.criteria ?? []).flatMap((c) => (typeof c === "string" && !needsLiveCheck(c) && LIVE_DATA_WORDING.test(c) ? [{ title: f.title, text: c }] : [])));
}

const LIVE_REFUSAL_KIND = "follow_up_live_criterion_refused";

/**
 * BOS-3244: the one-time refusal for a follow-up whose own criterion is before-merge but says it needs the live host or live
 * data. It names each criterion and suggests {text, after: "merge"}. Boss Man keeps what it refused on the closing ticket, so
 * the same call again (the same texts) goes through: it never traps the agent. Null when fine or already refused once.
 */
export async function followUpLiveRefusal(db: Db, ctx: { companyId: string; ticketId: string; agentId: string | null }, followUps: readonly FollowUpInput[]): Promise<string | null> {
  const hits = liveDataCriteria(followUps);
  if (!hits.length) return null;
  const told = await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, ctx.ticketId), eq(activity.kind, LIVE_REFUSAL_KIND)));
  const seen = new Set(told.flatMap((r) => ((r.detail as { texts?: unknown } | null)?.texts as string[] | undefined) ?? []));
  if (hits.every((h) => seen.has(h.text))) return null;
  await record(db, { companyId: ctx.companyId, ticketId: ctx.ticketId, agentId: ctx.agentId, kind: LIVE_REFUSAL_KIND, summary: `Follow-up criteria that read as live checks were refused once: ${hits.map((h) => `"${h.text}"`).join(", ")}`, detail: { texts: hits.map((h) => h.text) } });
  return `A follow-up criterion is a before-merge check, but it reads as one that can only be settled on the live host or live data (BOS-3206): ${hits.map((h) => `"${h.text}" (follow-up "${h.title}")`).join("; ")}. A reviewer can't check that before merge and will ask for changes. Write it as {text: "...", after: "merge"} so it is checked once the work is live. If it really can be checked before merge, send the same call again and it goes through.`;
}

/** BOS-2927 (item 3): a follow-up is ready to build with a criterion besides the usability gate and a size. */
export const followUpReady = (criteria: readonly Criterion[], size: number | null | undefined): boolean => criteria.some((c) => !isUsabilityCriterion(c)) && isTaskSize(size);

/** The footer line of a follow-up ticket's body, as Boss Man writes it now (BOS-3646: it had an internal ticket number before). */
export const FOLLOW_UP_FOOTER = "Opened by Boss Man as a follow-up when the ticket above closed.";
/** The start of the line follow-ups opened until BOS-3646 carry in their body (it went on with a ticket number, left out here). */
const FOLLOW_UP_FOOTER_BEFORE = "Opened by Boss Man from the closing ticket's followUps";
/** True when a ticket body was written by openFollowUps: with today's footer, or the earlier one (tickets opened before the wording changed). */
export const isFollowUpBody = (body: string | null | undefined): boolean => !!body && (body.includes(FOLLOW_UP_FOOTER) || body.includes(FOLLOW_UP_FOOTER_BEFORE));

/** BOS-2927 (item 3): assign_ticket's refusal for a ticket Boss Man opened from followUps that still lacks criteria or a size; null when fine. */
export async function followUpNotReadyRefusal(db: Db, ticketId: string): Promise<string | null> {
  const [t] = await db.select({ criteria: tickets.acceptanceCriteria, size: tickets.size, body: tickets.body }).from(tickets).where(eq(tickets.id, ticketId));
  // A primary-key read first: every follow-up Boss Man opens carries this footer line, so an ordinary ticket never reaches the activity scan.
  if (!t || !isFollowUpBody(t.body)) return null;
  const [opened] = await db.select({ id: activity.id }).from(activity).where(and(eq(activity.kind, "follow_up"), sql`${activity.detail}->>'followUpTicketId' = ${ticketId}`)).limit(1);
  if (!opened) return null;
  const hasCriteria = readCriteria(t.criteria).some((c) => !isUsabilityCriterion(c));
  if (hasCriteria && isTaskSize(t.size)) return null;
  const lacks = [hasCriteria ? null : "acceptance criteria of its own (only the usability gate is there)", isTaskSize(t.size) ? null : "a size"].filter(Boolean).join(" and ");
  return `This ticket was opened from a closing ticket's followUps and needs criteria and size before it is assigned: it has no ${lacks}. Set them with update_ticket (acceptanceCriteria written by the closing agent or the CEO, size 1, 2, 3, 5 or 8), then assign it.`;
}

/**
 * BOS-2599 (cock-ups G1): the refusal for a follow-up that names a criterion which can't be carried (no such criterion, or
 * already reported pass); null when fine. Checked before the move so a wrong number refuses early, like a wrong assignee.
 */
export function criterionCarryRefusal(criteriaRaw: unknown, note: string | null | undefined, followUps: readonly FollowUpInput[]): string | null {
  const criteria = readCriteria(criteriaRaw);
  for (const f of followUps) {
    if (f.criterion === undefined) continue;
    const c = criteria[f.criterion - 1];
    if (!c) return `follow-up "${f.title}" names criterion ${f.criterion}, but this ticket has ${criteria.length ? `only ${criteria.length}` : "no"} criteria. Number it from 1 in the order they are listed, or leave criterion out to carry every failed or not-yet-reported one.`;
    const verdict = readVerdicts(criteria, note)[f.criterion - 1]?.verdict;
    if (verdict === "pass") return `follow-up "${f.title}" names criterion ${f.criterion} ("${criterionText(c)}"), but it is already reported pass, so there is no lost outcome to carry. Drop the criterion, or name the one that failed or is not reported yet.`;
  }
  return null;
}

/** The refusal for a move to done that hands work on with no follow-up and no reason; null when fine. */
export async function handOffRefusal(db: Db, ticketId: string, summary: string | undefined, given: { followUps?: unknown[]; noFollowUpReason?: string }, edgeCaseOnly = false): Promise<string | null> {
  if (given.followUps?.length || given.noFollowUpReason?.trim()) return null;
  const [last] = await db.select({ text: ticketMessages.text }).from(ticketMessages).where(and(eq(ticketMessages.ticketId, ticketId), eq(ticketMessages.author, "agent"))).orderBy(desc(ticketMessages.createdAt)).limit(1);
  const hit = edgeCaseOnly ? null : handOffPhrase(summary, last?.text);
  if (!hit) {
    const edge = edgeCasePhrase(summary, last?.text);
    if (!edge) return null;
    return `The summary or the last reply names a known edge case or limitation ("${edge.quote}", matched ${edge.label}), but no ticket covers it, so it would be forgotten when this closes. Pass followUps on set_ticket_state: [{title, assignee, why}] so Boss Man opens a ticket for it, or put its ticket id (like BOS-123) in the same sentence. If it is a false alarm or already handled, pass noFollowUpReason (one line) instead.`;
  }
  return `The summary or the last reply hands work to someone else ("${hit.quote}", matched ${hit.label}), but nothing puts that work on their queue, so it would be lost when this closes. Pass followUps on set_ticket_state: [{title, assignee, why}] and Boss Man opens each as a linked ticket. If nothing is handed on and this wording is a false alarm, pass noFollowUpReason (one line) instead.`;
}

/** Looks the assignees up before the move, so a wrong name refuses early. Returns agent ids in order, or an error. */
export async function resolveFollowUpAssignees(db: Db, companyId: string, followUps: FollowUpInput[], isManager: boolean): Promise<{ ids: string[]; suggested: (string | null)[] } | { error: string }> {
  const team = await db.select({ id: agents.id, name: agents.name, role: agents.role, paused: agents.paused }).from(agents).where(and(eq(agents.companyId, companyId), isNull(agents.retiredAt), sql`${agents.duty} is distinct from 'assistant'`));
  const ids: string[] = [];
  const suggested: (string | null)[] = [];
  const ceo = team.find((x) => x.role === "ceo");
  for (const f of followUps) {
    const a = /^ceo$/i.test(f.assignee) ? ceo : team.find((x) => x.name.toLowerCase() === f.assignee.toLowerCase());
    if (!a) return { error: `No active agent called ${f.assignee} in your company (use "CEO" for the CEO). Valid names: ${team.map((x) => x.name).join(", ")}.` };
    if (a.paused) return { error: `${a.name} is paused, so they would not pick up "${f.title}". Pick someone else.` };
    // Same rule as create_ticket (delegateTarget): only the CEO or a manager assigns work to a colleague. Anyone else's
    // follow-up goes to the CEO to triage, with the named colleague kept as a suggestion (BOS-1361 security review).
    if (!isManager && a.role !== "ceo") {
      if (!ceo) return { error: "Your company has no CEO to triage this follow-up." };
      ids.push(ceo.id);
      suggested.push(a.name);
    } else {
      ids.push(a.id);
      suggested.push(null);
    }
  }
  return { ids, suggested };
}

/** Opens each follow-up as a ready ticket in the closing ticket's project, with a link each way (BOS-2682: only joins its feature when the feature is unreleased and the follow-up carries its criterion). */
export async function openFollowUps(db: Db, work: Work, ticketId: string, followUps: FollowUpInput[], assigneeIds: string[], byAgentId: string | null, opts: { isManager: boolean; suggested: (string | null)[] }) {
  const [row] = await db.select({ t: tickets, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, ticketId));
  if (!row) return [];
  const { t, prefix } = row;
  const ref = ticketRef(prefix, t.number) ?? `"${t.title}"`;
  // BOS-2682: the feature only stays if it is unreleased and the follow-up carries its unfinished promise.
  const [feature] = t.featureId ? await db.select({ id: features.id, title: features.title, status: features.status }).from(features).where(eq(features.id, t.featureId)) : [];
  // BOS-2599 (cock-ups G1): the criterion the hand-on came from goes with it, so the follow-up has to show the outcome
  // and not just do the task. Read here, after the move, so the note is the one this close stored.
  const [fresh] = await db.select({ criteria: tickets.acceptanceCriteria, note: tickets.stateNote }).from(tickets).where(eq(tickets.id, ticketId));
  const opened: { id: string; ref: string; title: string; assignee: string; carried: string[]; checks: string[]; feature: string | null; joined?: boolean; similar?: { ref: string; id: string } }[] = [];
  for (const [i, f] of followUps.entries()) {
    const suggestion = opts.suggested[i] ? [`**Suggested assignee:** ${opts.suggested[i]} (named by the closing agent; the CEO decides).`, ""] : [];
    const carry = fresh ? followUpCriteria(fresh.criteria, fresh.note, followUps, i) : (f.criteria ?? []);
    // BOS-2855: an open check ticket already carrying every criterion this follow-up would carry takes it instead.
    // This runs before the similar-title check (BOS-4172) so a same-event check ticket wins, not a "similar title" refusal.
    const joined = fresh ? await foldFollowUpIntoCheck(db, { id: t.id, projectId: t.projectId, criteria: readCriteria(fresh.criteria) }, carry, byAgentId) : null;
    if (joined) {
      const line = `Follow-up "${f.title}" not opened: open check ticket ${joined.ref} (#/tickets/${joined.id}) already carries its criteria and reports them here.`;
      const [now] = await db.select({ note: tickets.stateNote }).from(tickets).where(eq(tickets.id, t.id));
      await db.update(tickets).set({ stateNote: `${(now?.note ?? "").trim()}${now?.note?.trim() ? " " : ""}${line}`.slice(0, 4000) }).where(eq(tickets.id, t.id));
      opened.push({ id: joined.id, ref: joined.ref, title: f.title, assignee: "", carried: criteriaText(carry), checks: [], feature: null, joined: true });
      continue;
    }
    // BOS-4172: a follow-up goes through the same similar-title check create_ticket makes. When an open ticket in the
    // project has a similar title, the follow-up is not opened and the result names that ticket; notDuplicateReason
    // on the entry overrides it (kept on the new ticket, as create_ticket does).
    if (!f.notDuplicateReason?.trim()) {
      const similar = await similarTickets(db, t.companyId, t.projectId, f.title).catch(() => []);
      const open = similar.find((s) => s.state !== "done" && s.id !== t.id);
      if (open) {
        opened.push({ id: open.id, ref: open.ref ?? open.id, title: f.title, assignee: "", carried: criteriaText(carry), checks: [], feature: null, similar: { ref: open.ref ?? open.id, id: open.id } });
        continue;
      }
    }
    const ownN = f.criteria?.length ?? 0;
    const carriedN = carry.length - ownN;
    const carried = carry.length
      ? [`**Done when** (${carriedN > 0 ? `carried from ${ref}, which left ${carriedN > 1 ? "these criteria" : "this criterion"} failed or not reported${ownN ? "; the rest written by the closing agent" : ""}` : "written by the closing agent"}):`, ...carry.map((c) => `- ${criterionText(c)}`), "Not reported: say pass or fail for each before moving this ticket to review.", ""]
      : [];
    // BOS-2927: a follow-up with no criterion of its own (the usability gate does not count) or no size is not ready to build.
    const ready = followUpReady(carry, f.size);
    const needs = ready ? [] : [`**Needs criteria and size:** this ticket has ${carry.some((c) => !isUsabilityCriterion(c)) ? "" : "no acceptance criteria of its own, "}${isTaskSize(f.size) ? "" : "no size, "}so it stays in backlog with no assignee until both are set. The agent that closed the ticket above, or the CEO, adds them.`, ""];
    const joins = followUpJoinsFeature(feature, carry) ? feature : null;
    // The owner reads this body on the ticket page: the plain words come first, and the tool names an agent needs are in the last line.
    const forAgent = [
      ...(ready ? [] : ["set both with update_ticket (criteria and size), then assign it with assign_ticket, which refuses it until both are set"]),
      ...(joins ? [] : ["to put this ticket under a feature, use update_ticket featureId, or create one with create_feature"]),
    ];
    const footer = [
      "",
      FOLLOW_UP_FOOTER,
      joins ? followUpInheritsLine(joins) : "Not under a feature: the feature it came from is already delivered. The CEO puts it under a new one if it is wanted.",
      ...(forAgent.length ? ["", `For the agent: ${forAgent.join("; ")}.`] : []),
    ];
    const notDup = f.notDuplicateReason?.trim() ? [`**Not a duplicate (said when created):** ${f.notDuplicateReason.trim()}`, ""] : [];
    const body = [`**Why:** ${f.why}`, "", ...notDup, ...suggestion, ...needs, ...carried, `Handed on by ${ref} ("${t.title}") when it closed: [${ref}](#/tickets/${t.id}).`, ...footer].join("\n");
    const made = await work.createTicket(t.projectId, { title: f.title, body, risk: t.risk ?? "medium", state: ready ? "ready" : "backlog", overLimit: opts.isManager, ...(ready ? { assigneeAgentId: assigneeIds[i]! } : {}), ...(isTaskSize(f.size) ? { size: f.size } : {}), featureId: joins?.id ?? null, createdByAgentId: byAgentId, ...(carry.length ? { acceptanceCriteria: carry } : {}) });
    const [numbered] = await db.select({ number: tickets.number }).from(tickets).where(eq(tickets.id, made.id));
    const newRef = ticketRef(prefix, numbered?.number) ?? `"${made.title}"`;
    const [who] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, assigneeIds[i]!));
    // BOS-2643: a carried watch of a day or more goes to its own check ticket, with the follow-up's assignee, so the
    // follow-up can close at go-live instead of sitting open for the watch (BOS-2302, BOS-2298).
    const checks = await openLongWatchChecks(db, work, made.id, { byAgentId, assigneeAgentId: ready ? assigneeIds[i]! : null, suggested: opts.suggested[i] ?? null, allAfterMerge: true });
    const link = `Follow-up: ${newRef} (#/tickets/${made.id}) for ${ready ? (who?.name ?? "someone") : `${who?.name ?? "someone"} once it has criteria and size (in backlog, no assignee yet)`}${joins ? `, kept under the unreleased feature "${joins.title}" because it carries its unfinished criterion` : ", filed with no feature (a delivered feature is baselined)"}${checks.length ? `, with check ticket${checks.length > 1 ? "s" : ""} ${checks.map((c) => c.ref).join(", ")} for its long watch` : ""}.`;
    const [now] = await db.select({ note: tickets.stateNote }).from(tickets).where(eq(tickets.id, t.id));
    await db.update(tickets).set({ stateNote: `${(now?.note ?? "").trim()}${now?.note?.trim() ? " " : ""}${link}`.slice(0, 4000) }).where(eq(tickets.id, t.id));
    await record(db, { companyId: t.companyId, ticketId: t.id, agentId: byAgentId, kind: "follow_up", summary: link, detail: { followUpTicketId: made.id } });
    opened.push({ id: made.id, ref: newRef, title: made.title, assignee: ready ? (who?.name ?? "someone") : `no one yet (needs criteria and size, kept in backlog)`, carried: criteriaText(carry), checks: checks.map((c) => c.ref), feature: joins?.title ?? null });
  }
  return opened;
}
