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
//
// BOS-2962: the end no longer depends on the wording. BOS-2934 still left about 25 watches with no end, because their
// event was worded in a way the BOS-2797 list doesn't hold ("the next answered card", "the next host warning"). Now every
// unreported after-merge criterion gets the end, except a dated duration watch ("over 3 days live"), whose length is its
// own and whose assignee reports. Since a criterion that only now gets an end may be weeks past its 7 days, nothing
// closes with less than a day's notice: a criterion not yet warned about with less than a day left gets a day from the
// warning (warnOnce).
import { and, asc, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import {
  DURATION_WATCH_NOT_OBSERVED,
  WATCH_DEFAULT_DAYS,
  durationWatchEndsAt,
  hasLanded,
  longWatchDays,
  EVENT_WATCH_DAYS,
  EVENT_WATCH_NOT_OBSERVED,
  EVENT_WATCH_WARN_HOURS,
  RUNNER_BLIND_FROM,
  criterionText,
  eventWatchEndsAt,
  eventWatchPhrase,
  factClauses,
  failedAfterMerge,
  failShapedOwnerAnswer,
  isAfterMerge,
  longWatchPhrase,
  needsOwnerReading,
  pageClauses,
  readCriteria,
  readVerdicts,
  runnerBlindRefusal,
  ticketRef,
} from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, checkTicketLinks, companies, decisions, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { appendLine, moveWatchToChecks, openTies, closableChecks, tiedCriteria, unreportedUntied } from "./after-merge-check-tickets.js";
import { openCardIds } from "./ticket-links.js";
import { systemMoveTicket } from "./ticket-transition.js";

/** The wake reason; "waiting" class in wake-classes.ts, so it is never dropped. */
export const EVENT_CHECK_ENDING_REASON = "event check ending";
/** BOS-4269: the wake when a watch ends but a criterion needs a reading (or its owner card failed), so it is not passed. "waiting" class. */
export const WATCH_NEEDS_READING_REASON = "watch needs a reading";
/**
 * BOS-4626: a watch whose end leaves criteria unreported (a reading, a failed card or a folded build not live) gets one
 * alert, then this long to report before Boss Man closes it as not observed: a check ticket as cancelled with no
 * result, a landed build as completed with the criterion left not reported. Under a day, so no Watching ticket sits
 * more than a day past its end date.
 */
export const WATCH_READING_GRACE_HOURS = 12;

/**
 * BOS-4269: the criteria (0-based indexes) whose answered owner card said the check did not work ("still wrong", "same
 * result", a timeout), mapped to a short excerpt of that answer. Only cards that name the criteria they cover
 * (context.criterionIndexes) count, and only for those criteria, so an unrelated owner message can never stop a plain
 * negative watch from passing.
 */
async function failedOwnerCardCriteria(db: Db, companyId: string, ticketId: string): Promise<Map<number, string>> {
  const rows = await db
    .select({ answer: decisions.answer, context: decisions.context })
    .from(decisions)
    .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "answered"), eq(decisions.kind, "question"), sql`${decisions.context}->>'type' = 'question'`, sql`${decisions.context}->>'ticketId' = ${ticketId}`));
  const failed = new Map<number, string>(); // not state: a local of this one call
  for (const r of rows) {
    const ctx = r.context as { criterionIndexes?: unknown; answerNote?: unknown };
    if (!Array.isArray(ctx.criterionIndexes) || !ctx.criterionIndexes.length) continue;
    const text = [r.answer ?? "", typeof ctx.answerNote === "string" ? ctx.answerNote : ""].join(" ").trim();
    if (!failShapedOwnerAnswer(text)) continue;
    const excerpt = text.replace(/\s+/g, " ").trim().slice(0, 160);
    for (const i of ctx.criterionIndexes) if (typeof i === "number" && !failed.has(i)) failed.set(i, excerpt);
  }
  return failed;
}
/** BOS-2934: the wake when an unassigned check ticket of a live build is given the build's assignee. "waiting" class. */
export const CHECK_ASSIGNED_REASON = "check ticket assigned";

/** True when the parent's criterion waits on a future event and not on a duration (a duration keeps the assignee's own report). */
export function isEventCriterion(text: string): boolean {
  return !!eventWatchPhrase(text) && !longWatchPhrase(text);
}

/** Checks opened before this shipped got no end from BOS-2863; since BOS-2934 they get one through backfillEnd. A fixed date, as LONG_WATCH_FROM. */
export const EVENT_CHECK_END_FROM = new Date("2026-11-27T18:00:00Z");

/** BOS-2934: the result written on an old event watch that ended with no reading. Not a fail. The ";" ends a numbered verdict's segment ("1 pass: ..."), and the words after it are read by no criterion. */
export const OLD_WATCH_NOT_OBSERVED = "not seen before the watch ended; the merged tests cover it";
/** BOS-2934: the result written on an old criterion the runner could never observe (BOS-2864). Not a fail. */
export const RUNNER_BLIND_CLOSED = "can't be seen from the runner; the merged tests cover it";
// BOS-3646: these two lines carried an internal ticket number until then, and tickets closed earlier keep the old wording
// in their state notes. Nothing reads either line by its words: a result is read by its "N pass:" number
// (readNumberedVerdicts, readVerdicts), and the 7-day line by EVENT_WATCH_NOT_OBSERVED, which is unchanged.
// test/plain-words-ticket-text.test.ts shows both wordings read the same.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * Which line an after-merge criterion's watch ends with, or null when it keeps its assignee's own report. BOS-2962: every
 * criterion gets an end except a dated duration watch ("over 3 days live"): "blind" for one from before BOS-2864 the
 * runner can't observe (and that names no event, as BOS-2934 had it), "event" for the rest, whatever its wording.
 */
export function endlessKind(text: string, createdAt: Date): "event" | "blind" | null {
  if (createdAt < new Date(RUNNER_BLIND_FROM) && !isEventCriterion(text) && runnerBlindRefusal([{ text, after: "merge" }])) return "blind";
  return longWatchPhrase(text) ? null : "event";
}

/**
 * DR-080 (BOS-3108): every after-merge watch now ends. endlessKind's null (a dated duration watch) becomes "duration",
 * with its length in days (longWatchDays), and ends at durationWatchEndsAt with DURATION_WATCH_NOT_OBSERVED.
 */
export type WatchKind = { kind: "event" | "blind" } | { kind: "duration"; days: number };
export function watchKind(text: string, createdAt: Date): WatchKind {
  const k = endlessKind(text, createdAt);
  return k ? { kind: k } : { kind: "duration", days: longWatchDays(text) ?? WATCH_DEFAULT_DAYS };
}

/** The criteria BOS-2934's rule ended (its warnings didn't say which they named); BOS-2962 warns about the others too. */
const endedBefore2962 = (text: string, kind: "event" | "blind") => kind === "blind" || isEventCriterion(text);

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
  await record(db, { companyId: t.companyId, ticketId: t.id, kind: "after_merge_check", summary: `This watch is from before watches had an end date, so Boss Man gave it one: ${ends.toISOString()} (${EVENT_WATCH_DAYS} days after go-live, or a day from now if that had passed). If nothing is reported by then, it closes as not observed, which is not a fail.`, detail: { key, ends: ends.toISOString() }, at: now });
  return ends;
}

/**
 * Warns the assignee when the end is a day away or less, once per criterion, and returns the end to use. BOS-2962: when
 * a criterion not warned about yet has less than a day left (or is already past its end, as a wording no rule covered
 * before can be), the end moves to a day from now and is stored, so nothing closes without a day's notice. A warning
 * records the criteria it named; one from before that names none and counts for `legacy` (what BOS-2934 ended).
 */
async function warnOnce(db: Db, deps: EventCheckDeps, t: { id: string; companyId: string; assigneeAgentId: string | null }, x: { ref: string; ends: Date; now: Date; numbers: number[]; legacy: number[]; line: string; reading?: boolean }): Promise<{ ends: Date; warned: boolean }> {
  const notice = EVENT_WATCH_WARN_HOURS * HOUR;
  const left = x.ends.getTime() - x.now.getTime();
  if (left > notice || !t.assigneeAgentId) return { ends: x.ends, warned: false };
  const key = `event-check-warned:${t.id}`;
  // not state: a local, rebuilt from the activity rows on every call.
  const told = new Set<number>();
  for (const r of await db.select({ detail: activity.detail }).from(activity).where(and(eq(activity.ticketId, t.id), sql`${activity.detail}->>'key' = ${key}`))) {
    const named = r.detail?.criteria;
    for (const n of Array.isArray(named) ? named : x.legacy) told.add(Number(n));
  }
  if (x.numbers.every((n) => told.has(n))) return { ends: x.ends, warned: false };
  const ends = left < notice ? new Date(x.now.getTime() + notice) : x.ends;
  if (ends !== x.ends) await db.update(tickets).set({ watchUntil: ends }).where(eq(tickets.id, t.id));
  const moved = ends !== x.ends ? ` It was due at ${x.ends.toISOString()}, less than a day away, so Boss Man moved it to give a day's notice.` : "";
  await record(db, { companyId: t.companyId, ticketId: t.id, kind: "after_merge_check", summary: `Told the assignee this watch ends at ${ends.toISOString()}.${moved}`, detail: { key, criteria: x.numbers, ends: ends.toISOString() }, at: x.now });
  const which = x.numbers.length > 1 ? `criteria ${x.numbers.join(" and ")}` : `criterion ${x.numbers[0]}`;
  const form = x.numbers.map((n) => `"${n} pass: <what you saw>"`).join(", ");
  await deps.notify(t.assigneeAgentId, { ticketId: t.id, reason: EVENT_CHECK_ENDING_REASON, priority: 2, note: `${x.ref} ends at ${ends.toISOString()} (${EVENT_WATCH_WARN_HOURS} hours from now or less). If you have a real reading, report ${which} now (${form}, or "N fail: <why>") and close the ticket. ${x.reading ? `This check needs a real reading, so it is never marked passed just because the watch ran out: if nothing is reported, Boss Man leaves ${which} not reported and wakes you to take it; if still nothing is reported ${WATCH_READING_GRACE_HOURS} hours after that wake, the watch closes as not observed.` : `If not, do nothing: Boss Man then writes "${x.line}", which is not a fail and reopens nothing.`}` }).catch(() => null);
  return { ends, warned: true };
}

/** BOS-4626: writes the "Watch ended" note and activity row once per ticket and criteria, so a failed close never repeats them. */
async function noteWatchClosedOnce(db: Db, x: { companyId: string; ticketId: string; numbers: number[]; now: Date; line: string; key: string; summary: string }): Promise<void> {
  const [done] = await db.select({ id: activity.id }).from(activity).where(and(eq(activity.ticketId, x.ticketId), eq(activity.kind, "after_merge_check"), sql`${activity.detail}->>'key' = ${x.key}`)).limit(1);
  if (done) return;
  const [cur] = await db.select({ note: tickets.stateNote }).from(tickets).where(eq(tickets.id, x.ticketId));
  const note = appendLine(cur?.note ?? null, x.line);
  await db.update(tickets).set({ stateNote: note, stateNoteAt: x.now }).where(eq(tickets.id, x.ticketId));
  await record(db, { companyId: x.companyId, ticketId: x.ticketId, kind: "after_merge_check", summary: x.summary, detail: { key: x.key }, at: x.now });
}

export type EventCheckDeps = {
  now?: () => Date;
  /** Wakes the check ticket's assignee (never dropped: the reason is in the waiting class). */
  notify: (agentId: string, input: { ticketId: string; reason: string; note: string; priority?: number }) => Promise<unknown>;
  /** Closes a ticket (the done hook writes the result on the parent); cancelled when a watch ends with no result. */
  close: (ticketId: string, outcome?: "completed" | "cancelled", detail?: Record<string, unknown>) => Promise<unknown>;
  /** BOS-4626: logs a ticket whose sweep step threw, so one bad row does not stop the rest of the pass. */
  log?: (line: string) => void;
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
    try {
    const old = check.createdAt < EVENT_CHECK_END_FROM;
    const [parent] = await db.select().from(tickets).where(and(eq(tickets.id, check.checksTicketId!), eq(tickets.companyId, check.companyId)));
    // The watch starts at go-live: a build not landed yet, or landed and still waiting for the update, has no end.
    if (!parent || !hasLanded(parent) || (parent.goLiveWait && !parent.liveAt)) continue;
    const n = check.checksCriterion!;
    const criterion = readCriteria(parent.acceptanceCriteria)[n - 1];
    if (!criterion || !isAfterMerge(criterion)) continue;
    // BOS-2962: every criterion but a duration watch ends; an old one the runner could never observe has its own line.
    // DR-080: a duration watch ends too, at its own length (durationWatchEndsAt), with its own line.
    const kind = watchKind(criterionText(criterion), check.createdAt);
    const own = readCriteria(check.acceptanceCriteria);
    const verdicts = readVerdicts(own, check.stateNote);
    // BOS-4626: a check whose every criterion already has a verdict is closed at its end (its result reported), not left
    // in Watching for ever; before its end nothing needs warning.
    const allReported = own.length > 0 && verdicts.every((r) => r.verdict !== null);
    const from = parent.liveAt ?? parent.mergedAt;
    const endOf = (b: { liveAt: Date | null; mergedAt: Date | null }, watchUntil: Date | null, k: WatchKind = kind) =>
      k.kind === "duration" ? durationWatchEndsAt({ watchUntil, liveAt: b.liveAt, mergedAt: b.mergedAt }, k.days) : eventWatchEndsAt({ watchUntil, liveAt: b.liveAt, mergedAt: b.mergedAt });
    const ownWatchUntil = check.watchUntil ?? parent.watchUntil;
    let ownEnd = old && kind.kind !== "duration" ? (from ? await backfillEnd(db, check, from, now) : null) : endOf(parent, ownWatchUntil);
    // BOS-2855: a check other builds' criteria were folded into ends with the last of them, since each build's watch
    // starts at its own go-live. BOS-4626: only a landed build waiting for go-live still holds the end; a build that has
    // not landed (or was cancelled) can't be read, so it does not hold the check open and its criterion is never passed.
    const folded = await db
      .select({ ownCriterion: checkTicketLinks.ownCriterion, criterion: checkTicketLinks.criterion, b: tickets })
      .from(checkTicketLinks)
      .innerJoin(tickets, eq(tickets.id, checkTicketLinks.ticketId))
      .where(eq(checkTicketLinks.checkTicketId, check.id));
    const unresolved = new Set<number>(); // check criterion numbers (1-based) whose work has not landed or gone live
    const foldedTexts: Array<{ ownCriterion: number; text: string | null }> = [];
    let pendingGate = false;
    const foldedEnds: Date[] = [];
    for (const x of folded) {
      const bCrit = readCriteria(x.b.acceptanceCriteria)[x.criterion - 1];
      foldedTexts.push({ ownCriterion: x.ownCriterion, text: bCrit ? criterionText(bCrit) : null });
      if (!hasLanded(x.b) || x.b.outcome === "cancelled" || !bCrit || !isAfterMerge(bCrit)) {
        unresolved.add(x.ownCriterion);
        continue;
      }
      if (x.b.goLiveWait && !x.b.liveAt) {
        pendingGate = true;
        continue;
      }
      const e = endOf(x.b, x.b.watchUntil, watchKind(criterionText(bCrit), check.createdAt));
      if (e) foldedEnds.push(e);
      else unresolved.add(x.ownCriterion);
    }
    if (pendingGate) continue;
    const ends = [ownEnd, ...foldedEnds].filter((d): d is Date => !!d);
    if (!ends.length) continue;
    const due = new Date(Math.max(...ends.map((d) => d.getTime())));
    // Outside the warning window neither warnOnce nor the end path reads any card, so keep the 60-second sweep off them.
    if (due.getTime() - now.getTime() > EVENT_WATCH_WARN_HOURS * HOUR) continue;
    // BOS-4626: a check ticket with an open owner card (the owner's answer is its reading) is left to its assignee,
    // as buildWatchSweep does, so a card is never left open for a ticket Boss Man just closed. Whoever raised the card
    // (the assignee, or the CEO if it has none) chases an answer; Boss Man does not close it under the card.
    if ((await openCardIds(db, check.id)).length) continue;
    if (allReported) {
      if (due.getTime() > now.getTime()) continue;
      await deps.close(check.id);
      closed++;
      continue;
    }
    const line = kind.kind === "duration" ? DURATION_WATCH_NOT_OBSERVED : !old ? EVENT_WATCH_NOT_OBSERVED : kind.kind === "blind" ? RUNNER_BLIND_CLOSED : OLD_WATCH_NOT_OBSERVED;
    const ref = ticketRef(prefix, check.number) ?? check.id.slice(0, 8);
    // BOS-4269: a criterion that needs a positive reading (a paste, a screenshot, a measured figure or count), or whose
    // owner card said it did not work, is never written as "pass: not observed". It stays not reported and one alert wakes
    // someone for the reading. BOS-4626: the same holds for a folded criterion whose work has not landed or gone live,
    // and the parent's criterion and the folded build's own criterion always count even if the check's copy was reworded
    // or cleared. A failed check still gets its unreported criteria handled this way; reported verdicts are kept.
    const [checkFailed, parentFailed] = await Promise.all([failedOwnerCardCriteria(db, check.companyId, check.id), failedOwnerCardCriteria(db, check.companyId, parent.id)]);
    const positions = new Set<number>([1]);
    for (let i = 0; i < own.length; i++) positions.add(i + 1);
    for (const l of foldedTexts) positions.add(l.ownCriterion);
    const ordered = [...positions].sort((a, b) => a - b);
    // The check's own criterion 1 (index 0) is criterion n of parent; folded criteria keep their own index in `own`.
    // Numbers are the check ticket's own criterion numbers, which is what its assignee reports.
    const failed = new Map<number, string>(); // not state: a local of this one call
    const parentAnswer = checkFailed.get(0) ?? parentFailed.get(n - 1);
    if (parentAnswer !== undefined) failed.set(1, parentAnswer);
    for (const p of ordered) {
      if (p === 1) continue;
      const answer = checkFailed.get(p - 1);
      if (answer !== undefined) failed.set(p, answer);
    }
    const readingNumbers: number[] = [];
    const unresolvedNumbers: number[] = [];
    for (const p of ordered) {
      const ownCrit = own[p - 1];
      if (ownCrit && verdicts[p - 1]!.verdict !== null) continue;
      const texts = [p === 1 ? criterionText(criterion) : null, ownCrit ? criterionText(ownCrit) : null, ...foldedTexts.filter((l) => l.ownCriterion === p).map((l) => l.text)].filter((t): t is string => t !== null);
      if (failed.has(p) || texts.some((t) => needsOwnerReading(t))) readingNumbers.push(p);
      if (unresolved.has(p)) unresolvedNumbers.push(p);
    }
    const stopped = readingNumbers.length > 0 || unresolvedNumbers.length > 0;
    const w = await warnOnce(db, deps, check, { ref, ends: due, now, numbers: [n], legacy: [n], line, reading: stopped });
    if (w.warned) warned++;
    if (w.ends.getTime() > now.getTime()) continue;
    if (stopped) {
      const numbers = [...new Set([...readingNumbers, ...unresolvedNumbers])].sort((a, b) => a - b);
      const alertAt = await wakeNeedsReading(db, deps, check, ref, numbers, failed, now, { due, unresolved: unresolvedNumbers });
      // BOS-4626: one alert, then a short grace to report counted from the alert itself (not the end date, so a server
      // off past the end still gives 12 hours); after that the watch closes as not observed with the criterion left
      // unreported, so it never sits in Watching for ever or writes a false pass.
      if (now.getTime() < alertAt.getTime() + WATCH_READING_GRACE_HOURS * HOUR) continue;
      const which = numbers.length > 1 ? `criteria ${numbers.join(" and ")}` : `criterion ${numbers[0]}`;
      await noteWatchClosedOnce(db, {
        companyId: check.companyId,
        ticketId: check.id,
        numbers,
        now,
        line: `Watch ended: ${which} not reported. Boss Man closed the watch as not observed and recorded no result for ${numbers.length > 1 ? "them" : "it"}.`,
        key: `event-check-closed-unobserved:${check.id}:${numbers.join(",")}`,
        summary: `Watch ended and closed as not observed: ${which} left not reported.`,
      });
      await deps.close(check.id, "cancelled", { watchEndClosed: true });
      closed++;
      continue;
    }
    // Past its end and still unreported: the line is the check's result (criterion 1 of the check ticket is the event's own).
    // BOS-2855: every unreported criterion of the check (a folded one too) gets the line, so each build reads its own pass.
    const unreported = ordered.filter((p) => !own[p - 1] || verdicts[p - 1]!.verdict === null);
    const lines = unreported.map((p) => `${p} pass: ${line}`).join("\n");
    const note = check.stateNote?.trim() ? appendLine(check.stateNote, lines) : lines;
    await db.update(tickets).set({ stateNote: note, stateNoteAt: now }).where(eq(tickets.id, check.id));
    await record(db, { companyId: check.companyId, ticketId: check.id, kind: "after_merge_check", summary: `Event check ended: ${line}.`, detail: { key: `event-check-ended:${check.id}` }, at: now });
    await deps.close(check.id);
    closed++;
    } catch (e) {
      deps.log?.(`watch-end sweep: check ${check.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { warned, closed };
}

/**
 * BOS-4626: a no-code ticket whose approved work landed before this change has no merge commit and no mergedAt, so its
 * watch had no start or end. Mark those Watching rows landed from the time they entered Watching (idempotent).
 */
async function backfillNoCodeMergedAt(db: Db): Promise<number> {
  const rows = await db
    .update(tickets)
    .set({ mergedAt: sql`${tickets.stateChangedAt}` })
    .where(and(eq(tickets.noCode, true), eq(tickets.systemState, "watching"), isNull(tickets.mergeCommit), isNull(tickets.mergedAt), isNull(tickets.checksTicketId)))
    .returning({ id: tickets.id });
  return rows.length;
}

/** BOS-2934: the sweep step: assignees first (so the warnings reach someone), then the check tickets, then the builds. */
export async function watchEndSweeps(db: Db, deps: EventCheckDeps) {
  await backfillNoCodeMergedAt(db);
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
    const [p] = await db.select({ assignee: tickets.assigneeAgentId, number: tickets.number, mergeCommit: tickets.mergeCommit, noCode: tickets.noCode, mergedAt: tickets.mergedAt, goLiveWait: tickets.goLiveWait }).from(tickets).where(and(eq(tickets.id, r.parentId!), eq(tickets.companyId, r.companyId)));
    if (!p?.assignee) continue;
    const [set] = await db.update(tickets).set({ assigneeAgentId: p.assignee }).where(and(eq(tickets.id, r.id), isNull(tickets.assigneeAgentId))).returning({ id: tickets.id });
    if (!set) continue;
    filled++;
    const parentRef = ticketRef(r.prefix, p.number) ?? r.parentId!.slice(0, 8);
    await record(db, { companyId: r.companyId, ticketId: r.id, kind: "after_merge_check", summary: `This check had no assignee, so Boss Man gave it ${parentRef}'s.`, detail: { assigneeAgentId: p.assignee }, at: now });
    if (hasLanded(p) && !p.goLiveWait) {
      const ref = ticketRef(r.prefix, r.number) ?? r.id.slice(0, 8);
      await deps.notify(p.assignee, { ticketId: r.id, reason: CHECK_ASSIGNED_REASON, priority: 2, note: `${ref}, the check for criterion ${r.criterion} of ${parentRef}, had no assignee, so Boss Man gave it to you (${parentRef} is yours). ${parentRef} is live: make the check, then close ${ref} with a numbered result ("1 pass: <what you saw>" or "1 fail: <why>").` }).catch(() => null);
    }
  }
  return filled;
}

/**
 * BOS-2934: one pass over merged, live build tickets still in the lane. An after-merge criterion the build watches itself
 * (any but a duration watch since BOS-2962, see endlessKind) gets the end date rule, a warning a day before and, at the end, its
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
    .where(
      and(
        isNull(tickets.checksTicketId),
        isNull(tickets.goLiveWait),
        inArray(tickets.systemState, ["blocked", "in_progress", "watching"]),
        // BOS-4626: a no-code ticket whose approved work landed has mergedAt and a watch end too.
        or(isNotNull(tickets.mergeCommit), and(eq(tickets.noCode, true), isNotNull(tickets.mergedAt))),
      ),
    );
  let warned = 0;
  let ended = 0;
  let closed = 0;
  for (const { t, prefix } of rows) {
    try {
    const criteria = readCriteria(t.acceptanceCriteria);
    if (!criteria.some(isAfterMerge)) continue;
    const ref = ticketRef(prefix, t.number) ?? t.id.slice(0, 8);
    // DR-080: a failed after-merge check is real work again, so a watching ticket goes back to its assignee.
    if (t.systemState === "watching" && failedAfterMerge(criteria, t.stateNote).length) {
      await handBackFailed(db, deps, t, ref, now);
      continue;
    }
    if ((await openCardIds(db, t.id)).length) continue;
    const tiedNumbers = new Set((await openTies(db, t.id)).map((x) => x.criterion));
    const verdicts = readVerdicts(criteria, t.stateNote);
    let note = t.stateNote;
    const targets = criteria.flatMap((c, i) => {
      if (!isAfterMerge(c) || verdicts[i]!.verdict !== null || tiedNumbers.has(i + 1)) return [];
      const text = criterionText(c);
      // A fact or page clause is read by Boss Man itself, so it has its own way to finish.
      if (factClauses(text).length || pageClauses(text).length) return [];
      return [{ n: i + 1, ...watchKind(text, t.createdAt), text }];
    });
    const from = t.liveAt ?? t.mergedAt;
    if (targets.length && from) {
      const old = t.createdAt < EVENT_CHECK_END_FROM;
      const short = targets.filter((x) => x.kind !== "duration");
      // The watch ends with the last of its criteria: the 7-day (or backfilled) end for an event, the length for a duration.
      const ends = [
        ...(short.length ? [old ? await backfillEnd(db, t, from, now) : eventWatchEndsAt({ watchUntil: t.watchUntil, liveAt: t.liveAt, mergedAt: t.mergedAt })!] : []),
        ...targets.flatMap((x) => (x.kind === "duration" ? [durationWatchEndsAt({ watchUntil: t.watchUntil, liveAt: t.liveAt, mergedAt: t.mergedAt }, x.days)!] : [])),
      ];
      const due = new Date(Math.max(...ends.map((d) => d.getTime())));
      // Outside the warning window neither warnOnce nor the end block reads any card, so keep the 60-second sweep off them.
      if (due.getTime() - now.getTime() > EVENT_WATCH_WARN_HOURS * HOUR) continue;
      // BOS-4269: "not observed" is a pass only for a criterion watching for a fault. One that needs a positive reading
      // (a paste, a screenshot, a figure), or whose owner card got a fail-shaped answer, stays not reported and wakes someone.
      const failedCards = await failedOwnerCardCriteria(db, t.companyId, t.id);
      const needsReading = (x: { n: number; text: string }) => failedCards.has(x.n - 1) || needsOwnerReading(x.text);
      const readings = targets.filter(needsReading);
      const passable = targets.filter((x) => !needsReading(x));
      const failed = new Map<number, string>();
      for (const x of readings) {
        const answer = failedCards.get(x.n - 1);
        if (answer !== undefined) failed.set(x.n, answer);
      }
      const lineOf = (kind: WatchKind["kind"]) => (kind === "duration" ? DURATION_WATCH_NOT_OBSERVED : kind === "blind" ? RUNNER_BLIND_CLOSED : old ? OLD_WATCH_NOT_OBSERVED : EVENT_WATCH_NOT_OBSERVED.replace(";", " and"));
      const legacy = targets.filter((x) => x.kind !== "duration" && endedBefore2962(x.text, x.kind)).map((x) => x.n);
      const w = await warnOnce(db, deps, t, { ref, ends: due, now, numbers: targets.map((x) => x.n), legacy, line: lineOf(targets[0]!.kind), reading: readings.length > 0 });
      if (w.warned) warned++;
      if (w.ends.getTime() > now.getTime()) continue;
      if (passable.length) {
        for (const x of passable) note = appendLine(note, `${x.n} pass: ${lineOf(x.kind)}`);
        await db.update(tickets).set({ stateNote: note, stateNoteAt: now }).where(eq(tickets.id, t.id));
        await record(db, { companyId: t.companyId, ticketId: t.id, kind: "after_merge_check", summary: `Watch ended with nothing reported on ${passable.map((x) => `criterion ${x.n}`).join(" and ")}: Boss Man wrote ${passable.map((x) => `"${x.n} pass: ${lineOf(x.kind)}"`).join(", ")}. Not a fail.`, detail: { key: `watch-ended:${t.id}:${passable.map((x) => x.n).join(",")}`, criteria: passable.map((x) => x.n) }, at: now });
        ended++;
      }
      if (readings.length) {
        const numbers = readings.map((x) => x.n);
        const alertAt = await wakeNeedsReading(db, deps, t, ref, numbers, failed, now, { due });
        // BOS-4626: one alert, then a short grace counted from the alert itself. After it the watch closes as not
        // observed with the reading criteria left unreported, so a watch nobody answers never sits in Watching for ever.
        // A merged, live build closes as completed (never cancelled: it shipped), and only from Watching with nothing
        // else open (no open check tie, no unread fact or page clause). Otherwise it is left open and alerted only.
        if (now.getTime() >= alertAt.getTime() + WATCH_READING_GRACE_HOURS * HOUR) {
          const unread = criteria.flatMap((c, i) => (isAfterMerge(c) && verdicts[i]!.verdict === null ? [{ n: i + 1, text: criterionText(c) }] : []));
          const clauses = unread.filter((x) => factClauses(x.text).length || pageClauses(x.text).length);
          if (t.systemState === "watching" && tiedNumbers.size === 0 && clauses.length === 0) {
            const which = numbers.length > 1 ? `criteria ${numbers.join(" and ")}` : `criterion ${numbers[0]}`;
            await noteWatchClosedOnce(db, {
              companyId: t.companyId,
              ticketId: t.id,
              numbers,
              now,
              line: `Watch ended: ${which} not reported. Boss Man closed the watch as not observed and recorded no result for ${numbers.length > 1 ? "them" : "it"}.`,
              key: `watch-closed-unobserved:${t.id}:${numbers.join(",")}`,
              summary: `Watch ended and closed as not observed: ${which} left not reported.`,
            });
            await deps.close(t.id);
            closed++;
            continue;
          }
        }
      }
    }
    // Close once nothing but open check tickets is left. Outside Watching a ticket with nothing tied is closed by its
    // assignee as before; in Watching (DR-080) Boss Man closes it once every after-merge criterion is reported.
    if (failedAfterMerge(criteria, note).length) continue;
    const open = tiedNumbers.size ? await closableChecks(db, t.id) : [];
    const tied = tiedCriteria(criteria, open);
    if (unreportedUntied(criteria, note, tied).length) continue;
    if (!tied.size && !targets.length && t.systemState !== "watching") continue;
    if (open.length) await moveWatchToChecks(db, t.id, open.filter((o) => tied.has(o.criterion - 1)));
    const left = open.filter((o) => tied.has(o.criterion - 1)).map((o) => ticketRef(prefix, o.number) ?? o.id.slice(0, 8));
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: "after_merge_check", summary: left.length ? `Live, and every after-merge check left is on its own check ticket (${[...new Set(left)].join(", ")}), so Boss Man closed this ticket: the watch is counted once, on the check, which still reports here.` : "Every after-merge check is now reported, so Boss Man closed this ticket.", detail: { key: `watch-closed:${t.id}` }, at: now });
    await deps.close(t.id);
    closed++;
    } catch (e) {
      deps.log?.(`watch-end sweep: build ${t.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { warned, ended, closed };
}

/** The wake when a watching ticket's after-merge check failed and it went back to In progress. "waiting" class. */
export const WATCHED_CHECK_FAILED_REASON = "watched check failed";

/**
 * BOS-4269: the watch ran out on criteria that need a reading (or whose owner card said it did not work). They stay
 * "not reported": Boss Man records why and wakes the assignee to take the reading and report it, or the CEO when the
 * ticket is already done. Keyed so a later pass over the same ticket does not wake anyone again.
 */
async function wakeNeedsReading(db: Db, deps: EventCheckDeps, t: typeof tickets.$inferSelect, ref: string, numbers: number[], failed: Map<number, string>, now: Date, opts: { due: Date; unresolved?: readonly number[] }): Promise<Date> {
  // BOS-4626: an alert row from this change carries the end it was sent for and the grace length; a legacy row (from
  // before this change, with no end or grace) never starts a close. Reuse a prior alert that already named every
  // remaining criterion when the watch's current due is not later than that alert's end: settling a criterion can
  // make `due` earlier (the next criterion's own end), which is not a moved watch end, so the first alert and its 12
  // hours stand. Only a later end (or no valid earlier alert) sends a new alert and restarts the grace.
  const prefix = `watch-needs-reading:${t.id}:`;
  const end = opts.due.toISOString();
  const dueMs = opts.due.getTime();
  const rows = await db
    .select({ at: activity.at, detail: activity.detail })
    .from(activity)
    .where(and(eq(activity.ticketId, t.id), eq(activity.kind, "after_merge_check"), sql`${activity.detail}->>'key' like ${`${prefix}%`}`))
    .orderBy(asc(activity.at));
  const alerts = rows.flatMap((r) => {
    const d = r.detail as { key?: unknown; criteria?: unknown; end?: unknown; graceHours?: unknown } | null;
    if (typeof d?.key !== "string" || !d.key.startsWith(prefix)) return [];
    if (typeof d.end !== "string" || d.graceHours !== WATCH_READING_GRACE_HOURS) return [];
    const endMs = Date.parse(d.end);
    if (!Number.isFinite(endMs)) return [];
    return [{ at: r.at, end: d.end, endMs, named: Array.isArray(d.criteria) ? d.criteria.map(Number) : [] }];
  });
  const told = alerts.find((a) => a.endMs >= dueMs && numbers.every((n) => a.named.includes(n)));
  if (told) return told.at;
  const key = `${prefix}${dueMs}`;
  // not state: locals built from this end's own alert rows on every call.
  const already = new Set<number>();
  for (const a of alerts) if (a.end === end) for (const n of a.named) already.add(n);
  const criteria = [...new Set([...already, ...numbers])].sort((a, b) => a - b);
  const which = numbers.length > 1 ? `criteria ${numbers.join(" and ")}` : `criterion ${numbers[0]}`;
  const failedNumbers = numbers.filter((n) => failed.has(n));
  const unresolved = new Set(opts.unresolved ?? []);
  const notLiveNumbers = numbers.filter((n) => unresolved.has(n));
  const whyFailed = failedNumbers.length ? ` The owner card covering ${failedNumbers.length > 1 ? "these criteria" : "this criterion"} said it did not work ("${[...new Set(failedNumbers.map((n) => failed.get(n)!))].join("; ")}").` : "";
  const whyNotLive = notLiveNumbers.length ? ` ${notLiveNumbers.length > 1 ? "These criteria check" : "This criterion checks"} work that has not merged or gone live yet, so it could not be observed.` : "";
  const needReading = numbers.some((n) => failed.has(n)) || numbers.some((n) => !unresolved.has(n));
  const line = `The watch on ${ref} ended with ${which} not reported.${whyFailed}${whyNotLive} Boss Man did not mark ${numbers.length > 1 ? "them" : "it"} as passed, because ${needReading ? `${numbers.length > 1 ? "they need" : "it needs"} a real reading (a paste, a screenshot, a measured figure)` : "the work it checks is not live"}. Report it: "${numbers[0]} pass: <what you saw>" or "${numbers[0]} fail: <why>". If nothing is reported within ${WATCH_READING_GRACE_HOURS} hours of this alert, Boss Man closes the watch as not observed and records no result.`;
  await record(db, { companyId: t.companyId, ticketId: t.id, kind: "after_merge_check", summary: `Watch ended on ${which}, which ${numbers.length > 1 ? "were" : "was"} left not reported${failedNumbers.length ? " and whose owner card said it did not work" : ""}${notLiveNumbers.length ? " because the work had not merged or gone live" : ""}: not a pass.`, detail: { key, criteria, end, graceHours: WATCH_READING_GRACE_HOURS }, at: now });
  if (t.assigneeAgentId) {
    await deps.notify(t.assigneeAgentId, { ticketId: t.id, reason: WATCH_NEEDS_READING_REASON, priority: 2, note: line }).catch(() => null);
    return now;
  }
  const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, t.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
  if (ceo) await deps.notify(ceo.id, { ticketId: t.id, reason: WATCH_NEEDS_READING_REASON, priority: 2, note: `${ref} has no assignee. ${line}` }).catch(() => null);
  return now;
}

/**
 * DR-080 (BOS-3108): a ticket in Watching with an after-merge criterion reported as a fail goes back to In progress and
 * its assignee is woken to close it with a follow-up. The move is guarded on Watching, so a second pass does nothing.
 */
async function handBackFailed(db: Db, deps: EventCheckDeps, t: typeof tickets.$inferSelect, ref: string, now: Date): Promise<void> {
  const failed = failedAfterMerge(t.acceptanceCriteria, t.stateNote);
  const moved = await systemMoveTicket(db, { ticketId: t.id, from: ["watching"], to: "in_progress", reason: `Boss Man: after-merge check failed (${failed.length === 1 ? "1 criterion" : `${failed.length} criteria`}), back to its assignee`, now });
  if (!moved || !t.assigneeAgentId) return;
  await deps.notify(t.assigneeAgentId, { ticketId: t.id, reason: WATCHED_CHECK_FAILED_REASON, priority: 2, note: `${ref} was in Watching and an after-merge check was reported as a fail, so Boss Man moved it back to In progress. Close it as done with a follow-up that carries the failed criterion (set_ticket_state done with followUps), or fix it here.` }).catch(() => null);
}
