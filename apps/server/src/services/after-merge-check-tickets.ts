// BOS-1794: a ticket split out to settle one after-merge criterion of another ticket (its "parent" here) reports back
// when it closes. Before this nothing linked the two: BOS-1622 passed and BOS-1600 sat Blocked with that criterion
// "not reported" for two days, until the CEO noticed. The result goes on the parent's state note as a numbered line
// (checkTicketLine), which readVerdicts and so the done gate read like an owner's card answer, and the parent's
// assignee is woken. Closing the parent stays a person's step (out of scope on the ticket).
// BOS-2417: a merged parent whose only unreported criteria are tied to open check tickets may close at go-live (the
// tie is not a reason to sit Blocked for a week); its watch moves to the check tickets, and the result still lands here.
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { EVENT_WATCH_DAYS, EVENT_WATCH_NOT_OBSERVED, eventWatchPhrase, checkTicketLine, criterionText, eventKey, failedAfterMerge, hasLanded, isAfterMerge, longWatchIndexes, longWatchPhrase, mentionsCriterion, readCriteria, readNumberedVerdicts, readVerdicts, ticketRef, unreportedAfterMerge, WATCH_DAILY_CHECKS, watchPhrase, type Criterion } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, checkTicketLinks, companies, ticketDependencies, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { DAILY_WATCH_NOTE } from "./check-wording.js";
import { blockedHolds, openBlockers, openCardIds, WorkError } from "./ticket-links.js";
import { moveTicket } from "./ticket-moves.js";
import { systemMoveTicket } from "./ticket-transition.js";
import type { workService } from "./work.js";

type Work = ReturnType<typeof workService>;

/** BOS-3036: what retieChecks did to one open check tie when a build's criteria were replaced. */
export type Retied = { checkId: string; ref: string; from: number; to: number | null; folded: boolean; kept?: boolean };

const normText = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * BOS-3036: update_ticket replaced a build's criteria. Each open check tie (the check's own checksCriterion, or a
 * BOS-2855 folded link) is matched to the new list by its old criterion's text, not its number, and moved to the new
 * number; openLongWatchChecks, which runs next and skips a number that has a tie, then opens a check only for a watch
 * that has none. Before this a reorder left each check on its old number, so the moved watches got second checks
 * (BOS-3017's 12:11 UTC edit opened BOS-3020/3021 beside BOS-3018/3019). A tie whose text is gone, or no longer checked
 * after merge, is ended: the check's own is closed as cancelled with the reason (its checksCriterion cleared first, so
 * the close reports nothing back on a number that now means another criterion); a folded link is deleted, since its
 * check still serves other builds. An own check that other builds were folded into is left open on its old number: it
 * still holds their watches, and the CEO decides. Matching is case- and spacing-blind; an edited wording counts as
 * removed plus new, so that check is cancelled and a new one opened. The same unchanged list is a no-op.
 */
export async function retieChecks(db: Db, buildId: string, oldRaw: unknown, opts: { byAgentId: string | null; now?: Date }): Promise<Retied[]> {
  const [row] = await db.select({ t: tickets, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, buildId));
  if (!row) return [];
  const { t, prefix } = row;
  const before = readCriteria(oldRaw);
  const after = readCriteria(t.acceptanceCriteria);
  const own = await db.select({ id: tickets.id, number: tickets.number, title: tickets.title, body: tickets.body, n: tickets.checksCriterion }).from(tickets).where(and(eq(tickets.checksTicketId, buildId), ne(tickets.systemState, "done"), isNotNull(tickets.checksCriterion)));
  const links = await db
    .select({ id: checkTicketLinks.id, checkId: checkTicketLinks.checkTicketId, n: checkTicketLinks.criterion, number: tickets.number, title: tickets.title })
    .from(checkTicketLinks)
    .innerJoin(tickets, eq(tickets.id, checkTicketLinks.checkTicketId))
    .where(and(eq(checkTicketLinks.ticketId, buildId), ne(tickets.systemState, "done")));
  if (!own.length && !links.length) return [];
  // Old number -> new number, worked out once per old number: an unmoved criterion keeps its place first, then each
  // moved one takes the first unclaimed after-merge criterion with the same text (so two equal texts stay two).
  const olds = [...new Set([...own.map((o) => o.n!), ...links.map((l) => l.n)])].sort((a, b) => a - b);
  const keyOf = (n: number) => (before[n - 1] ? normText(criterionText(before[n - 1]!)) : null);
  const fits = (i: number, key: string) => isAfterMerge(after[i]!) && normText(criterionText(after[i]!)) === key;
  // not state: locals of one retieChecks call.
  const map = new Map<number, number | null>();
  const claimed = new Set<number>();
  for (const n of olds) {
    const key = keyOf(n);
    if (key && after[n - 1] && fits(n - 1, key)) {
      map.set(n, n);
      claimed.add(n - 1);
    }
  }
  for (const n of olds) {
    if (map.has(n)) continue;
    const key = keyOf(n);
    const i = key ? after.findIndex((_, j) => !claimed.has(j) && fits(j, key)) : -1;
    if (i >= 0) claimed.add(i);
    // A tie whose old number was already past the old list can't be matched: leave it as it stands.
    map.set(n, key === null ? n : i >= 0 ? i + 1 : null);
  }
  const buildRef = ticketRef(prefix, t.number) ?? `"${t.title}"`;
  const refOf = (c: { number: number | null; title: string }) => ticketRef(prefix, c.number) ?? `"${c.title}"`;
  const now = opts.now ?? new Date();
  const out: Retied[] = [];
  for (const o of own) {
    const from = o.n!;
    const to = map.get(from)!;
    if (to === from) continue;
    const ref = refOf(o);
    if (to !== null) {
      // The words Boss Man wrote name the number ("criterion 3 of BOS-1"); they follow it, so the title stays true.
      const title = o.title.replace(`${buildRef} criterion ${from}:`, `${buildRef} criterion ${to}:`);
      const body = (o.body ?? "").split(`criterion ${from} of ${buildRef}`).join(`criterion ${to} of ${buildRef}`);
      await db.update(tickets).set({ checksCriterion: to, title, ...(o.body !== null ? { body } : {}) }).where(eq(tickets.id, o.id));
      await record(db, { companyId: t.companyId, ticketId: o.id, agentId: opts.byAgentId, kind: "after_merge_check", summary: `${buildRef}'s criteria were reordered: this check now reports on its criterion ${to} (was ${from}), the same words.`, detail: { buildTicketId: buildId, from, to } });
      out.push({ checkId: o.id, ref, from, to, folded: false });
      continue;
    }
    const [others] = await db.select({ id: checkTicketLinks.id }).from(checkTicketLinks).where(eq(checkTicketLinks.checkTicketId, o.id)).limit(1);
    const gone = `Criterion ${from} of ${buildRef} ("${before[from - 1] ? criterionText(before[from - 1]!) : "?"}") was removed or is no longer checked after merge`;
    if (others) {
      await record(db, { companyId: t.companyId, ticketId: o.id, agentId: opts.byAgentId, kind: "after_merge_check", summary: `${gone}, but this check also holds other builds' watches, so it stays open; its own result still goes to criterion ${from}. Ask the CEO whether to cancel it.`, detail: { buildTicketId: buildId, from } });
      out.push({ checkId: o.id, ref, from, to: null, folded: false, kept: true });
      continue;
    }
    const why = `Cancelled by Boss Man. ${gone} when its criteria were replaced, so there is nothing left for this check to report.`;
    // A check closed between the read above and here (409) is simply not reported as cancelled by this edit.
    const closed = await moveTicket(db, o.id, "done", { from: ["backlog", "ready", "blocked", "watching", "in_progress", "review"], outcome: "cancelled", note: why, overLimit: true, internal: true, now, fields: { checksCriterion: null, stateNote: why, stateNoteAt: now } }).then(
      () => true,
      (e) => {
        if (e instanceof WorkError && (e.status === 409 || e.status === 404)) return false;
        throw e;
      },
    );
    if (closed) out.push({ checkId: o.id, ref, from, to: null, folded: false });
  }
  // Folded links: two of one check can swap numbers, and (check, build, criterion) is unique, so move through negatives.
  const moving = links.filter((l) => map.get(l.n) !== l.n);
  for (const l of moving) {
    const to = map.get(l.n)!;
    if (to === null) await db.delete(checkTicketLinks).where(eq(checkTicketLinks.id, l.id));
    else await db.update(checkTicketLinks).set({ criterion: -to }).where(eq(checkTicketLinks.id, l.id));
  }
  for (const l of moving) {
    const to = map.get(l.n)!;
    if (to !== null) await db.update(checkTicketLinks).set({ criterion: to }).where(eq(checkTicketLinks.id, l.id));
    const ref = refOf(l);
    await record(db, { companyId: t.companyId, ticketId: l.checkId, agentId: opts.byAgentId, kind: "after_merge_check", summary: to === null ? `Criterion ${l.n} of ${buildRef} was removed or is no longer checked after merge, so this check no longer reports to it; the criterion added for it here can be read as "not needed".` : `${buildRef}'s criteria were reordered: the result for its criterion ${l.n} now goes to its criterion ${to}, the same words.`, detail: { buildTicketId: buildId, from: l.n, to } });
    out.push({ checkId: l.checkId, ref, from: l.n, to, folded: true });
  }
  return out;
}

/** BOS-4278: what retieCheckLinks did to one link on a check ticket whose own criteria were replaced. */
export type RetiedCheckLink = { sourceId: string; sourceRef: string; criterion: number; from: number; to: number | null };

/**
 * BOS-4278: update_ticket replaced the criteria of a ticket that is itself a check (it carries check_ticket_links rows
 * as checkTicketId). Each link's ownCriterion is a position in this check's criteria, so it is matched to the new list
 * by its old criterion's text and moved to the new position; a link whose text is gone is dropped and its source ticket
 * is told on its state note and history that this check no longer reports that criterion. Before this the links stayed
 * on their old numbers, so closing the check with "1 pass; 2 pass" wrote a false pass on whichever source now sat at
 * position 2 (BOS-2886, 13 Dec). Matching is case- and spacing-blind, and an unchanged list is a no-op.
 */
export async function retieCheckLinks(db: Db, checkId: string, oldRaw: unknown, opts: { byAgentId: string | null; now?: Date }): Promise<RetiedCheckLink[]> {
  const [row] = await db.select({ t: tickets, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, checkId));
  if (!row) return [];
  const { t, prefix } = row;
  const before = readCriteria(oldRaw);
  const after = readCriteria(t.acceptanceCriteria);
  const links = await db
    .select({ id: checkTicketLinks.id, own: checkTicketLinks.ownCriterion, sourceId: checkTicketLinks.ticketId, criterion: checkTicketLinks.criterion, number: tickets.number, title: tickets.title, note: tickets.stateNote })
    .from(checkTicketLinks)
    .innerJoin(tickets, eq(tickets.id, checkTicketLinks.ticketId))
    .where(eq(checkTicketLinks.checkTicketId, checkId));
  if (!links.length) return [];
  // Old position -> new position, worked out once per old position: an unmoved criterion keeps its place first, then
  // each moved one takes the first unclaimed criterion with the same text (so two equal texts stay two).
  const olds = [...new Set(links.map((l) => l.own))].sort((a, b) => a - b);
  const keyOf = (n: number) => (before[n - 1] ? normText(criterionText(before[n - 1]!)) : null);
  const fits = (i: number, key: string) => normText(criterionText(after[i]!)) === key;
  // not state: locals of one retieCheckLinks call.
  const map = new Map<number, number | null>();
  const claimed = new Set<number>();
  for (const n of olds) {
    const key = keyOf(n);
    if (key && after[n - 1] && fits(n - 1, key)) {
      map.set(n, n);
      claimed.add(n - 1);
    }
  }
  for (const n of olds) {
    if (map.has(n)) continue;
    const key = keyOf(n);
    const i = key ? after.findIndex((_, j) => !claimed.has(j) && fits(j, key)) : -1;
    if (i >= 0) claimed.add(i);
    map.set(n, key === null ? n : i >= 0 ? i + 1 : null);
  }
  const checkRef = ticketRef(prefix, t.number) ?? `"${t.title}"`;
  const refOf = (c: { number: number | null; title: string }) => ticketRef(prefix, c.number) ?? `"${c.title}"`;
  const now = opts.now ?? new Date();
  const out: RetiedCheckLink[] = [];
  for (const l of links) {
    const from = l.own;
    const to = map.get(from)!;
    if (to === from) continue;
    const ref = refOf(l);
    if (to !== null) {
      await db.update(checkTicketLinks).set({ ownCriterion: to }).where(eq(checkTicketLinks.id, l.id));
      await record(db, { companyId: t.companyId, ticketId: checkId, agentId: opts.byAgentId, kind: "after_merge_check", summary: `This check's criteria were replaced: criterion ${from} (criterion ${l.criterion} of ${ref}) has the same words at criterion ${to}, so its result is still written on ${ref}'s criterion ${l.criterion}.`, detail: { checkTicketId: checkId, ticketId: l.sourceId, criterion: l.criterion, from, to } });
      out.push({ sourceId: l.sourceId, sourceRef: ref, criterion: l.criterion, from, to });
      continue;
    }
    await db.delete(checkTicketLinks).where(eq(checkTicketLinks.id, l.id));
    const line = `${checkRef} no longer reports criterion ${l.criterion} of this ticket: that criterion was removed when ${checkRef}'s acceptance criteria were replaced. Boss Man recorded no result for it.`;
    const [fresh] = await db.select({ note: tickets.stateNote }).from(tickets).where(eq(tickets.id, l.sourceId));
    await db.update(tickets).set({ stateNote: appendLine(fresh?.note ?? l.note ?? null, line), stateNoteAt: now }).where(eq(tickets.id, l.sourceId));
    await record(db, { companyId: t.companyId, ticketId: l.sourceId, agentId: opts.byAgentId, kind: "after_merge_check", summary: line, detail: { checkTicketId: checkId, criterion: l.criterion, from, to: null } });
    await record(db, { companyId: t.companyId, ticketId: checkId, agentId: opts.byAgentId, kind: "after_merge_check", summary: `Criterion ${from} of this check was removed when its criteria were replaced, so its link to criterion ${l.criterion} of ${ref} was dropped.`, detail: { checkTicketId: checkId, ticketId: l.sourceId, criterion: l.criterion, from, to: null } });
    out.push({ sourceId: l.sourceId, sourceRef: ref, criterion: l.criterion, from, to: null });
  }
  return out;
}

/** BOS-4278: the update_ticket reply's line for retieCheckLinks; empty when nothing moved or dropped. */
export const retiedCheckNote = (r: readonly RetiedCheckLink[]): string =>
  r.length
    ? ` ${r
        .map((x) =>
          x.to !== null
            ? `Criterion ${x.criterion} of ${x.sourceRef} has the same words at criterion ${x.to} of this check, so its link moved there (was ${x.from}).`
            : `Criterion ${x.from} of this check is gone, so its link to criterion ${x.criterion} of ${x.sourceRef} was dropped and ${x.sourceRef} was told that this check no longer reports it.`,
        )
        .join(" ")}`
    : "";

/** BOS-3036: the update_ticket reply's line for retieChecks; empty when nothing moved. */
export const retiedNote = (r: readonly Retied[]): string =>
  r.length
    ? ` ${r
        .map((x) =>
          x.to !== null
            ? `Check ticket ${x.ref} (${x.checkId}) has the same words at criterion ${x.to}, so it now reports there (was ${x.from}); no new check was opened for it.`
            : x.kept
              ? `Criterion ${x.from}'s check ticket ${x.ref} (${x.checkId}) has no criterion left here, but holds other builds' watches too, so it was left open: ask the CEO whether to cancel it.`
              : x.folded
                ? `Criterion ${x.from} is gone, so check ticket ${x.ref} (${x.checkId}) no longer reports to this ticket.`
                : `Criterion ${x.from} is gone, so its check ticket ${x.ref} (${x.checkId}) was closed as cancelled.`,
        )
        .join(" ")}`
    : "";

/** BOS-2643: a check ticket Boss Man opened by itself for a build's long after-merge watch. */
export type LongWatchCheck = { id: string; ref: string; criterion: number; phrase: string; joined?: boolean; afterMerge?: boolean };

/**
 * BOS-2643 (the CEO's approval condition): tickets open before this shipped are never changed, even when their
 * criteria are set again later (update_ticket). A fixed date (the day it was built) rather than a mark on each ticket:
 * the few tickets created between then and go-live are new work, opened after the decision, so splitting them is wanted.
 */
export const LONG_WATCH_FROM = new Date("2026-11-26T00:00:00Z");

const TITLE_MAX = 200;
const fitTitle = (s: string) => (s.length > TITLE_MAX ? `${s.slice(0, TITLE_MAX - 3).trimEnd()}...` : s);

/**
 * BOS-2643: opens each after-merge criterion of a build ticket that names a watch of a day or more (longWatchPhrase), or
 * since BOS-2797 a future event such as "the next beta release" or "one real install" (eventWatchPhrase), as
 * its own check ticket, tied with checksCriterion, so the build can close at go-live (BOS-2417) instead of sitting open
 * for the watch (BOS-2302, BOS-2298: merged in hours, open 3 days). Safe to repeat: a criterion with an open check
 * already gets none. Nothing for a no-code build (it never merges, so its check would never start), a build that is
 * itself a check ticket, one done, or one created before LONG_WATCH_FROM.
 *
 * BOS-3016: a build already merged is split too (criteria set by update_ticket after merge, or carried over at merge;
 * BOS-2925 and BOS-2884 sat Blocked on such watches). Its check waits on the build until done, not merged: a wait until
 * merged would be over before it began, and the check would start before the build is live. buildWatchSweep closes a
 * live build whose only unreported criteria are tied to checks, which releases the check and wakes its assignee.
 *
 * BOS-4460: check tickets are now opened only once the build has merged (at merge in finishMerged, or on post-merge
 * update_ticket), never at build-ticket creation or on pre-merge edits. Until then, the criterion stays on the build
 * ticket marked checked after merge, avoiding open "Watch for …" tickets piling up for unbuilt work.
 */
export async function openLongWatchChecks(db: Db, work: Work, buildId: string, opts: { byAgentId: string | null; assigneeAgentId?: string | null; suggested?: string | null; allAfterMerge?: boolean; onMerge?: boolean }): Promise<LongWatchCheck[]> {
  const [row] = await db.select({ t: tickets, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, buildId));
  if (!row) return [];
  const { t, prefix } = row;
  // BOS-4460: only open check tickets once the build has merged (mergeCommit is set); unmerged builds keep the
  // criterion on the build ticket until merge. A merged build is marked no-code when it enters Watching, so mergeCommit
  // alone separates real merged builds from no-code tickets that never merge.
  if (!t.mergeCommit || t.checksTicketId || t.systemState === "done" || t.createdAt < LONG_WATCH_FROM) return [];
  const criteria = readCriteria(t.acceptanceCriteria);
  // BOS-2927: a follow-up opened from a closing ticket's followUps splits every after-merge criterion it carries, not only watches.
  const all = opts.allAfterMerge ? criteria.flatMap((c, i) => (isAfterMerge(c) ? [i] : [])) : longWatchIndexes(criteria);
  // BOS-3016: a merged build may have reported some already (the merge carry keeps its passes); those need no check.
  const verdicts = readVerdicts(criteria, t.stateNote);
  const wanted = all.filter((i) => !verdicts[i]?.verdict);
  if (!wanted.length) return [];
  const have = new Set((await openTies(db, t.id)).map((o) => o.criterion));
  const ref = ticketRef(prefix, t.number) ?? `"${t.title}"`;
  // BOS-3503: a criterion an open ticket already carries (a followUps ticket of this build, or one waiting on it) gets no check.
  const carriers = await openCheckersOf(db, t.id, wanted.filter((i) => !have.has(i + 1)).map((i) => criterionText(criteria[i]!)));
  const made: LongWatchCheck[] = [];
  for (const i of wanted) {
    const n = i + 1;
    if (have.has(n)) continue;
    const text = criterionText(criteria[i]!);
    const carrier = carriers.find((c) => c.criterion === text);
    if (carrier && (await tieToCarrier(db, { build: t, criterion: n, text, carrier, byAgentId: opts.byAgentId }))) continue;
    const phrase = watchPhrase(text) ?? "checked after merge";
    // BOS-2855: an open check for the same event takes this criterion too, so one reading isn't paid for twice.
    const key = eventKey(text);
    const joined = key ? await foldIntoEventCheck(db, work, { build: t, ref, criterion: n, text, key, byAgentId: opts.byAgentId }) : null;
    if (joined) {
      made.push({ id: joined.id, ref: joined.ref, criterion: n, phrase, joined: true });
      continue;
    }
    const why = longWatchPhrase(text) ? "needs a watch of a day or more" : eventWatchPhrase(text) ? "waits on a future event" : "can only be checked on live work";
    const body = [
      `**Why:** criterion ${n} of ${ref} ("${t.title}") ${why} ("${phrase}"), so Boss Man opened it as this check ticket when ${opts.onMerge ? `${ref} merged` : `the criterion was set on ${ref} after its merge`}. ${ref} can then close once it is live, and this ticket keeps the watch.`,
      "",
      ...(opts.suggested ? [`**Suggested assignee:** ${opts.suggested} (named by the closing agent; the CEO decides).`, ""] : []),
      `**Done when:** ${text}`,
      "",
      `${ref} has merged, so Boss Man keeps this ticket in Watching. The watch starts once ${ref} is live. When the watch is over or the event has happened, close it with a numbered result ("1 pass: <what you saw>" or "1 fail: <why>"): Boss Man writes it on criterion ${n} of ${ref} ([${ref}](#/tickets/${t.id})). With nothing reported, Boss Man closes it at the watch end as not observed, which is not a fail.`,
    ].join("\n");
    const c = await work.createTicket(t.projectId, { title: fitTitle(`Watch for ${ref} criterion ${n}: ${text}`), body, risk: t.risk ?? "medium", size: 1, state: "backlog", featureId: null, createdByAgentId: opts.byAgentId, noCode: true, acceptanceCriteria: [text], createdBySystem: true });
    await db.update(tickets).set({ checksTicketId: t.id, checksCriterion: n }).where(eq(tickets.id, c.id));
    // BOS-3016: on a merged build "until merged" is already over, so the check would start before go-live; wait for its close.
    await work.addDependency(c.id, { ticketId: t.id, until: "done", untilReason: "A merged build's check starts only when the build closes." }, opts.byAgentId);
    // DR-080: a merged build makes this a watch.
    await systemMoveTicket(db, { ticketId: c.id, from: ["backlog"], to: "watching", reason: `Boss Man: ${ref} has merged, so this check is watching`, now: new Date() });
    // BOS-2934: never opened with no assignee: the one named, else the build's own (BOS-2886 and BOS-2888 had nobody).
    const assignee = opts.assigneeAgentId ?? t.assigneeAgentId;
    if (assignee) await db.update(tickets).set({ assigneeAgentId: assignee }).where(eq(tickets.id, c.id));
    const [numbered] = await db.select({ number: tickets.number }).from(tickets).where(eq(tickets.id, c.id));
    const checkRef = ticketRef(prefix, numbered?.number) ?? `"${c.title}"`;
    await record(db, { companyId: t.companyId, ticketId: t.id, agentId: opts.byAgentId, kind: "after_merge_check", summary: `Criterion ${n}'s watch ("${phrase}") is on its own check ticket ${checkRef}, so this ticket can close once it is live.`, detail: { checkTicketId: c.id, criterion: n } });
    made.push({ id: c.id, ref: checkRef, criterion: n, phrase, afterMerge: true });
  }
  return made;
}

/**
 * BOS-3503: the build's criterion `n` is already carried by an open ticket (openCheckersOf: a followUps ticket of the
 * build, or one waiting on it), so no check ticket is opened for it. BOS-3119's close handed criterion 4 to BOS-3495,
 * and its merge then opened BOS-3498 for the same check: the CEO cancelled two of the three. This is BOS-3389's rule in
 * the other order (there the check existed first and the follow-up was skipped).
 *
 * The carrier is tied to the criterion with a check_ticket_links row (appended false: the criterion was already its
 * own, as in foldFollowUpIntoCheck), so its own verdict on that criterion is written back here when it closes
 * (reportFoldedChecks runs on every close) and a merged build can close at go-live with the tie (closableChecks), as it
 * would with the check that was not opened. Without the tie the build would sit in Watching on a criterion nothing
 * reports. A line on the build's note and history names the carrier; it holds no pass or fail word. False when the
 * carrier's own criteria no longer hold the text (read again here): the caller then opens the check as before.
 */
async function tieToCarrier(db: Db, x: { build: typeof tickets.$inferSelect; criterion: number; text: string; carrier: OpenChecker; byAgentId: string | null }): Promise<boolean> {
  const [c] = await db.select({ criteria: tickets.acceptanceCriteria }).from(tickets).where(eq(tickets.id, x.carrier.id));
  const own = c ? readCriteria(c.criteria).findIndex((k) => mentionsCriterion(x.text, criterionText(k))) + 1 : 0;
  if (own < 1) return false;
  await db.insert(checkTicketLinks).values({ checkTicketId: x.carrier.id, ownCriterion: own, ticketId: x.build.id, criterion: x.criterion, appended: false }).onConflictDoNothing();
  const line = `No check ticket opened for criterion ${x.criterion}: open ticket ${x.carrier.ref} (#/tickets/${x.carrier.id}) already carries it (${x.carrier.how}), and its result on it is written here when it closes`;
  const [now] = await db.select({ note: tickets.stateNote }).from(tickets).where(eq(tickets.id, x.build.id));
  await db.update(tickets).set({ stateNote: appendLine(now?.note ?? null, line) }).where(eq(tickets.id, x.build.id));
  await record(db, { companyId: x.build.companyId, ticketId: x.build.id, agentId: x.byAgentId, kind: "after_merge_check", summary: `${line} ("${x.text}").`, detail: { criterion: x.criterion, checkerTicketId: x.carrier.id, ownCriterion: own } });
  return true;
}

/**
 * BOS-3016: builds created before every path split their watches (BOS-2643's start to the day this shipped). A fixed
 * date, as LONG_WATCH_FROM: a build created since then had its watch split when the criterion was set, so one with an
 * untied watch now chose that (its check was cancelled, say) and is left alone.
 */
export const SPLIT_LATER_FROM = new Date("2026-11-30T00:00:00Z");

/**
 * BOS-3016, the one-time pass: a merged build sitting Blocked only on watch criteria (longWatchIndexes, the same rule
 * as create_ticket) that never got a check ticket has them split now, so buildWatchSweep closes it once live and the
 * check keeps the watch (BOS-2803 was opened two minutes before BOS-2797 went in). Left alone: a build with any other
 * unreported after-merge criterion (not "only" a watch), a failed one, an open card, or a criterion that ever had a
 * check ticket. Once per build: keyed on an activity row, and only builds created before SPLIT_LATER_FROM are read, so
 * the list it reads only shrinks. Each build it touched is named in a log line.
 */
export async function splitStuckWatches(db: Db, work: Work, opts: { log?: (line: string) => void } = {}): Promise<{ ticketId: string; ref: string; checks: string[] }[]> {
  const rows = await db
    .select({ t: tickets, prefix: companies.ticketPrefix })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(isNull(tickets.checksTicketId), isNotNull(tickets.mergeCommit), eq(tickets.systemState, "blocked"), gte(tickets.createdAt, LONG_WATCH_FROM), lt(tickets.createdAt, SPLIT_LATER_FROM)));
  const touched: { ticketId: string; ref: string; checks: string[] }[] = [];
  for (const { t, prefix } of rows) {
    const key = `watch-split-later:${t.id}`;
    const [done] = await db.select({ id: activity.id }).from(activity).where(and(eq(activity.ticketId, t.id), sql`${activity.detail}->>'key' = ${key}`)).limit(1);
    if (done) continue;
    const criteria = readCriteria(t.acceptanceCriteria);
    if (failedAfterMerge(criteria, t.stateNote).length) continue;
    if ((await openCardIds(db, t.id)).length) continue;
    const tied = new Set((await openTies(db, t.id)).map((x) => x.criterion));
    const verdicts = readVerdicts(criteria, t.stateNote);
    const left = criteria.flatMap((c, i) => (isAfterMerge(c) && verdicts[i]!.verdict === null && !tied.has(i + 1) ? [i] : []));
    if (!left.length || left.some((i) => !watchPhrase(criterionText(criteria[i]!)))) continue;
    // A check that once existed and was closed or cancelled was someone's choice: never opened again here.
    const everOwn = await db.select({ n: tickets.checksCriterion }).from(tickets).where(eq(tickets.checksTicketId, t.id));
    const everFolded = await db.select({ n: checkTicketLinks.criterion }).from(checkTicketLinks).where(eq(checkTicketLinks.ticketId, t.id));
    const ever = new Set([...everOwn, ...everFolded].map((r) => r.n));
    if (left.some((i) => ever.has(i + 1))) continue;
    const made = await openLongWatchChecks(db, work, t.id, { byAgentId: null });
    if (!made.length) continue;
    const ref = ticketRef(prefix, t.number) ?? t.id.slice(0, 8);
    const checks = made.map((m) => m.ref);
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: "after_merge_check", summary: `This build sat Blocked on ${made.map((m) => `criterion ${m.criterion}'s watch ("${m.phrase}")`).join(" and ")} with no check ticket, so Boss Man opened ${checks.join(", ")} for it. It closes by itself once it is live, and the check reports here.`, detail: { key, checks: made.map((m) => m.id) } });
    opts.log?.(`one-time split:${ref} (${t.id}) criteria ${made.map((m) => m.criterion).join(", ")} -> check ${checks.join(", ")}`);
    touched.push({ ticketId: t.id, ref, checks });
  }
  return touched;
}

/**
 * BOS-3886, the one-time pass: check tickets (a check's own checksTicketId and checksCriterion) that earlier code left in
 * Blocked while they only wait on another ticket (the build's merge or close) go to Backlog, where waiting work belongs
 * (24 of them on 6 Dec 2026). Left alone: one with any other hold (a "blocked until" date, an open card, an engagement),
 * and one whose build has merged (it is a watch, DR-080). Once per ticket, keyed on an activity row, so a check someone
 * puts back in Blocked by hand is not moved again. The waits-on link stays; the release sweep moves it on as before.
 * Returns the tickets moved.
 */
export async function parkWaitingChecks(db: Db, opts: { log?: (line: string) => void } = {}): Promise<string[]> {
  const rows = await db
    .select({ id: tickets.id, companyId: tickets.companyId, number: tickets.number, prefix: companies.ticketPrefix, parentId: tickets.checksTicketId })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(eq(tickets.systemState, "blocked"), isNotNull(tickets.checksTicketId), isNotNull(tickets.checksCriterion), isNull(tickets.mergeCommit), isNull(tickets.blockedUntil), isNull(tickets.goLiveWait)));
  const moved: string[] = [];
  for (const r of rows) {
    const key = `check-waits-in-backlog:${r.id}`;
    const [done] = await db.select({ id: activity.id }).from(activity).where(and(eq(activity.ticketId, r.id), sql`${activity.detail}->>'key' = ${key}`)).limit(1);
    if (done) continue;
    const holds = await blockedHolds(db, r.id);
    if (!holds.length || holds.some((h) => h.kind !== "blocker")) continue;
    if ((await openBlockers(db, r.id)).some((b) => b.kind !== "ticket")) continue;
    const [parent] = r.parentId ? await db.select({ mergeCommit: tickets.mergeCommit }).from(tickets).where(eq(tickets.id, r.parentId)) : [];
    if (parent?.mergeCommit) continue;
    const t = await systemMoveTicket(db, { ticketId: r.id, from: ["blocked"], to: "backlog", reason: "Boss Man: a check that only waits on another ticket waits in Backlog", now: new Date() });
    if (!t) continue;
    await record(db, { companyId: r.companyId, ticketId: r.id, kind: "watchdog", summary: "Moved from Blocked to Backlog: it only waits on another ticket, and its waits-on link is kept.", detail: { key } });
    opts.log?.(`one-time check move to backlog:${ticketRef(r.prefix, r.number) ?? r.id} (${r.id})`);
    moved.push(r.id);
  }
  return moved;
}

/** BOS-2863: true when a watch phrase names a future event and no duration (those keep the assignee's own report). */
const isEventPhrase = (phrase: string) => !!eventWatchPhrase(phrase) && !longWatchPhrase(phrase);

/** The line a tool reply adds for the checks openLongWatchChecks opened or joined; empty when none. */
export const longWatchNote = (checks: readonly LongWatchCheck[]): string =>
  checks.length
    ? ` ${checks
        .map(
          (c) =>
            (c.joined
              ? `Criterion ${c.criterion} needs a watch ("${c.phrase}"), and open check ticket ${c.ref} (${c.id}) already waits on that event, so Boss Man added it there as one more criterion instead of opening another check; it waits on this ticket's merge too, this ticket can close once it is live, and the check reports criterion ${c.criterion}'s own result here.`
              : `Criterion ${c.criterion} needs a watch ("${c.phrase}"), so Boss Man opened it as check ticket ${c.ref} (${c.id}), which waits on this ticket's ${c.afterMerge ? "close (Boss Man closes this ticket once it is live and only its check tickets are left)" : "merge; this ticket can close once it is live"}, and the check reports its result here.`) +
            (isEventPhrase(c.phrase) ? ` It ends ${EVENT_WATCH_DAYS} days after go-live${c.joined ? " (of the last build it holds)" : ""}: if the event hasn't happened by then, Boss Man closes it as "${EVENT_WATCH_NOT_OBSERVED}" (a pass, not a fail).` : ""),
        )
        .join(" ")}`
    : "";

/** BOS-2855: a build criterion's open tie to a check ticket: the check's own (checksTicketId) or a folded link. */
type Tie = { checkId: string; criterion: number };

/** BOS-2855: every open check ticket tie of a build's criteria, the check's own and the folded ones. */
export async function openTies(db: Db, buildId: string): Promise<Tie[]> {
  const own = await db.select({ checkId: tickets.id, criterion: tickets.checksCriterion }).from(tickets).where(and(eq(tickets.checksTicketId, buildId), ne(tickets.systemState, "done"), isNotNull(tickets.checksCriterion)));
  const folded = await db
    .select({ checkId: checkTicketLinks.checkTicketId, criterion: checkTicketLinks.criterion })
    .from(checkTicketLinks)
    .innerJoin(tickets, eq(tickets.id, checkTicketLinks.checkTicketId))
    .where(and(eq(checkTicketLinks.ticketId, buildId), ne(tickets.systemState, "done")));
  return [...own.map((o) => ({ checkId: o.checkId, criterion: o.criterion! })), ...folded];
}

/** A criterion is at most 500 characters (acceptanceCriteriaSchema). */
const CRITERION_MAX = 500;

/**
 * BOS-2855 (criterion 5): check tickets opened before this was built are never folded into, so a check its assignee
 * already planned against keeps its criteria and report-back. A fixed date like LONG_WATCH_FROM (the day it was built);
 * the open duplicates from before stay a person's call (out of scope on the ticket).
 */
export const FOLD_FROM = new Date("2026-11-27T00:00:00Z");

/** BOS-2855: open check tickets of a project, oldest first, that can take one more criterion. */
async function openChecksOf(db: Db, projectId: string) {
  const rows = await db
    .select({ id: tickets.id, number: tickets.number, title: tickets.title, criteria: tickets.acceptanceCriteria, companyId: tickets.companyId })
    .from(tickets)
    .where(and(eq(tickets.projectId, projectId), isNotNull(tickets.checksTicketId), ne(tickets.systemState, "done"), gte(tickets.createdAt, FOLD_FROM)))
    .orderBy(asc(tickets.createdAt));
  return rows.map((r) => ({ ...r, criteria: readCriteria(r.criteria) })).filter((r) => r.criteria.length && r.criteria.length < 10);
}

/**
 * BOS-2855: adds a build's event criterion to the oldest open check ticket in its project that waits on the same event
 * (eventKey), instead of opening another (BOS-2778 and BOS-2779 each read the same 27 Nov wrap-up). The check gets it as
 * its own new criterion, a link back to the build's criterion (so the build gets that criterion's own pass or fail), and
 * a wait on the build's merge, since its reading only counts once this build is live too. Null when no check fits or
 * the wait can't be added (it would make two tickets wait on each other): the caller then opens a check as before.
 */
async function foldIntoEventCheck(db: Db, work: Work, x: { build: typeof tickets.$inferSelect; ref: string; criterion: number; text: string; key: string; byAgentId: string | null }): Promise<{ id: string; ref: string } | null> {
  const target = (await openChecksOf(db, x.build.projectId)).find((c) => c.criteria.some((k) => eventKey(criterionText(k)) === x.key));
  if (!target) return null;
  try {
    await work.addDependency(target.id, { ticketId: x.build.id, until: "merged" }, x.byAgentId);
  } catch {
    return null;
  }
  const head = `For ${x.ref} criterion ${x.criterion}, once ${x.ref} is live: `;
  const own = target.criteria.length + 1;
  await db.update(tickets).set({ acceptanceCriteria: [...target.criteria, `${head}${x.text}`.slice(0, CRITERION_MAX)] }).where(eq(tickets.id, target.id));
  await db.insert(checkTicketLinks).values({ checkTicketId: target.id, ownCriterion: own, ticketId: x.build.id, criterion: x.criterion, appended: true });
  const [co] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, target.companyId));
  const checkRef = ticketRef(co?.prefix, target.number) ?? `"${target.title}"`;
  await record(db, { companyId: target.companyId, ticketId: x.build.id, agentId: x.byAgentId, kind: "after_merge_check", summary: `Criterion ${x.criterion} waits on the same event as open check ticket ${checkRef} ("${x.key}"), so it was added there as criterion ${own} instead of opening another check.`, detail: { checkTicketId: target.id, criterion: x.criterion, ownCriterion: own } });
  await record(db, { companyId: target.companyId, ticketId: target.id, agentId: x.byAgentId, kind: "after_merge_check", summary: `Criterion ${own} added: criterion ${x.criterion} of ${x.ref} waits on the same event ("${x.key}"). Its result is written on ${x.ref} when this closes; this ticket now also waits on ${x.ref}'s merge.`, detail: { buildTicketId: x.build.id, criterion: x.criterion, ownCriterion: own } });
  return { id: target.id, ref: checkRef };
}

/** The same criterion in two places: case, spacing and the fold's "For X criterion N, once X is live:" head don't count. */
const sameCriterion = (checkText: string, carried: string): boolean => {
  const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  const k = norm(carried);
  return !!k && norm(checkText.replace(/^For \S+ criterion \d+, once \S+ is live: /, "")) === k;
};

/**
 * BOS-2855: a follow-up whose every carried criterion is already a criterion of one open check ticket in the project is
 * not opened: each after-merge one of the closing ticket is linked to that check's criterion (so its own pass or fail
 * still comes back here), and the caller says which ticket it joined. BOS-2847 was opened while the same live check
 * was already held. Null when no single check holds them all.
 */
export async function foldFollowUpIntoCheck(db: Db, closing: { id: string; projectId: string; criteria: readonly Criterion[] }, carried: readonly Criterion[], byAgentId: string | null): Promise<{ id: string; ref: string } | null> {
  if (!carried.length) return null;
  for (const target of await openChecksOf(db, closing.projectId)) {
    const at = carried.map((c) => target.criteria.findIndex((k) => sameCriterion(criterionText(k), criterionText(c))));
    if (at.some((i) => i < 0)) continue;
    const [co] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, target.companyId));
    const checkRef = ticketRef(co?.prefix, target.number) ?? `"${target.title}"`;
    const ties = await openTies(db, closing.id);
    for (const [j, c] of carried.entries()) {
      const n = closing.criteria.findIndex((k) => criterionText(k) === criterionText(c)) + 1;
      if (n < 1 || !isAfterMerge(closing.criteria[n - 1]!) || ties.some((t) => t.checkId === target.id && t.criterion === n)) continue;
      await db.insert(checkTicketLinks).values({ checkTicketId: target.id, ownCriterion: at[j]! + 1, ticketId: closing.id, criterion: n, appended: false }).onConflictDoNothing();
    }
    await record(db, { companyId: target.companyId, ticketId: closing.id, agentId: byAgentId, kind: "after_merge_check", summary: `A follow-up carrying ${carried.length > 1 ? "these criteria" : "this criterion"} was not opened: open check ticket ${checkRef} already holds ${carried.length > 1 ? "them" : "it"}, and reports ${carried.length > 1 ? "their" : "its"} result here.`, detail: { checkTicketId: target.id } });
    return { id: target.id, ref: checkRef };
  }
  return null;
}

/** BOS-3389: an open ticket that already checks one failed after-merge criterion of a closing ticket. */
export type OpenChecker = { criterion: string; id: string; ref: string; how: string };

/**
 * BOS-3389: for each failed after-merge criterion of `sourceId`, the open ticket that already checks it, if any. Boss Man
 * opened BOS-3340 and BOS-3380 next to tickets that already carried the same check, and both were cancelled within a
 * minute. Three ties count, oldest ticket first:
 * - a check ticket tied to that criterion (checksCriterion, or a folded check_ticket_links row: openTies);
 * - a ticket that waits on the source and has the criterion among its own criteria;
 * - a ticket that links the source in its body or is titled "Follow-up to <ref>:", and has the criterion among its own:
 *   the followUps the closing agent handed on in the same move (BOS-1361 writes that link), or an earlier follow-up.
 * A waiting or linked ticket must carry the criterion (mentionsCriterion, so a reworded copy counts): a ticket that waits
 * on the source for its code only (BOS-3370 waiting on BOS-3369's merge) does not check its live result, and skipping the
 * follow-up for it would lose the fail.
 */
export async function openCheckersOf(db: Db, sourceId: string, failed: readonly string[]): Promise<OpenChecker[]> {
  if (!failed.length) return [];
  const [src] = await db.select({ t: tickets, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, sourceId));
  if (!src) return [];
  const criteria = readCriteria(src.t.acceptanceCriteria);
  const sourceRef = ticketRef(src.prefix, src.t.number);
  const cols = { id: tickets.id, number: tickets.number, title: tickets.title, criteria: tickets.acceptanceCriteria };
  const ties = await openTies(db, sourceId);
  const checks = ties.length ? await db.select(cols).from(tickets).where(inArray(tickets.id, [...new Set(ties.map((t) => t.checkId))])) : [];
  const waiting = await db
    .select(cols)
    .from(ticketDependencies)
    .innerJoin(tickets, eq(tickets.id, ticketDependencies.blockedTicketId))
    .where(and(eq(ticketDependencies.blockerTicketId, sourceId), ne(tickets.systemState, "done")))
    .orderBy(asc(tickets.createdAt));
  const linksSource = [sql`${tickets.body} like ${`%#/tickets/${sourceId}%`}`, ...(sourceRef ? [sql`${tickets.title} like ${`Follow-up to ${sourceRef}:%`}`] : [])];
  const linked = await db
    .select(cols)
    .from(tickets)
    .where(and(eq(tickets.companyId, src.t.companyId), ne(tickets.id, sourceId), ne(tickets.systemState, "done"), or(...linksSource)))
    .orderBy(asc(tickets.createdAt));
  const refOf = (r: { number: number | null; title: string }) => ticketRef(src.prefix, r.number) ?? `"${r.title}"`;
  const carries = (raw: unknown, text: string) => readCriteria(raw).some((c) => mentionsCriterion(text, criterionText(c)));
  const out: OpenChecker[] = [];
  for (const text of failed) {
    const n = criteria.findIndex((c) => criterionText(c) === text) + 1;
    const tie = n ? checks.find((c) => ties.some((t) => t.checkId === c.id && t.criterion === n)) : undefined;
    const wait = tie ? undefined : waiting.find((w) => w.id !== sourceId && carries(w.criteria, text));
    const link = tie || wait ? undefined : linked.find((l) => carries(l.criteria, text));
    const hit = tie ? { r: tie, how: `the check ticket for criterion ${n}` } : wait ? { r: wait, how: "it waits on this ticket and carries the criterion" } : link ? { r: link, how: "a follow-up of this ticket that carries the criterion" } : null;
    if (hit) out.push({ criterion: text, id: hit.r.id, ref: refOf(hit.r), how: hit.how });
  }
  return out;
}

/**
 * BOS-3389: one line on the closing ticket for each failed-looking after-merge criterion that got no follow-up: one
 * whose latest verdict is pass (`passedSince`) or one an open ticket already checks (`covered`). Each goes on the state
 * note, where the old follow-up link went, and into the ticket history. The note line names the criterion by number and
 * holds no pass or fail word, so it can't change how the note's verdicts read. Returns the lines for the closer's reply.
 */
export async function noteSkippedFollowUps(db: Db, sourceId: string, byAgentId: string | null, x: { passedSince: readonly string[]; covered: readonly OpenChecker[] }): Promise<string[]> {
  if (!x.passedSince.length && !x.covered.length) return [];
  const [t] = await db.select({ companyId: tickets.companyId, criteria: tickets.acceptanceCriteria, note: tickets.stateNote }).from(tickets).where(eq(tickets.id, sourceId));
  if (!t) return [];
  const criteria = readCriteria(t.criteria);
  const num = (text: string) => criteria.findIndex((c) => criterionText(c) === text) + 1;
  const lines = [
    ...x.passedSince.map((text) => ({ text, line: `No follow-up opened for criterion ${num(text)}: the closing summary's own verdict on it replaces the older mark` })),
    ...x.covered.map((c) => ({ text: c.criterion, line: `No follow-up opened for criterion ${num(c.criterion)}: open ticket ${c.ref} (#/tickets/${c.id}) already checks it, ${c.how}`, checkerId: c.id })),
  ];
  let note = t.note;
  for (const l of lines) note = appendLine(note, l.line);
  await db.update(tickets).set({ stateNote: note }).where(eq(tickets.id, sourceId));
  for (const l of lines) await record(db, { companyId: t.companyId, ticketId: sourceId, agentId: byAgentId, kind: "after_merge_check", summary: `${l.line} ("${l.text}").`, detail: { criterion: num(l.text), ...("checkerId" in l ? { checkerTicketId: l.checkerId } : {}) } });
  return lines.map((l) => `${l.line} ("${l.text}").`);
}

/** The wake reason; "waiting" class in wake-classes.ts, so it is never dropped. */
export const CHECK_REPORTED_REASON = "after-merge check reported";

/**
 * What the check ticket's own verdicts say: any fail is a fail, all pass is a pass, anything else says nothing.
 * BOS-1794: a check cancelled by hand records nothing. BOS-4626: only a check the watch-end sweep closed as not
 * observed reports verdicts already written on its criteria, so a reported fail is not lost; criteria with no verdict
 * still say nothing. The sweep's close is marked on its state history row (`watchEndClosed`), never read from note text.
 */
export function checkTicketVerdict(t: { outcome: string | null; acceptanceCriteria: unknown; stateNote: string | null; watchEndClosed?: boolean }, only?: (index: number) => boolean): "pass" | "fail" | null {
  if (t.outcome === "cancelled" && !t.watchEndClosed) return null;
  // BOS-2855: `only` picks the criteria one tie reads (0-based); a folded criterion settles its own build only.
  const verdicts = readVerdicts(readCriteria(t.acceptanceCriteria), t.stateNote)
    .map((r) => r.verdict)
    .filter((_, i) => !only || only(i));
  if (verdicts.includes("fail")) return "fail";
  return verdicts.length && verdicts.every((v) => v === "pass") ? "pass" : null;
}

/** True when the latest state move closed this ticket through the watch-end sweep's own mark. */
async function closedByWatchEnd(db: Db, ticketId: string): Promise<boolean> {
  const [row] = await db
    .select({ detail: activity.detail })
    .from(activity)
    .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, "state")))
    .orderBy(desc(activity.at))
    .limit(1);
  return row?.detail?.watchEndClosed === true;
}

/**
 * BOS-1867: the refusal for closing a check ticket done (outcome completed) while any of its own criteria has no
 * verdict, or null when every one has one. Without it QA's "Pass: 79 GitHub runs …" closed the check with its
 * criteria "not reported", so checkTicketVerdict read nothing and the parent got no result. readVerdicts stays as it
 * is (loosening it would change every ticket's done gate); the text shows the numbered form it does read.
 */
export function checkTicketDoneRefusal(criteriaRaw: unknown, note: string | null | undefined, checksCriterion: number): string | null {
  const criteria = readCriteria(criteriaRaw);
  const read = readVerdicts(criteria, note);
  const missing = read.filter((r) => r.verdict === null).map((r) => r.criterion);
  // BOS-2942: a verdict Boss Man only guessed from words ("Criterion 4 passed. Two red main runs ... ticket" read as fail)
  // is not a verdict: each criterion needs its own stated number, and a stated pass that other sentences read as a fail is refused, never defaulted.
  const numbered = readNumberedVerdicts(criteria.length, note);
  const unstated = criteria.flatMap((_, i) => (numbered[i] === null && !missing.includes(read[i]!.criterion) ? [read[i]!.criterion] : []));
  const clash = criteria.flatMap((_, i) => (numbered[i] === "pass" && read[i]!.verdict === "fail" ? [read[i]!.criterion] : []));
  if (criteria.length && !missing.length && !unstated.length && !clash.length) return null;
  const form = criteria.length ? criteria.map((_, i) => `${i + 1} pass: <what you saw>`).join("; ") : "1 pass: <what you saw>";
  const q = (l: string[]) => l.map((m) => `"${m}"`).join(", ");
  const what = criteria.length
    ? [
        missing.length ? `Not reported: ${q(missing)}.` : "",
        unstated.length ? `Only guessed from other words, with no "N pass" or "N fail": ${q(unstated)}.` : "",
        clash.length ? `Stated pass, but another sentence of the summary reads as a fail for: ${q(clash)}. Reword that sentence so it does not repeat the criterion's words with a fail word (red, failed, broken).` : "",
      ].filter(Boolean).join(" ")
    : "This ticket has no criteria of its own, so there is nothing to read a result from: add them with update_ticket.";
  return `This ticket is the check for criterion ${checksCriterion} of another ticket. Boss Man copies its result there only from a numbered pass or fail for each of this ticket's own criteria, and closing it now would record nothing. ${what} Write the summary in this form, in criteria order: "${form}" (use "N fail: <why>" for a fail). A bare "Pass: …" is not read. To close it with no result, use outcome cancelled.`;
}

/** BOS-2417: a parent's check tickets still open, with the parent criterion each settles (1-based) and its watch. */
export type OpenCheck = { id: string; number: number | null; criterion: number; assigneeAgentId: string | null; watchingFor: string | null; watchTrigger: string | null };

/**
 * BOS-2417: the open check tickets that let a merged parent close with their criteria still unreported. Empty when the
 * parent hasn't merged: a tie only lets live work close, never work still in review.
 */
export async function closableChecks(db: Db, parentId: string): Promise<OpenCheck[]> {
  const [p] = await db.select({ mergeCommit: tickets.mergeCommit, noCode: tickets.noCode, mergedAt: tickets.mergedAt }).from(tickets).where(eq(tickets.id, parentId));
  if (!hasLanded(p)) return [];
  const ties = await openTies(db, parentId);
  if (!ties.length) return [];
  const rows = await db
    .select({ id: tickets.id, number: tickets.number, assigneeAgentId: tickets.assigneeAgentId, watchingFor: tickets.watchingFor, watchTrigger: tickets.watchTrigger })
    .from(tickets)
    .where(inArray(tickets.id, [...new Set(ties.map((t) => t.checkId))]));
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ties.flatMap((t) => (byId.has(t.checkId) ? [{ ...byId.get(t.checkId)!, criterion: t.criterion }] : []));
}

/** BOS-2417: 0-based indexes of the after-merge criteria an open check ticket settles. */
export function tiedCriteria(criteriaRaw: unknown, open: readonly OpenCheck[]): Set<number> {
  const criteria = readCriteria(criteriaRaw);
  return new Set(open.map((o) => o.criterion - 1).filter((i) => criteria[i] && isAfterMerge(criteria[i]!)));
}

/**
 * BOS-2599 (cock-ups G1, the BOS-2069 path): the done gate reads a criterion as an after-merge check when the criterion
 * itself says so, or when a check ticket is tied to it. On a ticket with no criteria that is never, so the trap those
 * clauses guard against can't apply: the work exists only once a branch has changed the repo. On a merged ticket, and on
 * one whose branch has changes waiting to merge, every not-reported criterion is still held. On a ticket with no branch
 * and no changes of its own (BOS-2069: no criteria at all; BOS-2073: no criteria and no branch) every criterion is held:
 * no live check can have been made, so closing it records nothing and the follow-up for it carries the criterion.
 */
export async function holdableUnreported(db: Db, ticket: { id: string; mergeCommit: string | null; noCode?: boolean | null; mergedAt?: Date | null; criteria: unknown; note: string | null | undefined }, hasOwnChanges: boolean): Promise<boolean> {
  if (hasLanded(ticket) || hasOwnChanges) return false;
  const rows = await db
    .select({ id: tickets.id })
    .from(tickets)
    .where(and(or(eq(tickets.checksTicketId, ticket.id), and(eq(tickets.id, ticket.id), isNotNull(tickets.checksCriterion))), ne(tickets.systemState, "done"), isNotNull(tickets.checksCriterion)))
    .limit(1);
  if (!rows.length && (await openTies(db, ticket.id)).length) return false;
  return rows.length === 0 && readVerdicts(readCriteria(ticket.criteria), ticket.note).some((r) => r.verdict === null);
}

/** BOS-2417: the done gate's "not reported" list, leaving out the criteria tied to an open check ticket. */
export function unreportedUntied(criteriaRaw: unknown, note: string | null | undefined, tied: ReadonlySet<number>): string[] {
  const criteria = readCriteria(criteriaRaw);
  return readVerdicts(criteria, note)
    .filter((r, i) => isAfterMerge(criteria[i]!) && r.verdict === null && !tied.has(i))
    .map((r) => r.criterion);
}

/**
 * BOS-2417: the closing parent's watch goes to its open check tickets, so an event (gate_ci_failed...) wakes whoever
 * still does the check instead of the finished ticket's assignee. A check ticket that already watches keeps its own.
 * The parent's trigger is cleared (it is done, so it would wake nobody anyway); its watchingFor stays as history.
 * Returns the check tickets that took the watch.
 */
export async function moveWatchToChecks(db: Db, parentId: string, open: readonly OpenCheck[]): Promise<OpenCheck[]> {
  const [p] = await db.select({ watchingFor: tickets.watchingFor, watchUntil: tickets.watchUntil, watchTrigger: tickets.watchTrigger, watchOutside: tickets.watchOutside }).from(tickets).where(eq(tickets.id, parentId));
  if (!p?.watchingFor && !p?.watchTrigger) return [];
  const took = open.filter((o) => !o.watchingFor && !o.watchTrigger);
  for (const o of took) {
    await db.update(tickets).set({ watchingFor: p.watchingFor, watchUntil: p.watchUntil, watchTrigger: p.watchTrigger, watchOutside: p.watchOutside }).where(eq(tickets.id, o.id));
    // BOS-3707: the parent's daily re-read ends with the parent, so an outside watch is booked again on the check.
    if (p.watchOutside && o.assigneeAgentId) {
      await db
        .update(tickets)
        .set({ monitorAt: new Date(Date.now() + 24 * 60 * 60 * 1000), monitorNote: `${DAILY_WATCH_NOTE}${p.watchingFor}`, monitorOutside: p.watchOutside, monitorMax: WATCH_DAILY_CHECKS, monitorAttempts: 0 })
        .where(and(eq(tickets.id, o.id), isNull(tickets.monitorAt)));
    }
  }
  if (took.length) await db.update(tickets).set({ watchTrigger: null }).where(eq(tickets.id, parentId));
  return took;
}

/** The note can hold 4000 characters: the old note gives way from the front, so the new line is never cut. */
const NOTE_MAX = 4000;
export const appendLine = (note: string | null, line: string): string => {
  const old = (note ?? "").trim();
  if (!old) return line.slice(0, NOTE_MAX);
  const room = NOTE_MAX - line.length - 2;
  return `${room > 0 ? old.slice(Math.max(0, old.length - room)) : ""}. ${line}`.slice(-NOTE_MAX);
};

/**
 * After a ticket is done: when it checks a criterion of another ticket, write the result there and say whom to wake.
 * Once per close: keyed on the check ticket's close time, so a second done hook for the same move writes nothing,
 * while a ticket reopened and closed again reports again. Returns null when there is nothing to tell.
 * BOS-2855: criteria folded in for another build (appended) are left out of this verdict; reportFoldedChecks sends those.
 */
export async function reportCheckTicket(db: Db, ticketId: string, now: Date = new Date()): Promise<{ agentId: string; ticketId: string; note: string } | null> {
  const c = await closedCheck(db, ticketId);
  if (!c?.t.checksTicketId || !c.t.checksCriterion) return null;
  const appended = new Set((await db.select({ own: checkTicketLinks.ownCriterion }).from(checkTicketLinks).where(and(eq(checkTicketLinks.checkTicketId, ticketId), eq(checkTicketLinks.appended, true)))).map((l) => l.own - 1));
  const watchEndClosed = c.t.outcome === "cancelled" && (await closedByWatchEnd(db, ticketId));
  const verdict = checkTicketVerdict({ ...c.t, watchEndClosed }, (i) => !appended.has(i));
  return reportOne(db, c, { parentId: c.t.checksTicketId, n: c.t.checksCriterion, verdict, key: `check-reported:${c.t.id}:${c.t.stateChangedAt.toISOString()}` }, now);
}

/** BOS-2855: after a check ticket is done, each folded build's criterion gets the verdict of the check's own criterion for it. */
export async function reportFoldedChecks(db: Db, ticketId: string, now: Date = new Date()): Promise<{ agentId: string; ticketId: string; note: string }[]> {
  const c = await closedCheck(db, ticketId);
  if (!c) return [];
  const links = await db.select().from(checkTicketLinks).where(eq(checkTicketLinks.checkTicketId, ticketId)).orderBy(asc(checkTicketLinks.createdAt));
  const out: { agentId: string; ticketId: string; note: string }[] = [];
  const watchEndClosed = c.t.outcome === "cancelled" && (await closedByWatchEnd(db, ticketId));
  for (const l of links) {
    const verdict = checkTicketVerdict({ ...c.t, watchEndClosed }, (i) => i === l.ownCriterion - 1);
    // Keyed per build criterion as well, since two criteria of one build can be folded into the same check.
    const wake = await reportOne(db, c, { parentId: l.ticketId, n: l.criterion, verdict, key: `check-reported:${c.t.id}:${c.t.stateChangedAt.toISOString()}:${l.criterion}` }, now);
    if (wake) out.push(wake);
  }
  return out;
}

async function closedCheck(db: Db, ticketId: string) {
  const [c] = await db.select({ t: tickets, prefix: companies.ticketPrefix }).from(tickets).innerJoin(companies, eq(companies.id, tickets.companyId)).where(eq(tickets.id, ticketId));
  return c && c.t.systemState === "done" ? c : null;
}

async function reportOne(db: Db, c: { t: typeof tickets.$inferSelect; prefix: string | null }, x: { parentId: string; n: number; verdict: "pass" | "fail" | null; key: string }, now: Date): Promise<{ agentId: string; ticketId: string; note: string } | null> {
  const check = c.t;
  const [parent] = await db.select().from(tickets).where(and(eq(tickets.id, x.parentId), eq(tickets.companyId, check.companyId)));
  if (!parent) return null;
  const key = x.key;
  const [told] = await db.select({ id: activity.id }).from(activity).where(and(eq(activity.ticketId, parent.id), eq(activity.kind, "after_merge_check"), sql`${activity.detail}->>'key' = ${key}`)).limit(1);
  if (told) return null;

  const ref = ticketRef(c.prefix, check.number) ?? check.id.slice(0, 8);
  const criteria = readCriteria(parent.acceptanceCriteria);
  const n = x.n;
  const criterion = criteria[n - 1];
  const verdict = x.verdict;
  const named = `${ref} "${check.title}"`;
  let note: string;
  let summary: string;
  if (!criterion || !isAfterMerge(criterion)) {
    // The parent's criteria were changed after the split: nothing safe to write, so the assignee decides.
    summary = `${ref} closed, but criterion ${n} is no longer an after-merge check on this ticket, so nothing was recorded.`;
    note = `${named}, the check for criterion ${n} of this ticket, is done. This ticket's criteria have changed since, so criterion ${n} is no longer the after-merge check it was split out for and Boss Man recorded nothing. Read ${ref} and report the criterion it covers yourself.`;
  } else if (!verdict) {
    summary = `${ref} closed without a pass or fail${check.outcome === "cancelled" ? " (cancelled)" : ""}, so criterion ${n} is still not reported.`;
    note = `${named}, the check for criterion ${n} of this ticket ("${criterionText(criterion)}"), was ${check.outcome === "cancelled" ? "cancelled" : "closed without a pass or fail on its own criteria"}, so Boss Man recorded nothing. Criterion ${n} is still not reported: read ${ref}, then report it or split out a new check.`;
  } else {
    // BOS-2863: an event check that ended unobserved says so on the build's criterion (a pass, not a fail).
    const unobserved = verdict === "pass" && (check.stateNote ?? "").includes(EVENT_WATCH_NOT_OBSERVED);
    const line = `${checkTicketLine(ref, n, verdict, criterionText(criterion), check.title)}${unobserved ? ` — ${EVENT_WATCH_NOT_OBSERVED}` : ""}`;
    const nextNote = appendLine(parent.stateNote, line);
    await db.update(tickets).set({ stateNote: nextNote, stateNoteAt: now }).where(eq(tickets.id, parent.id));
    const left = hasLanded(parent) ? unreportedAfterMerge(criteria, nextNote) : null;
    summary = `${ref} reported criterion ${n}: ${verdict}. Recorded on the state note.`;
    const status =
      left === null
        ? "This ticket hasn't merged yet, so it still goes through review and merge as usual."
        : left.length
          ? `Still not reported: ${left.map((t) => `"${t}"`).join(", ")}.`
          : `Every criterion on this ticket is now reported: you can close it now (set_ticket_state done).${verdict === "fail" ? " Criterion " + n + " failed, so closing it opens the follow-up for the failed check." : ""}`;
    note = `${named}, the check for criterion ${n} of this ticket ("${criterionText(criterion)}"), is done and reported ${verdict}. Boss Man wrote "${n} ${verdict}" on this ticket's state note, naming ${ref}. ${status}`;
  }
  await record(db, { companyId: parent.companyId, ticketId: parent.id, kind: "after_merge_check", summary, detail: { key, checkTicketId: check.id, criterion: n, verdict }, at: now });
  // BOS-2417: a parent closed at go-live with this check left open. A pass only needs recording, so nobody is woken
  // for a run with nothing to do; anything else (a fail, no result, a changed criterion) wakes the CEO, since the
  // parent's assignee has moved on and Boss Man can't open the failed check's follow-up on a ticket already closed.
  if (parent.systemState === "done") {
    if (verdict === "pass" && criterion && isAfterMerge(criterion)) return null;
    const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, parent.companyId), eq(agents.role, "ceo")));
    if (!ceo) return null;
    const parentRef = ticketRef(c.prefix, parent.number) ?? parent.id.slice(0, 8);
    const what =
      verdict === "fail" && criterion && isAfterMerge(criterion)
        ? `reported fail on criterion ${n} ("${criterionText(criterion)}"). Boss Man wrote "${n} fail" on ${parentRef}'s state note. Open the follow-up for the failed check (create_ticket, naming ${parentRef}) and assign it.`
        : `closed without a result Boss Man could record for criterion ${n}: ${summary} Decide whether the check still needs doing, and if so open a ticket for it.`;
    return { agentId: ceo.id, ticketId: parent.id, note: `${named}, the check left open when ${parentRef} "${parent.title}" was closed at go-live, ${what}` };
  }
  return parent.assigneeAgentId ? { agentId: parent.assigneeAgentId, ticketId: parent.id, note } : null;
}
