// Go-live re-test of the same-files holds (BOS-4470, BOS-4433 section 5). Before the trial merge, a ticket was held before
// review on a shared file name alone; BOS-4465 measured 85 of 121 such holds as merging with no clash. Once a project's
// runner can try a merge ("trial-merge"), this sweep step tries each ticket held today again through the same overlapHold
// every move to review uses:
//  - a real clash: the hold stays, its state note names one ticket and one file, and a clash record is written;
//  - no real clash: the links the hold made are removed (never a link someone chose), one note says so, and the ordinary
//    release runs (releaseIfUnblocked → releaseHeldReview: the reviews open when the branch is unchanged, passed and clean,
//    otherwise the ticket goes to Ready with one wake);
//  - no answer, or a ticket ahead it couldn't read: left as is and tried on the next pass; after 3 such passes the CEO is
//    told once, listing them.
// At most RETEST_RELEASES_PER_PASS releases per pass, oldest hold first, so the wakes spread over several passes. The
// pass's place is kept in a settings row per project (which tickets are settled, how often each failed), so a restart or a
// blue/green swap carries on, and the project is marked done once every held ticket has an answer.
import { and, asc, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { ticketRef } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { companies, runners, settings, ticketDependencies, ticketMessages, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { heldBeforeReviewBy, overlapHold, overlapHoldBlockers } from "./overlap-hold.js";
import { openBlockers, openCardIds } from "./ticket-links.js";
import type { TrialRunners } from "./trial-clash.js";

export const RETEST_RELEASES_PER_PASS = 10;
export const RETEST_FAILS_BEFORE_CEO = 3;
export const RETEST_KEY_PREFIX = "overlap_retest:";

type RetestState = { done: boolean; settled: string[]; fails: Record<string, number>; toldCeo: boolean; released: number; stillHeld: number };
const empty = (): RetestState => ({ done: false, settled: [], fails: {}, toldCeo: false, released: 0, stillHeld: 0 });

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
};

export type RetestTally = { projects: number; tested: number; released: number; stillHeld: number; noAnswer: number };

/** One pass over every project whose runner can try a merge and whose re-test isn't done yet. Never throws per ticket. */
export async function retestOverlapHolds(db: Db, deps: RetestDeps): Promise<RetestTally> {
  const now = deps.now ?? (() => new Date());
  const tally: RetestTally = { projects: 0, tested: 0, released: 0, stillHeld: 0, noAnswer: 0 };
  // Held tickets in Review (BOS-3884's settle step moves the ones an older server parked in Blocked there first), oldest hold first.
  const held = await db
    .select({ id: tickets.id, companyId: tickets.companyId, projectId: tickets.projectId, number: tickets.number, blockedUntil: tickets.blockedUntil })
    .from(tickets)
    .where(and(eq(tickets.systemState, "review"), isNotNull(tickets.reviewHeldAt), isNull(tickets.mergedAt), isNull(tickets.checkHoldAt)))
    .orderBy(asc(tickets.reviewHeldAt));
  // not state: this pass's held tickets grouped by project, built and dropped inside one call.
  const byProject = new Map<string, typeof held>();
  for (const h of held) byProject.set(h.projectId, [...(byProject.get(h.projectId) ?? []), h]);
  let releasedThisPass = 0;
  for (const [projectId, list] of byProject) {
    const companyId = list[0]!.companyId;
    const [r] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, companyId));
    if (!r || !deps.trial.isConnected(r.id) || !deps.trial.can(r.id, "trial-merge")) continue;
    const state = await readState(db, projectId);
    if (state.done) continue;
    tally.projects++;
    const [co] = await db.select({ prefix: companies.ticketPrefix }).from(companies).where(eq(companies.id, companyId));
    const failing: string[] = [];
    let open = 0;
    for (const h of list) {
      if (state.settled.includes(h.id)) continue;
      if (releasedThisPass >= RETEST_RELEASES_PER_PASS) {
        open++;
        continue;
      }
      try {
        const outcome = await retestOne(db, deps, h, co?.prefix ?? null, now());
        tally.tested++;
        if (outcome === "released" || outcome === "free") {
          if (outcome === "released") releasedThisPass++;
          tally.released++;
          state.released++;
          state.settled.push(h.id);
        } else if (outcome === "held") {
          tally.stillHeld++;
          state.stillHeld++;
          state.settled.push(h.id);
        } else if (outcome === "other") {
          state.settled.push(h.id);
        } else {
          tally.noAnswer++;
          open++;
          state.fails[h.id] = (state.fails[h.id] ?? 0) + 1;
          if (state.fails[h.id]! >= RETEST_FAILS_BEFORE_CEO) failing.push(ticketRef(co?.prefix, h.number) ?? h.id);
        }
      } catch {
        open++;
      }
    }
    if (failing.length && !state.toldCeo && deps.tellCeo) {
      state.toldCeo = true;
      await deps
        .tellCeo(companyId, `The trial-merge re-test of today's same-files holds (BOS-4470) got no answer from the runner for ${failing.join(", ")} on ${RETEST_FAILS_BEFORE_CEO} passes. They stay held and are tried again each pass; a branch the runner can't read is the usual cause.`)
        .catch(() => undefined);
    }
    if (!open) state.done = true;
    await writeState(db, projectId, state);
  }
  return tally;
}

type Outcome = "released" | "free" | "held" | "no_answer" | "other";

async function retestOne(db: Db, deps: RetestDeps, h: { id: string; companyId: string; blockedUntil: Date | null }, prefix: string | null, at: Date): Promise<Outcome> {
  const by = await heldBeforeReviewBy(db, h.id);
  if (!by.length) return "other"; // its hold lifted meanwhile: settleHeldBeforeReview releases it
  // BOS-4384: a ticket that also waits on something someone chose (a link, a card, a date) is left alone.
  if ((await openBlockers(db, h.id)).length !== by.length || (await openCardIds(db, h.id)).length) return "other";
  if (h.blockedUntil && h.blockedUntil.getTime() > at.getTime()) return "other";
  const r = await overlapHold(db, h.id, { trial: deps.trial, now: () => at });
  if (r.held) return "held";
  if (r.tested === "unavailable" || (r.unreadable?.length ?? 0) > 0) return "no_answer";
  // Clean, or no approved ticket ahead shares a file any more: the links this hold made (never a chosen one) go.
  const made = await overlapHoldBlockers(db, h.id);
  const names = by.filter((b) => made.has(b.id)).map((b) => ticketRef(prefix, b.number) ?? `"${b.title}"`);
  if (made.size) await db.delete(ticketDependencies).where(and(eq(ticketDependencies.blockedTicketId, h.id), inArray(ticketDependencies.blockerTicketId, [...made])));
  if ((await heldBeforeReviewBy(db, h.id)).length) return "no_answer";
  const text = `No longer held before review: a trial merge found no real clash with ${names.join(", ") || "the approved work ahead"}, which only shares file names with this branch. Boss Man opens the reviews if the branch is unchanged, passed and clean with main; otherwise it is woken to merge main and move to review again.`;
  await db.insert(ticketMessages).values({ companyId: h.companyId, ticketId: h.id, author: "system", text });
  await db.update(tickets).set({ lastActivityAt: at }).where(eq(tickets.id, h.id));
  await record(db, { companyId: h.companyId, ticketId: h.id, kind: "overlap_retest_released", summary: `Same-files hold lifted by the trial-merge re-test: no real clash with ${names.join(", ")}`, detail: { blockerIds: [...made] }, at });
  return (await deps.release(h.id).catch(() => false)) ? "released" : "free";
}
