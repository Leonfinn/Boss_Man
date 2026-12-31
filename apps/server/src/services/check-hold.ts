// "Being checked" (BOS-1906, BOS-1905 option 1): a ticket an agent handed in with no passing quick check waits in review with
// `check_hold_at` set, no review round open and no reviewer woken. When its check ends this settles it:
//  - passed: the mark is cleared and the reviews open (the same step as a plain move to review), with no agent run in between;
//  - failed, stuck or cancelled: the ticket goes back to In progress and its agent is woken with the failing step. The reviewers'
//    earlier records are not touched (no round was open, and a bounce from the hold never resets one). BOS-4062: when the agent
//    already holds its limit of in-progress tickets it goes to Ready instead, and the idle-slot sweep wakes the agent once there is room.
// It runs when a check job ends and again from a sweep, so a restart between a job's end and this step loses nothing.
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { fullLogPointer, missingVerdicts, readCriteria, squeezeFailures } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, agents, checkJobs, runs, tickets, workflowColumns } from "../db/schema.js";
import { record } from "./activity.js";
import { checkQueue, type CheckJob } from "./check-queue.js";
import { isPlanApprovalError, moveTicket, notePlanMoveRefused, planMoveRefusedIds } from "./ticket-moves.js";
import { systemMoveTicket } from "./ticket-transition.js";
import { agentLimitHold } from "./agent-wip.js";
import { holdInReady } from "./ready-hold-send-back.js";
import { sendBackDetail } from "./boss-man-moves.js";
import { tellOnce } from "./tell-once.js";
import type { PreflightHoldState } from "./ci-preflight.js";
import { logSignature } from "./known-failure-signature.js";
import { matchKnownFailure, seenBeforeLine } from "./known-failures.js";
import { openChangeRequestsOnHead } from "./review-change-requests.js";
import { checkTimedOutForSlot, SLOT_RETRY_ATTEMPTS } from "./check-slot-wait.js";

/**
 * BOS-3150: at most this many branch heads are read per standing-sweep pass. Each is a runner request; on 30 Nov 13 tickets
 * with live checks, each read as a fetch and a full diff, ran the sweep step past its 20 s limit. The rest wait a minute.
 */
export const SWEEP_HEADS_MAX = 10;

export type CheckHoldDeps = {
  /** Opens the review round for a ticket that was held (requests the reviews its tier needs and wakes the reviewers). */
  openReviews: (ticketId: string) => Promise<unknown>;
  /** Wakes the ticket's agent with the failing step. */
  wake: (agentId: string, input: { ticketId: string; reason: string; note: string; priority?: number }) => Promise<unknown>;
  now?: () => Date;
  /** Where a wake that did not get through is logged (BOS-2632). */
  log?: (message: string) => void;
  /** The head commit of a ticket's branch (null when it can't be read). Without it the standing sweep (BOS-2114) does nothing and a pass is released as before. */
  branchHead?: (ticketId: string) => Promise<string | null>;
  /**
   * BOS-2303: starts the merge of a ticket approved while its quick check ran (Boss Man's hold, review-holds releaseReadyHolds).
   * The merge itself then sends it back if the check failed. Without it the release sweep does the same a little later.
   */
  releaseHolds?: (ticketId: string) => Promise<unknown>;
  /** BOS-2880: where GitHub's CI before review stands for the checked commit (ci-preflight holdState). Without it the hold waits on the quick check alone. */
  ci?: (ticketId: string, head: string) => Promise<PreflightHoldState>;
  /** BOS-3247: a quick check of a held ticket failed (records its failure key for the stuck-work ledger; may raise the shared fault). Without it nothing is recorded. */
  checkFailed?: (ticketId: string, job: CheckJob) => Promise<unknown>;
  /**
   * BOS-3567 rule C (main-rot.ts mainFaultFor): whether a failed quick check is main's fault. "red" or "rerun": the ticket stays
   * held (not sent back); "again": its quick check was queued again at its old place; null: its own failure, sent back.
   */
  mainFault?: (ticketId: string, job: CheckJob) => Promise<"red" | "rerun" | "again" | null>;
};

export function checkHoldService(db: Db, deps: CheckHoldDeps) {
  const queue = checkQueue(db);
  const now = () => deps.now?.() ?? new Date();

  async function release(ticketId: string, job: CheckJob): Promise<boolean> {
    // One guarded UPDATE: a ticket settled by an earlier call, or moved out of review meanwhile, is left alone.
    const [t] = await db.update(tickets).set({ checkHoldAt: null }).where(and(eq(tickets.id, ticketId), eq(tickets.systemState, "review"), isNotNull(tickets.checkHoldAt))).returning();
    if (!t) return false;
    // BOS-3954: a pass whose squeeze reported a FAILED changed test still opens the reviews, and the report says so on the
    // ticket: the finding is a must-fix before approval, and the review tool shows it to each reviewer.
    const squeezed = squeezeFailures(job.logTail ?? "");
    const finding = squeezed.length ? ` Its squeeze reported ${squeezed.length} changed test file(s) that failed on a slow, busy CPU (a must-fix before approval): ${squeezed.join(", ")}.` : "";
    await record(db, { companyId: t.companyId, ticketId, kind: "check_passed_review_opened", summary: `The quick check of ${job.commit.slice(0, 8)} passed, so the reviews opened.${finding}` });
    await Promise.resolve(deps.openReviews(ticketId)).catch(() => undefined);
    return true;
  }

  /**
   * BOS-4062: a failed check sends the ticket back to its agent. In progress means work being done now, so when the agent already
   * holds its limit of in-progress tickets the ticket goes to Ready instead, held (`wip_held_at`) with the failing step in its note;
   * the idle-slot sweep wakes the agent once the limit has room (it carries the step), and nothing is woken here. With room, or for an
   * urgent ticket, it goes to In progress as before. `held` tells the caller whether to wake now.
   */
  async function sendBackFromHold(ticketId: string, why: string, inProgressNote: string): Promise<{ ticket: typeof tickets.$inferSelect; held: boolean } | null> {
    const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    const hold = t && t.systemState === "review" ? await agentLimitHold(db, t) : null;
    if (!hold) {
      const moved = await systemMoveTicket(db, { ticketId, from: ["review"], to: "in_progress", reason: `Boss Man: ${why.slice(0, 200)}`, detail: sendBackDetail(why.slice(0, 200)), now: now(), stateNote: inProgressNote.slice(0, 480) });
      return moved ? { ticket: moved, held: false } : null;
    }
    const ticket = await holdInReady(db, ticketId, why, hold, now());
    return ticket ? { ticket, held: true } : null;
  }

  async function bounce(ticketId: string, job: CheckJob | null): Promise<boolean> {
    const why = !job ? "Its quick check is gone (cancelled or never ran)." : job.state === "failed" ? `The quick check of ${job.commit.slice(0, 8)} failed: ${job.reason ?? ""}` : `The quick check of ${job.commit.slice(0, 8)} did not finish (${job.state}): ${job.reason ?? "no reason recorded"}`;
    const sent = await sendBackFromHold(ticketId, why, `The quick check did not pass, so it went back to In progress: ${why}`);
    if (!sent) return false;
    const { ticket: moved, held } = sent;
    // BOS-3247: a failed quick check is one more finding of its line for the stuck-work ledger (the same failure on several
    // tickets raises one fault). It is recorded as evidence only: this bounce sends the ticket back and wakes its author, so it
    // raises no fault itself (only the merge gate holds a ticket on a fault; app.ts passes judge: false).
    if (job?.state === "failed" && deps.checkFailed) await Promise.resolve(deps.checkFailed(ticketId, job)).catch((err: Error) => deps.log?.(`check hold: recording the failure of ${ticketId} failed: ${err.message}`));
    // BOS-4062: a ticket held in Ready wakes nobody now (the agent has no room to start it); readySlots wakes the agent when there is, with this note.
    if (moved.assigneeAgentId && !held) {
      const kept = job?.state === "failed" ? await queue.logChars(job.id).catch(() => null) : null;
      const tail = (job?.logTail ? `\n\nEnd of the log:\n${job.logTail.slice(-1500)}` : "") + (kept && job ? `\n\n${fullLogPointer(job.id, ticketId, kept)}` : "");
      // BOS-3671: a failure whose cause was found before says so in one line; with no record the note is as before.
      const known = job?.state === "failed" ? await matchKnownFailure(db, moved.companyId, logSignature(job.logTail ?? ""), now()) : null;
      const seen = known ? `\n\n${seenBeforeLine(known)}` : "";
      // BOS-2632: a failed wake is logged, not retried here: the ticket is already In progress with the failing step in its
      // state note, so the missed-work sweep wakes its agent if nothing else does.
      const agentId = moved.assigneeAgentId;
      await tellOnce(
        `check hold bounce ${ticketId}`,
        async () =>
          deps.wake(agentId, {
            ticketId,
            reason: "check_result",
            priority: 2,
            note: `You handed this ticket in, and Boss Man ran its quick check. ${why}\n\nIt is back in In progress and no reviewer was woken. Fix it, commit, and move it to review again.${seen}${tail}`,
          }),
        deps.log,
      );
    }
    return true;
  }

  /** Settle one held ticket from its newest quick check. Returns what happened. */
  async function settle(ticketId: string): Promise<"released" | "bounced" | "waiting" | "none"> {
    const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
    if (!t || t.systemState !== "review" || !t.checkHoldAt) return "none";
    const jobs = await db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.kind, "pre_review"))).orderBy(desc(checkJobs.queuedAt), desc(checkJobs.endedAt)).limit(10); // BOS-3567: a check run again after main's fault keeps the failed one's queue time; the later end is the answer
    if (jobs.some((j) => j.state === "queued" || j.state === "running")) return "waiting";
    const last = jobs[0] ?? null;
    if (last?.state === "passed") {
      // BOS-1906 note: a pass for a commit other than the branch head covers code that has since changed; it opens no reviews.
      const head = deps.branchHead ? await deps.branchHead(ticketId).catch(() => null) : null;
      if (head && head !== last.commit) return (await bounceStale(ticketId, last, head)) ? "bounced" : "none";
      // BOS-2880: a branch that changes CI or image files also waits for GitHub's CI before review, which starts after the quick check.
      const ci = deps.ci ? await deps.ci(ticketId, last.commit).catch(() => ({ state: "none" }) as PreflightHoldState) : ({ state: "none" } as PreflightHoldState);
      // BOS-4231: GitHub's run could not start for a reason no branch caused (a refused push, an open merge-check fix). The quick
      // check's pass stands and the ticket stays held; ci-preflight starts the run by itself once the hold clears.
      if (ci.state === "waiting" || ci.state === "deferred") return "waiting";
      if (ci.state === "failed") return (await bounceCi(ticketId, last, ci.detail)) ? "bounced" : "none";
      return (await release(ticketId, last)) ? "released" : "none";
    }
    // BOS-4902: the check only timed out waiting for a check slot and never ran. Boss Man queued it again by itself
    // (check-dispatcher.ts); once the tries are used up the ticket stays in review and the CEO is told, never the author.
    if (last?.state === "failed" && checkTimedOutForSlot({ exitCode: last.exitCode, output: last.logTail ?? "" })) {
      await keepForSlotTimeout(ticketId, t, last);
      return "waiting";
    }
    // BOS-3567: the failure is recorded first (once per job), so a second ticket failing the same untouched test has already
    // asked for the re-run on main when its own fault is judged; a failure that is main's keeps the ticket where it is.
    if (last?.state === "failed" && deps.mainFault) {
      if (deps.checkFailed) await Promise.resolve(deps.checkFailed(ticketId, last)).catch((err: Error) => deps.log?.(`check hold: recording the failure of ${ticketId} failed: ${err.message}`));
      const fault = await deps.mainFault(ticketId, last).catch((err: Error) => (deps.log?.(`check hold: judging main's fault for ${ticketId} failed: ${err.message}`), null));
      if (fault) return "waiting";
    }
    return (await bounce(ticketId, last)) ? "bounced" : "none";
  }

  /** BOS-2880: GitHub's CI before review failed on the held commit: back to In progress with the failing jobs, the agent woken once. */
  async function bounceCi(ticketId: string, job: CheckJob, detail: string): Promise<boolean> {
    const why = `The quick check of ${job.commit.slice(0, 8)} passed, but GitHub's CI jobs before review did not: ${detail}`;
    const sent = await sendBackFromHold(ticketId, why, `GitHub's CI did not pass, so it went back to In progress: ${detail}`);
    if (!sent) return false;
    const agentId = sent.ticket.assigneeAgentId;
    if (agentId && !sent.held) {
      await tellOnce(
        `check hold ci bounce ${ticketId}`,
        async () => deps.wake(agentId, { ticketId, reason: "check_result", priority: 2, note: `You handed this ticket in, and Boss Man ran GitHub's CI jobs on it after the quick check. ${why}\n\nIt is back in In progress and no reviewer was woken. Fix it, commit, and move it to review again.` }),
        deps.log,
      );
    }
    return true;
  }

  /**
   * BOS-4902: a held ticket's quick check gave up waiting for a slot after its tries. It never ran, so the ticket is
   * not sent back to its author: it stays in review, and the CEO is told once, plainly, that the check never ran.
   */
  async function keepForSlotTimeout(ticketId: string, t: typeof tickets.$inferSelect, job: CheckJob): Promise<void> {
    const [had] = await db
      .select({ id: activity.id })
      .from(activity)
      .where(and(eq(activity.ticketId, ticketId), eq(activity.kind, "quick_check_slot_timeout"), sql`${activity.detail}->>'jobId' = ${job.id}`))
      .limit(1);
    if (had) return;
    const message = `The quick check of ticket "${t.title}" (${job.commit.slice(0, 8)}) never ran: it waited for a check slot and gave up after ${SLOT_RETRY_ATTEMPTS} tries, so nothing in the code was tested or failed. The ticket stays in Review as Being checked; no reviewer was woken and its author was not sent back. Ask the author to request the check again once the check line has room, or move the ticket back to In progress with set_ticket_state if it should be worked on again.`;
    const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, t.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
    if (ceo) {
      const told = await tellOnce(`check hold slot timeout ${job.id}`, async () => deps.wake(ceo.id, { ticketId, reason: "decision", priority: 2, note: message }), deps.log);
      if (told === null) return; // BOS-2632: not recorded as told, so the next sweep tries the CEO wake again.
    }
    await record(db, {
      companyId: t.companyId,
      ticketId,
      kind: "quick_check_slot_timeout",
      summary: `Its quick check never ran: it waited for a check slot and gave up after ${SLOT_RETRY_ATTEMPTS} tries. It was not sent back to the author; the ticket stays in review and the CEO was told.`,
      detail: { jobId: job.id, tries: SLOT_RETRY_ATTEMPTS },
    });
  }

  /** Back to In progress, no wake: the agent's own run is what changed the branch (or nobody is working on it and the next wake finds the note). */
  async function bounceStale(ticketId: string, job: CheckJob, head: string): Promise<boolean> {
    const why = `The quick check of ${job.commit.slice(0, 8)} passed, but the branch is now at ${head.slice(0, 8)}, which no check covers. Move it to review again to check the new code.`;
    return !!(await systemMoveTicket(db, { ticketId, from: ["review"], to: "in_progress", reason: `Boss Man: ${why.slice(0, 200)}`, detail: sendBackDetail(why.slice(0, 200)), now: now(), stateNote: why.slice(0, 480) }));
  }

  /** Tickets whose agent has a live run on them (BOS-2114). */
  async function withOwnRun(rows: Array<{ id: string; assigneeAgentId: string | null }>): Promise<Set<string>> {
    if (!rows.length) return new Set();
    const live = await db.select({ ticketId: runs.ticketId, agentId: runs.agentId }).from(runs).where(and(inArray(runs.ticketId, rows.map((r) => r.id)), isNull(runs.endedAt)));
    return new Set(live.filter((r) => rows.some((t) => t.id === r.ticketId && t.assigneeAgentId === r.agentId)).map((r) => r.ticketId as string));
  }

  /**
   * BOS-2114: a standing version of the one-off migration. An In progress ticket whose quick check of the branch head is queued or running,
   * with no run of its own, only waits for that check: it moves into "Being checked" as a hand-in would. A held ticket whose agent has
   * started a run again and moved the branch past the checked commit goes back to In progress.
   */
  async function sweepProgress(): Promise<{ held: number; returned: number }> {
    const out = { held: 0, returned: 0 };
    if (!deps.branchHead) return out;
    // Oldest live check first, so the cap below serves the longest waits first.
    const live = await db.select({ ticketId: checkJobs.ticketId }).from(checkJobs).where(and(eq(checkJobs.kind, "pre_review"), inArray(checkJobs.state, ["queued", "running"]))).orderBy(asc(checkJobs.queuedAt));
    if (!live.length) return out;
    const order = [...new Set(live.map((l) => l.ticketId))];
    const found = await db.select().from(tickets).where(and(inArray(tickets.id, order), inArray(tickets.systemState, ["in_progress", "review"]), isNull(tickets.mergedAt), eq(tickets.noCode, false)));
    const own = await withOwnRun(found);
    // BOS-4900: skip unapproved plan-first tickets Boss Man already noted and woke the assignee about, so sweeps don't repeat.
    const refused = await planMoveRefusedIds(db, found.filter((t) => t.planFirst && !t.planApprovedAt).map((t) => t.id));
    // BOS-3150: everything that can be told from the database is told before any branch head is read (a runner request per
    // ticket): only an In progress ticket that could move in (no run of its own, every before-merge criterion reported) or a
    // held one whose agent runs again needs its head, and at most SWEEP_HEADS_MAX of them per pass.
    // A request_check made mid-work queues the same job as one on finished work. Only a ticket whose agent has reported every
    // before-merge criterion is taken to be finished; any other stays In progress, so the reviews never open on unfinished code.
    const finished = (t: (typeof found)[number]) => missingVerdicts(readCriteria(t.acceptanceCriteria), t.stateNote, "before").length === 0;
    const candidate = (t: (typeof found)[number]) =>
      (t.systemState === "in_progress" && !own.has(t.id) && finished(t) && !(t.planFirst && !t.planApprovedAt && refused.has(t.id))) ||
      (t.systemState === "review" && !!t.checkHoldAt && own.has(t.id));
    const byId = new Map(found.map((t) => [t.id, t]));
    const rows = order.map((id) => byId.get(id)).filter((t): t is (typeof found)[number] => !!t && candidate(t)).slice(0, SWEEP_HEADS_MAX);
    for (const t of rows) {
      const head = await deps.branchHead(t.id).catch(() => null);
      if (!head) continue;
      // BOS-4580: an unanswered request for changes on this same head must not be sent back to reviewers by the sweep.
      if ((await openChangeRequestsOnHead(db, t.id, head).catch(() => [])).length) continue;
      const [job] = await db.select().from(checkJobs).where(and(eq(checkJobs.ticketId, t.id), eq(checkJobs.kind, "pre_review"), eq(checkJobs.commit, head), inArray(checkJobs.state, ["queued", "running"]))).limit(1);
      if (t.systemState === "in_progress" && job) {
        // Through moveTicket (BOS-922): no hooks, so no review round opens and no reviewer is woken until the check passes.
        const at = now();
        let moved = false;
        try {
          moved = (await moveTicket(db, t.id, "review", { from: ["in_progress"], expectedVersion: t.version, internal: true, overLimit: true, reviewRound: "keep", note: "Boss Man: only its quick check was left", fields: { checkHoldAt: at }, now: at })).changed;
        } catch (err) {
          if (isPlanApprovalError(err)) await notePlanMoveRefused(db, t, { source: "check_hold", at, wake: deps.wake, log: deps.log });
        }
        if (moved) {
          await record(db, { companyId: t.companyId, ticketId: t.id, kind: "check_hold_swept", summary: `Only its quick check of ${head.slice(0, 8)} was left, so it moved to Being checked.` });
          out.held++;
        }
      } else if (t.systemState === "review" && t.checkHoldAt && own.has(t.id) && !job) {
        // The branch moved past the live check while its agent runs again: it is In progress work once more.
        const why = "Its agent started work on it again and the branch moved past the checked commit.";
        if (await systemMoveTicket(db, { ticketId: t.id, from: ["review"], to: "in_progress", reason: `Boss Man: ${why}`, detail: sendBackDetail(why.slice(0, 200)), now: now(), stateNote: why })) out.returned++;
      }
    }
    return out;
  }

  return {
    settle,
    /** A check job ended: settle its ticket if it is held. */
    onEnded: async (job: CheckJob) => {
      if (job.kind !== "pre_review") return;
      await settle(job.ticketId);
      await Promise.resolve(deps.releaseHolds?.(job.ticketId)).catch(() => undefined);
    },
    /** Every held ticket, for the sweep that catches an end this process never saw (a restart, a crash between the job and here). */
    sweepProgress,
    sweep: async (): Promise<{ released: number; bounced: number }> => {
      const held = await db.select({ id: tickets.id }).from(tickets).where(and(eq(tickets.systemState, "review"), isNotNull(tickets.checkHoldAt)));
      const out = { released: 0, bounced: 0 };
      for (const { id } of held) {
        const r = await settle(id).catch(() => "none" as const);
        if (r === "released") out.released++;
        if (r === "bounced") out.bounced++;
      }
      return out;
    },
  };
}
