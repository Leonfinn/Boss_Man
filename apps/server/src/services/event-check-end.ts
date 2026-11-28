// BOS-2863: an after-merge check that waits on a rare future event ("the next real update", "one real install";
// eventWatchPhrase) has an end date: EVENT_WATCH_DAYS after the build went live. The assignee is woken once 24 hours
// before it, so a real reading can still be reported. When the date passes with the criterion unreported, Boss Man
// writes "not observed in 7 days; covered by the merged tests" as the check's result, closes the check as completed
// and the existing check-ticket report-back (reportCheckTicket) writes that line on the build ticket's criterion.
// This is not a fail: nothing reopens. A duration watch ("over 3 days live") is not touched: its assignee reports.
//
// BOS-2934 (the "Merged, watching" line kept growing): the same rule now reaches the watches from before it.
// - A check ticket opened before EVENT_CHECK_END_FROM, and a merged build ticket that watches its own event criterion
//   (BOS-2556 sat to 9 Dec), gets an end: 7 days after go-live, never later than the date it had, and never sooner than a
//   day after Boss Man first set it (backfillEnd), so its assignee is warned before anything closes.
// - An after-merge criterion from before BOS-2864 that the runner can't observe (docker ps, host logs, an owner-only
//   panel, with no fact, page or card clause standing in) is treated the same way, with its own line: it could never
//   be reported, so it would watch for ever.
// - A merged, live build whose only unreported after-merge criteria are tied to open check tickets closes by itself
//   (BOS-2417 allowed it; nothing did it), so the lane counts the watch once, on the check.
// - An open check ticket with no assignee takes its build's.
import { and, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import {
  EVENT_WATCH_DAYS,
  EVENT_WATCH_NOT_OBSERVED,
  EVENT_WATCH_WARN_HOURS,
  RUNNER_BLIND_FROM,
  criterionText,
  eventWatchEndsAt,
  eventWatchPhrase,
  factClauses,
  failedAfterMerge,
  isAfterMerge,
  longWatchPhrase,
  pageClauses,
  readCriteria,
  readVerdicts,
  runnerBlindRefusal,
  ticketRef,
} from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, checkTicketLinks, companies, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { appendLine, moveWatchToChecks, openTies, closableChecks, tiedCriteria, unreportedUntied } from "./after-merge-check-tickets.js";
import { openCardIds } from "./ticket-links.js";

/** The wake reason; "waiting" class in wake-classes.ts, so it is never dropped. */
export const EVENT_CHECK_ENDING_REASON = "event check ending";
/** BOS-2934: the wake when an unassigned check ticket of a live build is given the build's assignee. "waiting" class. */
export const CHECK_ASSIGNED_REASON = "check ticket assigned";

/** True when the parent's criterion waits on a future event and not on a duration (a duration keeps the assignee's own report). */
export function isEventCriterion(text: string): boolean {
  return !!eventWatchPhrase(text) && !longWatchPhrase(text);
}

/** Checks opened before this shipped got no end from BOS-2863; since BOS-2934 they get one through backfillEnd. A fixed date, as LONG_WATCH_FROM. */
export const EVENT_CHECK_END_FROM = new Date("2026-11-27T18:00:00Z");

/** BOS-2934: the result written on an old event watch that ended with no reading. Not a fail. No . ; or , so it reads as one verdict. */
export const OLD_WATCH_NOT_OBSERVED = "not observed before the watch ended and covered by the merged tests (BOS-2934)";
/** BOS-2934: the result written on an old criterion the runner could never observe (BOS-2864). Not a fail. */
export const RUNNER_BLIND_CLOSED = "not observable from the runner and covered by the merged tests (BOS-2934)";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * BOS-2934: which kind of watch that can't end by itself an after-merge criterion is: an event, or (on a ticket from
 * before BOS-2864) one the runner can't observe. Null for anything else, which keeps its assignee's own report.
 */
export function endlessKind(text: string, createdAt: Date): "event" | "blind" | null {
  if (isEventCriterion(text)) return "event";
  if (createdAt < new Date(RUNNER_BLIND_FROM) && runnerBlindRefusal([{ text, after: "merge" }])) return "blind";
  return null;
}

/**
 * BOS-2934: the end of a watch from before the rules. The first time a pass sees it: 7 days after go-live, or the date
 * it already had when that is sooner; and when that end is less than a day away (or already past), a day from now, so
 * the assignee is warned before it closes. Written on the ticket with a marker, so later passes keep that date.
 */
async function backfillEnd(db: Db, t: { id: string; companyId: string; watchUntil: Date | null }, from: Date, now: Date): Promise<Date> {
  const key = `watch-backfilled:${t.id}`;
  const [done] = await db.select({ id: activity.id }).from(activity).where(and(eq(activity.ticketId, t.id), sql`${activity.detail}->>'key' = ${key}`)).limit(1);
  if (done && t.watchUntil) return t.watchUntil;
  const rule = new Date(from.getTime() + EVENT_WATCH_DAYS * DAY);
  const had = t.watchUntil && t.watchUntil < rule ? t.watchUntil : rule;
  const floor = new Date(now.getTime() + EVENT_WATCH_WARN_HOURS * HOUR);
  const ends = had < floor ? floor : had;
  await db.update(tickets).set({ watchUntil: ends }).where(eq(tickets.id, t.id));
  await record(db, { companyId: t.companyId, ticketId: t.id, kind: "after_merge_check", summary: `This watch is from before watches had an end date, so Boss Man gave it one: ${ends.toISOString()} (${EVENT_WATCH_DAYS} days after go-live, or a day from now if that had passed). If nothing is reported by then, it closes as not observed, which is not a fail (BOS-2934).`, detail: { key, ends: ends.toISOString() }, at: now });
  return ends;
}

/** Warns the assignee once when the end is a day away or less. True when it warned. */
async function warnOnce(db: Db, deps: EventCheckDeps, t: { id: string; companyId: string; assigneeAgentId: string | null }, x: { ref: string; ends: Date; now: Date; numbers: number[]; line: string }): Promise<boolean> {
  if (x.ends.getTime() - x.now.getTime() > EVENT_WATCH_WARN_HOURS * HOUR || !t.assigneeAgentId) return false;
  const key = `event-check-warned:${t.id}`;
  const [told] = await db.select({ id: activity.id }).from(activity).where(and(eq(activity.ticketId, t.id), sql`${activity.detail}->>'key' = ${key}`)).limit(1);
  if (told) return false;
  await record(db, { companyId: t.companyId, ticketId: t.id, kind: "after_merge_check", summary: `Told the assignee this watch ends at ${x.ends.toISOString()}.`, detail: { key }, at: x.now });
  const which = x.numbers.length > 1 ? `criteria ${x.numbers.join(" and ")}` : `criterion ${x.numbers[0]}`;
  const form = x.numbers.map((n) => `"${n} pass: <what you saw>"`).join(", ");
  await deps.notify(t.assigneeAgentId, { ticketId: t.id, reason: EVENT_CHECK_ENDING_REASON, priority: 2, note: `${x.ref} ends at ${x.ends.toISOString()} (${EVENT_WATCH_WARN_HOURS} hours from now or less). If you have a real reading, report ${which} now (${form}, or "N fail: <why>") and close the ticket. If not, do nothing: Boss Man then writes "${x.line}", which is not a fail and reopens nothing.` }).catch(() => null);
  return true;
}

export type EventCheckDeps = {
  now?: () => Date;
  /** Wakes the check ticket's assignee (never dropped: the reason is in the waiting class). */
  notify: (agentId: string, input: { ticketId: string; reason: string; note: string; priority?: number }) => Promise<unknown>;
  /** Closes a ticket as completed (the done hook writes the result on the parent). */
  close: (ticketId: string) => Promise<unknown>;
};

/** One pass: warns the checks ending within a day, closes the ones past their end. Returns how many of each. */
export async function eventCheckEndSweep(db: Db, deps: EventCheckDeps): Promise<{ warned: number; closed: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const rows = await db
    .select({ t: tickets, prefix: companies.ticketPrefix })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(isNotNull(tickets.checksTicketId), isNotNull(tickets.checksCriterion), ne(tickets.systemState, "done")));
  let warned = 0;
  let closed = 0;
  for (const { t: check, prefix } of rows) {
    const old = check.createdAt < EVENT_CHECK_END_FROM;
    const [parent] = await db.select().from(tickets).where(and(eq(tickets.id, check.checksTicketId!), eq(tickets.companyId, check.companyId)));
    // The watch starts at go-live: a build not merged yet, or merged and still waiting for the update, has no end.
    if (!parent?.mergeCommit || (parent.goLiveWait && !parent.liveAt)) continue;
    const n = check.checksCriterion!;
    const criterion = readCriteria(parent.acceptanceCriteria)[n - 1];
    if (!criterion || !isAfterMerge(criterion)) continue;
    // BOS-2934: an old check also ends when the runner could never observe its criterion.
    const kind = old ? endlessKind(criterionText(criterion), check.createdAt) : isEventCriterion(criterionText(criterion)) ? "event" : null;
    if (!kind) continue;
    // A real reading the assignee already wrote on the check is kept and the check is left to them to close.
    const own = readCriteria(check.acceptanceCriteria);
    if (readVerdicts(own, check.stateNote).some((r) => r.verdict !== null)) continue;
    const from = parent.liveAt ?? parent.mergedAt;
    let ends = old ? (from ? await backfillEnd(db, check, from, now) : null) : eventWatchEndsAt({ watchUntil: check.watchUntil, liveAt: parent.liveAt, mergedAt: parent.mergedAt });
    // BOS-2855: a check other builds' criteria were folded into ends with the last of them, since each build's watch
    // starts at its own go-live; one not live yet means no end yet.
    const folded = await db
      .select({ t: tickets })
      .from(checkTicketLinks)
      .innerJoin(tickets, eq(tickets.id, checkTicketLinks.ticketId))
      .where(eq(checkTicketLinks.checkTicketId, check.id));
    for (const { t: b } of folded) {
      const e = b.mergeCommit && !(b.goLiveWait && !b.liveAt) ? eventWatchEndsAt({ watchUntil: null, liveAt: b.liveAt, mergedAt: b.mergedAt }) : null;
      ends = e && ends ? (e > ends ? e : ends) : null;
    }
    if (!ends) continue;
    const line = !old ? EVENT_WATCH_NOT_OBSERVED : kind === "blind" ? RUNNER_BLIND_CLOSED : OLD_WATCH_NOT_OBSERVED;
    const ref = ticketRef(prefix, check.number) ?? check.id.slice(0, 8);
    if (ends.getTime() > now.getTime()) {
      if (await warnOnce(db, deps, check, { ref, ends, now, numbers: [n], line })) warned++;
      continue;
    }
    // Past its end and still unreported: the line is the check's result (criterion 1 of the check ticket is the event's own).
    // BOS-2855: every criterion of the check (a folded one too) gets the line, so each build reads its own pass.
    const lines = (own.length ? own : [null]).map((_, i) => `${i + 1} pass: ${line}`).join("\n");
    await db.update(tickets).set({ stateNote: lines, stateNoteAt: now }).where(eq(tickets.id, check.id));
    await record(db, { companyId: check.companyId, ticketId: check.id, kind: "after_merge_check", summary: `Event check ended: ${line}.`, detail: { key: `event-check-ended:${check.id}` }, at: now });
    await deps.close(check.id);
    closed++;
  }
  return { warned, closed };
}

/** BOS-2934: the sweep step: assignees first (so the warnings reach someone), then the check tickets, then the builds. */
export async function watchEndSweeps(db: Db, deps: EventCheckDeps) {
  const assigned = await fillCheckAssignees(db, deps);
  const checks = await eventCheckEndSweep(db, deps);
  const builds = await buildWatchSweep(db, deps);
  return { assigned, checks, builds };
}

/**
 * BOS-2934: an open check ticket with no assignee takes its build's (a build created unassigned and assigned later left
 * its check with nobody). When the build is already live the new assignee is woken, since no waits-on release will.
 */
export async function fillCheckAssignees(db: Db, deps: Pick<EventCheckDeps, "notify" | "now">): Promise<number> {
  const now = (deps.now ?? (() => new Date()))();
  const rows = await db
    .select({ id: tickets.id, companyId: tickets.companyId, parentId: tickets.checksTicketId, criterion: tickets.checksCriterion, number: tickets.number, prefix: companies.ticketPrefix })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(isNotNull(tickets.checksTicketId), isNull(tickets.assigneeAgentId), ne(tickets.systemState, "done")));
  let filled = 0;
  for (const r of rows) {
    const [p] = await db.select({ assignee: tickets.assigneeAgentId, number: tickets.number, mergeCommit: tickets.mergeCommit, goLiveWait: tickets.goLiveWait }).from(tickets).where(and(eq(tickets.id, r.parentId!), eq(tickets.companyId, r.companyId)));
    if (!p?.assignee) continue;
    const [set] = await db.update(tickets).set({ assigneeAgentId: p.assignee }).where(and(eq(tickets.id, r.id), isNull(tickets.assigneeAgentId))).returning({ id: tickets.id });
    if (!set) continue;
    filled++;
    const parentRef = ticketRef(r.prefix, p.number) ?? r.parentId!.slice(0, 8);
    await record(db, { companyId: r.companyId, ticketId: r.id, kind: "after_merge_check", summary: `This check had no assignee, so Boss Man gave it ${parentRef}'s (BOS-2934).`, detail: { assigneeAgentId: p.assignee }, at: now });
    if (p.mergeCommit && !p.goLiveWait) {
      const ref = ticketRef(r.prefix, r.number) ?? r.id.slice(0, 8);
      await deps.notify(p.assignee, { ticketId: r.id, reason: CHECK_ASSIGNED_REASON, priority: 2, note: `${ref}, the check for criterion ${r.criterion} of ${parentRef}, had no assignee, so Boss Man gave it to you (${parentRef} is yours). ${parentRef} is live: make the check, then close ${ref} with a numbered result ("1 pass: <what you saw>" or "1 fail: <why>").` }).catch(() => null);
    }
  }
  return filled;
}

/**
 * BOS-2934: one pass over merged, live build tickets still in the lane. An event criterion (or, from before BOS-2864, a
 * runner-blind one) the build watches itself gets the end date rule, a warning a day before and, at the end, its
 * "not observed" line. Then a build whose only unreported after-merge criteria are tied to open check tickets closes,
 * its watch moving to the checks, as a person's close does (BOS-2417). A build with a failed live check, or an open
 * owner card (the owner's answer is its reading), is left to its assignee.
 */
export async function buildWatchSweep(db: Db, deps: EventCheckDeps): Promise<{ warned: number; ended: number; closed: number }> {
  const now = (deps.now ?? (() => new Date()))();
  const rows = await db
    .select({ t: tickets, prefix: companies.ticketPrefix })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(isNull(tickets.checksTicketId), isNotNull(tickets.mergeCommit), isNull(tickets.goLiveWait), inArray(tickets.systemState, ["blocked", "in_progress"])));
  let warned = 0;
  let ended = 0;
  let closed = 0;
  for (const { t, prefix } of rows) {
    const criteria = readCriteria(t.acceptanceCriteria);
    if (!criteria.some(isAfterMerge)) continue;
    if ((await openCardIds(db, t.id)).length) continue;
    const tiedNumbers = new Set((await openTies(db, t.id)).map((x) => x.criterion));
    const verdicts = readVerdicts(criteria, t.stateNote);
    const ref = ticketRef(prefix, t.number) ?? t.id.slice(0, 8);
    let note = t.stateNote;
    const targets = criteria.flatMap((c, i) => {
      if (!isAfterMerge(c) || verdicts[i]!.verdict !== null || tiedNumbers.has(i + 1)) return [];
      const text = criterionText(c);
      // A fact or page clause is read by Boss Man itself, so it has its own way to finish.
      if (factClauses(text).length || pageClauses(text).length) return [];
      const kind = endlessKind(text, t.createdAt);
      return kind ? [{ n: i + 1, kind }] : [];
    });
    const from = t.liveAt ?? t.mergedAt;
    if (targets.length && from) {
      const ends = t.createdAt < EVENT_CHECK_END_FROM ? await backfillEnd(db, t, from, now) : eventWatchEndsAt({ watchUntil: t.watchUntil, liveAt: t.liveAt, mergedAt: t.mergedAt })!;
      const old = t.createdAt < EVENT_CHECK_END_FROM;
      const lineOf = (kind: "event" | "blind") => (kind === "blind" ? RUNNER_BLIND_CLOSED : old ? OLD_WATCH_NOT_OBSERVED : EVENT_WATCH_NOT_OBSERVED.replace(";", " and"));
      if (ends.getTime() > now.getTime()) {
        if (await warnOnce(db, deps, t, { ref, ends, now, numbers: targets.map((x) => x.n), line: lineOf(targets[0]!.kind) })) warned++;
        continue;
      }
      for (const x of targets) note = appendLine(note, `${x.n} pass: ${lineOf(x.kind)}`);
      await db.update(tickets).set({ stateNote: note, stateNoteAt: now }).where(eq(tickets.id, t.id));
      await record(db, { companyId: t.companyId, ticketId: t.id, kind: "after_merge_check", summary: `Watch ended with nothing reported on ${targets.map((x) => `criterion ${x.n}`).join(" and ")}: Boss Man wrote ${targets.map((x) => `"${x.n} pass: ${lineOf(x.kind)}"`).join(", ")} (BOS-2934). Not a fail.`, detail: { key: `watch-ended:${t.id}`, criteria: targets.map((x) => x.n) }, at: now });
      ended++;
    }
    // Close once nothing but open check tickets is left; a ticket with nothing tied is closed by its assignee as before.
    if (failedAfterMerge(criteria, note).length) continue;
    const open = tiedNumbers.size ? await closableChecks(db, t.id) : [];
    const tied = tiedCriteria(criteria, open);
    if (unreportedUntied(criteria, note, tied).length) continue;
    if (!tied.size && !targets.length) continue;
    if (open.length) await moveWatchToChecks(db, t.id, open.filter((o) => tied.has(o.criterion - 1)));
    const left = open.filter((o) => tied.has(o.criterion - 1)).map((o) => ticketRef(prefix, o.number) ?? o.id.slice(0, 8));
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: "after_merge_check", summary: left.length ? `Live, and every after-merge check left is on its own check ticket (${[...new Set(left)].join(", ")}), so Boss Man closed this ticket: the watch is counted once, on the check, which still reports here (BOS-2934).` : "Every after-merge check is now reported, so Boss Man closed this ticket (BOS-2934).", detail: { key: `watch-closed:${t.id}` }, at: now });
    await deps.close(t.id);
    closed++;
  }
  return { warned, ended, closed };
}
