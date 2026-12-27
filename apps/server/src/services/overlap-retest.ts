// Go-live re-test of the same-files holds (BOS-4470, BOS-4433 section 5). Before the trial merge, a ticket was held before
// review on a shared file name alone; BOS-4465 measured 85 of 121 such holds as merging with no clash. Once a project's
// runner can try a merge ("trial-merge"), this sweep step tries each ticket held today again and gives the answer to the
// same overlapHold every move to review uses:
//  - a real clash: the hold stays, its state note names one ticket and one file, and a clash record is written. An urgent
//    ticket is never held behind one that isn't: the wait is turned round and it is released;
//  - every ticket ahead tested clean: the links the hold made are removed (never a link someone chose), one note says so,
//    and the ordinary release runs (releaseIfUnblocked → releaseHeldReview: the reviews open when the branch is unchanged,
//    passed and clean, otherwise the ticket goes to Ready with one wake);
//  - anything else (no answer, a branch it couldn't read, a database error) lifts nothing: the ticket stays held and is
//    tried on a later pass; after 3 such passes the CEO is told once, with the cause.
//
// A pass is bounded: tickets go to the runner in batches of 5 with one fetch per project, at most RETEST_RELEASES_PER_PASS
// releases and RETEST_TESTS_PER_PASS tests, and TRIAL_STEP_BUDGET_MS of waiting in all (on trials and on releases), under the
// sweep's step limit; a release still running then goes on by itself and isn't started twice (releaseWithin). A runner that
// gives no answer ends that project's pass at once. The place reached is saved after every ticket in a settings row per
// project (who is settled, how often each failed, where to go on), so a restart, a blue/green swap or a pass cut short
// carries on from there. The project is marked done once every held ticket has an answer, the ones parked in Blocked behind
// something else included: they are tried when they reach Review.
import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import { ticketRef, TRIAL_MERGE_BATCH } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, companies, runners, settings, ticketMessages, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { approvedAhead, attributeLegacyHoldLinks, heldBeforeReviewBy, OVERLAP_HOLD_KIND, overlapHold, releaseWithin } from "./overlap-hold.js";
import { RETEST_RELEASED_KIND } from "./overlap-return.js";
import { openBlockers, openCardIds } from "./ticket-links.js";
import { TRIAL_STEP_BUDGET_MS, trialBatch, trialWithin, type TrialAnswer, type TrialRunners } from "./trial-clash.js";

export const RETEST_RELEASES_PER_PASS = 10;
/** Tickets sent to the runner per pass, over all projects: 5 batches, so the repo's other work gets its turn between passes. */
export const RETEST_TESTS_PER_PASS = 25;
export const RETEST_FAILS_BEFORE_CEO = 3;
export const RETEST_KEY_PREFIX = "overlap_retest:";

type Failure = "unreadable" | "error";
type RetestState = {
  done: boolean;
  settled: string[];
  /** Per ticket: how many passes gave no usable answer, and why the last one didn't. */
  fails: Record<string, { n: number; why: Failure }>;
  /** Passes in a row the runner answered nothing at all. */
  silent: number;
  told: { stuck?: boolean; silent?: boolean };
  released: number;
  stillHeld: number;
  /** The last ticket this project's passes got to; the next pass goes on after it and wraps round. */
  after: string | null;
  /** When this project last had a turn (ms), so one project with a hanging runner never keeps the others waiting. */
  askedAt: number;
};
const empty = (): RetestState => ({ done: false, settled: [], fails: {}, silent: 0, told: {}, released: 0, stillHeld: 0, after: null, askedAt: 0 });

async function readState(db: Db, projectId: string): Promise<RetestState> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, RETEST_KEY_PREFIX + projectId));
  return row ? { ...empty(), ...(row.value as Partial<RetestState>) } : empty();
}
async function writeState(db: Db, projectId: string, s: RetestState) {
  await db.insert(settings).values({ key: RETEST_KEY_PREFIX + projectId, value: s }).onConflictDoUpdate({ target: settings.key, set: { value: s } });
}

export type RetestDeps = {
  trial: TrialRunners;
  /** The ordinary release (scheduler.releaseIfUnblocked); true when it moved or released the ticket. */
  release: (ticketId: string) => Promise<boolean>;
  tellCeo?: (companyId: string, note: string) => Promise<unknown>;
  now?: () => Date;
  /** The pass's time for trial merges (tests shorten it). */
  budgetMs?: number;
  /** The clock that time is measured on, in ms (tests pin it, so a slow machine can't end a pass early). */
  clock?: () => number;
  /** The sweep already ran attributeLegacyHoldLinks before its release passes. */
  attributed?: boolean;
};

export type RetestTally = { projects: number; tested: number; released: number; stillHeld: number; noAnswer: number };

/** One pass over every project whose runner can try a merge and whose re-test isn't done yet. Never throws per ticket. */
export async function retestOverlapHolds(db: Db, deps: RetestDeps): Promise<RetestTally> {
  if (!deps.attributed) await attributeLegacyHoldLinks(db);
  const now = deps.now ?? (() => new Date());
  const budgetMs = deps.budgetMs ?? TRIAL_STEP_BUDGET_MS;
  const trial = trialWithin(deps.trial, budgetMs, deps.clock);
  const tally: RetestTally = { projects: 0, tested: 0, released: 0, stillHeld: 0, noAnswer: 0 };
  // Held tickets in Review (BOS-3884's settle step moves the ones an older server parked in Blocked there first), oldest hold first.
  const held = await db
    .select()
    .from(tickets)
    .where(and(eq(tickets.systemState, "review"), isNotNull(tickets.reviewHeldAt), isNull(tickets.mergedAt), isNull(tickets.checkHoldAt)))
    .orderBy(asc(tickets.reviewHeldAt), asc(tickets.id));
  // not state: this pass's held tickets grouped by project, built and dropped inside one call.
  const byProject = new Map<string, typeof held>();
  for (const h of held) byProject.set(h.projectId, [...(byProject.get(h.projectId) ?? []), h]);
  const work: Array<{ projectId: string; list: typeof held; state: RetestState }> = [];
  for (const [projectId, list] of byProject) {
    const [r] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, list[0]!.companyId));
    if (!r || !trial.isConnected(r.id) || !trial.can(r.id, "trial-merge")) continue;
    const state = await readState(db, projectId);
    if (!state.done) work.push({ projectId, list, state });
  }
  work.sort((a, b) => a.state.askedAt - b.state.askedAt);

  let releasedThisPass = 0;
  let testedThisPass = 0;
  // A batch isn't started on the last fifth of the time: a runner given no time to answer would be counted as silent.
  const full = () => releasedThisPass >= RETEST_RELEASES_PER_PASS || testedThisPass >= RETEST_TESTS_PER_PASS || trial.left() < budgetMs / 5;

  for (const { projectId, list, state } of work) {
    if (full()) break;
    tally.projects++;
    const companyId = list[0]!.companyId;
    const [co] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, companyId));
    const prefix = co?.prefix ?? null;
    const save = () => writeState(db, projectId, state);
    state.askedAt = now().getTime();

    // From where the last pass stopped. A ticket that can't be tested now stays open and is looked at again next pass.
    const start = list.findIndex((h) => h.id === state.after) + 1;
    const queue = [...list.slice(start), ...list.slice(0, start)].filter((h) => !state.settled.includes(h.id));
    let fetch = true;
    while (queue.length && !full()) {
      const size = Math.min(TRIAL_MERGE_BATCH, RETEST_RELEASES_PER_PASS - releasedThisPass, RETEST_TESTS_PER_PASS - testedThisPass);
      const batch: Array<{ h: (typeof held)[number]; ahead: string[] }> = [];
      while (queue.length && batch.length < size) {
        const h = queue.shift()!;
        if (await waitsOnMore(db, h, now())) continue;
        const ahead = (await approvedAhead(db, h, now())).map((a) => a.ticketId);
        // Nothing approved ahead any more: releaseLeftOverlapHolds lets it go, with its own note.
        if (ahead.length) batch.push({ h, ahead });
      }
      if (!batch.length) break;
      // Saved before the runner is asked, so a batch that never comes back isn't the first one of every pass.
      state.after = batch[batch.length - 1]!.h.id;
      await save();
      const answers = await trialBatch(db, trial, companyId, projectId, batch.map((b) => ({ ticketId: b.h.id, ahead: b.ahead })), fetch);
      fetch = false;
      testedThisPass += batch.length;
      if (!answers) {
        state.silent++;
        tally.noAnswer += batch.length;
        await save();
        break;
      }
      state.silent = 0;
      for (const { h } of batch) {
        // Not reached in the runner's time: its turn comes round again.
        const answer = answers.find((a) => a.ticketId === h.id);
        if (!answer) continue;
        if (trial.left() <= 0) break;
        state.after = h.id;
        const outcome = await settleOne(db, deps, h, answer, prefix, now(), trial.left()).catch((): Outcome => "error");
        tally.tested++;
        if (outcome === "released") {
          releasedThisPass++;
          tally.released++;
          state.released++;
          state.settled.push(h.id);
        } else if (outcome === "held") {
          tally.stillHeld++;
          state.stillHeld++;
          state.settled.push(h.id);
        } else if (outcome !== "wait") {
          tally.noAnswer++;
          state.fails[h.id] = { n: (state.fails[h.id]?.n ?? 0) + 1, why: outcome };
        }
        await save();
      }
    }

    await tellIfStuck(deps, companyId, prefix, list, state);
    state.done = list.every((h) => state.settled.includes(h.id)) && !(await parkedHolds(db, projectId, state.settled));
    await save();
  }
  return tally;
}

/**
 * True while the project has a held ticket still in Blocked that was never tried (it waits on a second link or a card too).
 * It reaches Review later (settleHeldBeforeReview), so the project isn't done before then.
 */
async function parkedHolds(db: Db, projectId: string, settled: string[]): Promise<boolean> {
  const parked = await db
    .selectDistinct({ id: tickets.id })
    .from(activity)
    .innerJoin(tickets, eq(tickets.id, activity.ticketId))
    .where(and(eq(activity.kind, OVERLAP_HOLD_KIND), eq(tickets.projectId, projectId), eq(tickets.systemState, "blocked"), isNull(tickets.mergedAt), eq(tickets.noCode, false)));
  for (const p of parked) if (!settled.includes(p.id) && (await heldBeforeReviewBy(db, p.id)).length) return true;
  return false;
}

/** BOS-4384: a ticket that also waits on something someone chose (a link, a card, a date) is left alone while it does. */
async function waitsOnMore(db: Db, h: { id: string; blockedUntil: Date | null }, at: Date): Promise<boolean> {
  const by = await heldBeforeReviewBy(db, h.id);
  if (!by.length) return true; // its hold lifted meanwhile: settleHeldBeforeReview releases it
  if (h.blockedUntil && h.blockedUntil.getTime() > at.getTime()) return true;
  return (await openBlockers(db, h.id)).length !== by.length || (await openCardIds(db, h.id)).length > 0;
}

/** "wait": the ticket changed while the runner was asked, or nothing is decided about it yet; neither settled nor a failure. */
type Outcome = "released" | "held" | "wait" | Failure;

async function settleOne(db: Db, deps: RetestDeps, h: typeof tickets.$inferSelect, answer: TrialAnswer, prefix: string | null, at: Date, waitMs: number): Promise<Outcome> {
  if (await waitsOnMore(db, h, at)) return "wait";
  // A ticket approved ahead of it since the runner was asked isn't in the answer: ask again next pass.
  const known = new Set([...answer.clean, ...answer.unreadable, ...answer.clashes.map((c) => c.ticketId)]);
  if ((await approvedAhead(db, h, at)).some((a) => !known.has(a.ticketId))) return "wait";
  // Something ahead couldn't be read and nothing clashes: nothing is known, so nothing changes, not even one link.
  if (answer.unreadable.length && !answer.clashes.length) return "unreadable";
  const by = await heldBeforeReviewBy(db, h.id);
  const r = await overlapHold(db, h.id, { answer, now: () => at, attributed: true });
  if (r.tested === "error") return "error";
  if (r.tested !== "clean" && r.tested !== "clash") return "wait";
  // A real clash with one ticket and no answer about another: held, and tried again for the other.
  if (r.held) return r.unreadable?.length ? "unreadable" : "held";
  if ((await heldBeforeReviewBy(db, h.id)).length) return r.unreadable?.length ? "unreadable" : r.tested === "clash" ? "held" : "wait";
  if (r.tested === "clean" && r.unreadable?.length) return "unreadable";
  // Lifted. A clash that holds nothing is an urgent ticket's: it is never held behind one that isn't (BOS-2968).
  const clashing = new Set(answer.clashes.map((c) => c.ticketId));
  // BOS-4657: or it is urgent, but the ticket ahead already has its merge check under way and lands first.
  const first = r.landsFirst ?? [];
  const named = r.tested === "clean" ? by : r.yielded.length ? by.filter((b) => r.yielded.includes(b.id)) : first.length ? by.filter((b) => first.includes(b.id)) : by.filter((b) => clashing.has(b.id));
  const names = (named.length ? named : by).map((b) => ticketRef(prefix, b.number) ?? `"${b.title}"`).join(", ");
  const lifted =
    r.tested === "clean"
      ? { why: `a trial merge found no real clash with ${names}`, summary: `Same-files hold lifted by the trial-merge re-test: no real clash with ${names}` }
      : r.yielded.length
        ? { why: `a trial merge found a real clash with ${names}, but this ticket is urgent, so it goes first and ${names} now waits for it`, summary: `Same-files hold turned round by the trial-merge re-test: urgent, so it goes before ${names}` }
        : first.length
          ? { why: `this ticket is urgent, so its reviews don't wait; ${names} still lands first, because its merge check is already under way`, summary: `Same-files hold lifted by the trial-merge re-test: urgent, and ${names} lands first with its merge check under way` }
          : { why: `this ticket is urgent, and ${names} is back with its author to fix a clash with main, so it doesn't go first`, summary: `Same-files hold lifted by the trial-merge re-test: urgent, and ${names} is not approved now` };
  const text = `No longer held before review: ${lifted.why}. Boss Man opens the reviews if the branch is unchanged, passed and clean with main; otherwise it is woken to merge main and move to review again.`;
  await db.insert(ticketMessages).values({ companyId: h.companyId, ticketId: h.id, author: "system", text });
  await db.update(tickets).set({ lastActivityAt: at }).where(eq(tickets.id, h.id));
  await record(db, { companyId: h.companyId, ticketId: h.id, kind: RETEST_RELEASED_KIND, summary: lifted.summary, detail: { blockerIds: by.map((b) => b.id), tested: r.tested, why: lifted.why }, at });
  // A release tries the merge with main on the runner, so it may outlast the pass: it then goes on by itself. One that fails
  // leaves the hold's links gone, so the "held before review" sweep step finishes it.
  await releaseWithin(deps.release, h.id, waitMs).catch(() => false);
  return "released";
}

/** The CEO's one note per cause: which tickets stay held, and what is really in the way. */
async function tellIfStuck(deps: RetestDeps, companyId: string, prefix: string | null, list: Array<{ id: string; number: number | null; title: string }>, state: RetestState) {
  if (!deps.tellCeo) return;
  const open = list.filter((h) => !state.settled.includes(h.id));
  const refs = (hs: typeof open) => hs.map((h) => ticketRef(prefix, h.number) ?? `"${h.title}"`).join(", ");
  const say = (note: string) => deps.tellCeo!(companyId, `The trial-merge re-test of today's same-files holds (BOS-4470) ${note} They stay held and are tried again each pass.`).catch(() => undefined);
  if (state.silent >= RETEST_FAILS_BEFORE_CEO && !state.told.silent && open.length) {
    state.told.silent = true;
    await say(`got no answer from the runner on ${RETEST_FAILS_BEFORE_CEO} passes in a row: it didn't reply in time or refused the trial merges. Not tested yet: ${refs(open)}. Check the runner's log.`);
  }
  const stuck = (why: Failure) => refs(open.filter((h) => (state.fails[h.id]?.n ?? 0) >= RETEST_FAILS_BEFORE_CEO && state.fails[h.id]!.why === why));
  const unreadable = stuck("unreadable");
  const failed = stuck("error");
  if ((unreadable || failed) && !state.told.stuck) {
    state.told.stuck = true;
    await say(
      `couldn't settle some tickets on ${RETEST_FAILS_BEFORE_CEO} passes.${unreadable ? ` The runner answered, but couldn't read this ticket's branch or that of a ticket ahead: ${unreadable}.` : ""}${failed ? ` Boss Man's own step failed on the server (its log says why): ${failed}.` : ""}`,
    );
  }
}
