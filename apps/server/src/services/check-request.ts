// An agent asks for a check of its ticket (request_check, DR-003, BOS-316).
// It reads the ticket's committed head and tree from the runner, queues a pre-review job, and says where it stands.
// The agent is woken with the result by the dispatcher (check_result), so it never polls.
import { and, desc, eq } from "drizzle-orm";
import type { WorkspaceDiff } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { checkJobs, projects, runners, tickets } from "../db/schema.js";
import { checkQueue, type CheckScope } from "./check-queue.js";
import { checkPriority } from "./check-gate.js";
import { checkPlace } from "./check-wording.js";
import { record } from "./activity.js";
import { fixFirstOnEnqueue } from "./fix-first.js";
import type { CiPreflight } from "./ci-preflight.js";
import { checkTimedOutForSlot } from "./check-slot-wait.js";

export class CheckRequestError extends Error {}

/** The repo scripts a project with no check of its own falls back to, per scope (Boss Man's own repo has both). */
export const REPO_CHECK_SCRIPT: Record<CheckScope, string> = { quick: "scripts/check-quick.sh", full: "scripts/check-all.sh" };

/**
 * BOS-3262: the command a pre-review check of this ticket runs, or null for none. The project's own check comes first
 * ("Before merging, Boss Man will…", the one the merge gate runs for low and medium work). Without one, the repo's
 * script for the scope when the ticket's branch has it; before this, that script was sent for every repo, and in a
 * repo without it the check failed with 127 and no move to review could pass (apps/runner/test/check-job-no-script.test.ts).
 * `hasFile` says whether the branch has a file: false only when it surely hasn't, so a runner that can't answer keeps
 * the old default rather than skipping a check.
 */
export async function projectCheckCommand(db: Db, scope: CheckScope, projectId: string, hasFile: (path: string) => Promise<boolean>): Promise<string | null> {
  const [p] = await db.select({ verify: projects.verifyCommand }).from(projects).where(eq(projects.id, projectId));
  if (p?.verify?.trim()) return p.verify;
  const script = REPO_CHECK_SCRIPT[scope];
  return (await hasFile(script)) ? script : null;
}

/** BOS-3262: why no quick check ran, as the ticket's state note and the move's reply say it. */
export const NO_CHECK_COMMAND = "No quick check is set for this project, so the move to review ran none. The owner can set one on the Projects page, under \"Before merging, Boss Man will\".";

/** Activity kind of a request_check answered by an existing job (a pass on the same tree, or the ticket's live job). */
export const CHECK_REUSED_KIND = "check_reused";

export type CheckRequestDeps = {
  /** Ask the company's runner for the ticket's diff (workspace.diff). */
  diff: (runnerId: string, projectId: string, ticketId: string) => Promise<WorkspaceDiff>;
  /**
   * The command per scope (BOS-3262): the project's check ("Before merging, Boss Man will…"), else the repo's own
   * scripts/check-quick.sh (check-all.sh for full) when the ticket's branch has it. null: the project has no check, so
   * nothing is queued. Without this dep the job carries no command and the dispatcher's default runs (tests).
   */
  command?: (scope: CheckScope, t: { id: string; projectId: string }, runnerId: string) => Promise<string | null>;
  /** GitHub's CI jobs before review for a branch that changes CI or image files (BOS-1664). */
  preflight?: CiPreflight;
};

/**
 * BOS-1922: the move to review waits for the quick check on the ticket's current head. Refused while the newest
 * pre-review check of that commit failed (a pass of any width on it lifts the hold). A head with no check at all, a
 * no-code ticket, or a runner that can't say what the head is: no hold.
 * BOS-2714 / BOS-3943 (reversing BOS-2714 & BOS-1906's assignee-only condition): a queued or running check is refused only when
 * the move can't be held as "Being checked" (BOS-1906): there is no agent mover, or the ticket is not In progress. Any agent mover
 * (assignee or CEO/manager) on an In progress ticket is held on that same job, which already keeps the reviews closed until it passes.
 * Refusing it left finished work In progress.
 */
export async function quickCheckRefusal(db: Db, ticketId: string, diff: (t: typeof tickets.$inferSelect) => Promise<Pick<WorkspaceDiff, "head">>, mover?: string | null): Promise<string | null> {
  const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
  if (!t || t.noCode) return null;
  const holdable = !!mover && t.systemState === "in_progress";
  let head: string;
  try {
    head = (await diff(t)).head;
  } catch {
    return null;
  }
  if (!head) return null;
  const jobs = await db
    .select({ state: checkJobs.state, requestedBy: checkJobs.requestedBy, exitCode: checkJobs.exitCode, logTail: checkJobs.logTail })
    .from(checkJobs)
    .where(and(eq(checkJobs.ticketId, ticketId), eq(checkJobs.commit, head), eq(checkJobs.kind, "pre_review")))
    .orderBy(desc(checkJobs.queuedAt));
  if (!jobs.length || jobs.some((j) => j.state === "passed")) return null;
  const { state, requestedBy, exitCode, logTail } = jobs[0]!;
  if (state !== "queued" && state !== "running" && state !== "failed") return null;
  // BOS-4902: a check that only gave up waiting for a slot never ran, so there is nothing for the author to fix.
  if (state === "failed" && checkTimedOutForSlot({ exitCode, output: logTail ?? "" })) return null;
  if (state !== "failed" && holdable) return null;
  const why = `the quick check on ${head.slice(0, 8)} hasn't passed yet (${state}).`;
  if (state === "failed") return `${why} Fix what it reports, commit, then move to review again (that queues a new check).`;
  // BOS-3050 (N4b): the dispatcher wakes the job's requester with the result (check-dispatcher.ts ended), nobody else.
  if (mover && requestedBy === mover) return `${why} It wakes you when it finishes; move to review then.`;
  // A job with no requester is a review hold's (holdForReview clears it): its result settles the hold, it books no wake.
  return `${why} Its result ${requestedBy ? "wakes the agent that asked for it" : "goes to the ticket's review hold"}, not you: nothing will wake you, so call schedule_check with waitFor { event: "check_result" } to be woken when it is recorded.`;
}

export function checkRequestService(db: Db, deps: CheckRequestDeps) {
  const queue = checkQueue(db);
  return {
    async request(input: { companyId: string; agentId: string; ticketId: string; scope?: CheckScope; ciNotApplicable?: string }): Promise<string> {
      const scope = input.scope ?? "quick";
      const [t] = await db.select().from(tickets).where(and(eq(tickets.id, input.ticketId), eq(tickets.companyId, input.companyId)));
      if (!t) throw new CheckRequestError("No such ticket.");
      if (t.assigneeAgentId !== input.agentId) throw new CheckRequestError("Only the ticket's assignee can ask for a check.");
      if (t.systemState !== "in_progress" && t.systemState !== "review") throw new CheckRequestError("A check can be asked for while the ticket is in progress or in review.");
      const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, input.companyId));
      if (!runner) throw new CheckRequestError("The company has no runner.");
      let d: WorkspaceDiff;
      try {
        d = await deps.diff(runner.id, t.projectId, t.id);
      } catch (err) {
        throw new CheckRequestError(`Couldn't read the ticket's work from the runner: ${(err as Error).message}`);
      }
      if (!d.tree) throw new CheckRequestError("The runner is too old to say which code the ticket holds. Ask the owner to update the runners.");
      if (d.files.length && !d.commits.length) throw new CheckRequestError("Nothing is committed yet: commit your work first, then ask again. A check runs on a commit.");
      // BOS-1544: the job would fail to start ("invalid reference"); say why now and queue nothing.
      if (d.unsynced) throw new CheckRequestError(`The runner couldn't copy your branch into its shared repo, so a check of it can't start, and nothing was queued (${d.unsynced}). Your code isn't at fault. If the reason says how to fix it, do that and ask again; if it's a runner error, don't requeue: tell the CEO with this message.`);
      // BOS-1664: a branch that changes CI or image files also gets GitHub's own jobs run on it, merged with main.
      const pre = await deps.preflight?.start(t, input.agentId, d, input.ciNotApplicable).catch((err: Error) => `GitHub's CI jobs could not be started (${err.message}); the move to review will say what is still needed.`);
      const extra = pre ? `\n\n${pre}` : "";
      const command = deps.command ? await deps.command(scope, t, runner.id) : null;
      if (deps.command && command === null) throw new CheckRequestError(`This project has no ${scope} check set and its repo has no ${scope === "full" ? "scripts/check-all.sh" : "scripts/check-quick.sh"}, so there is nothing to run and nothing was queued. Run the project's own tests yourself; the move to review goes ahead without a check and says so on the ticket.${extra}`);
      const { job, reused } = await queue.enqueue({
        companyId: input.companyId,
        projectId: t.projectId,
        ticketId: t.id,
        kind: "pre_review",
        scope,
        commit: d.head,
        tree: d.tree,
        command,
        priority: checkPriority(t),
        requestedBy: input.agentId,
        // BOS-3569 rule D: the branch's files are recorded first, so a fresh fix for a red main is marked as it is queued.
        ...((await fixFirstOnEnqueue(db, t, d)) ? { fixesMain: true } : {}),
      });
      if (reused) {
        // A reused request makes no check_jobs row, so this is the only trace of it for the check-line export (BOS-1309).
        // No agent on the row, so per-agent activity counts never see it; the brief skips the kind. Never fails the request.
        await record(db, {
          companyId: input.companyId,
          ticketId: t.id,
          kind: CHECK_REUSED_KIND,
          summary: `Check request answered by ${reused === "passed" ? "an earlier pass" : "a check already in line"} (${job.scope})`,
          detail: { reused, scope, outcome: job.state },
        }).catch(() => {});
      }
      const uncommitted = (d.files.length && d.head ? " Anything you have not committed is not in this check." : "") + (t.systemState === "in_progress" && scope === "quick" ? " If your code is finished, move the ticket to review now instead of waiting in In progress: Boss Man holds it as \"Being checked\" and opens the reviews on a pass." : "");
      if (reused === "passed") return `Already answered: the same code (commit ${job.commit.slice(0, 8)}) passed a ${job.scope} check, so nothing was queued.${uncommitted}${extra}`;
      // BOS-1412: the same code already waits (or runs). Hand back that job and where it stands; it is not re-queued,
      // so the agent reading its place never sends it to the back of the line.
      if (reused === "live") return `Nothing new was queued: your ${job.scope} check of commit ${job.commit.slice(0, 8)} is already ${await checkPlace(queue, input.companyId, job)}, and its result will wake you. End your turn or carry on with other work; do not poll or start your own background loop.${uncommitted}${extra}`;
      const st = await queue.status(input.companyId);
      const place = st.queued.find((q) => q.id === job.id)?.place;
      const where = job.state === "running" ? "It is running now." : place ? `It is number ${place} in line.` : "It is waiting (a red main holds back some checks).";
      return `A ${job.scope} check of commit ${job.commit.slice(0, 8)} is queued. ${where} You will be woken with the result, so end your turn or carry on with other work; do not poll or start your own background loop.${uncommitted}${extra}`;
    },

    /**
     * BOS-1906: an agent hands a ticket in to review. With no passing quick check on its head, the check is queued here and the
     * ticket is to wait in review as "Being checked" (held: true; `where` says its place). A same-code pass
     * or anything that can't be read leaves held false, so the move to review opens the reviews as it always did. The job carries no
     * requestedBy: a pass opens the review slots (no agent run in between); a failure wakes the agent from the hold sweep.
     */
    async holdForReview(input: { companyId: string; agentId: string | null; ticketId: string }): Promise<{ held: false; noCheck?: true } | { held: true; where: string }> {
      const no = { held: false } as const;
      try {
        if (!input.agentId) return no;
        const [t] = await db.select().from(tickets).where(and(eq(tickets.id, input.ticketId), eq(tickets.companyId, input.companyId)));
        // BOS-3943 (reversing BOS-1906's assignee-only condition): any agent mover (including the CEO moving a colleague's In progress ticket) gets the quick check and Being checked hold.
        if (!t || t.noCode || t.systemState !== "in_progress") return no;
        const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, input.companyId));
        if (!runner) return no;
        const d = await deps.diff(runner.id, t.projectId, t.id);
        if (!d.tree || !d.head || !d.commits.length || d.unsynced) return no;
        const command = deps.command ? await deps.command("quick", t, runner.id) : null;
        // BOS-3262: no check set and no check script in the repo: the move goes to review unchecked, and the caller says so.
        if (deps.command && command === null) return { held: false, noCheck: true };
        const { job, reused } = await queue.enqueue({
          companyId: input.companyId,
          projectId: t.projectId,
          ticketId: t.id,
          kind: "pre_review",
          scope: "quick",
          commit: d.head,
          tree: d.tree,
          command,
          priority: checkPriority(t),
          requestedBy: null,
          // BOS-3569 rule D: recorded and marked before the place below is worked out, not after the move's unawaited recordFiles.
          ...((await fixFirstOnEnqueue(db, t, d)) ? { fixesMain: true } : {}),
        });
        // BOS-2880: a branch that changes CI or image files is held for GitHub's CI before review too, also when its quick check
        // already passed. The run starts now (or when the live quick check passes) and the hold waits for it.
        const ci = deps.preflight ? await deps.preflight.needsHold(t, d).catch(() => false) : false;
        if (reused === "passed") {
          // BOS-3857: a reuse on the move to review makes no check_jobs row either, so record it for the check-line export
          // just as request does. Only when it fully answers the hand-in (no GitHub CI hold); then no job runs and no hold opens.
          if (!ci) {
            await record(db, {
              companyId: input.companyId,
              ticketId: t.id,
              kind: CHECK_REUSED_KIND,
              summary: `Move to review answered by an earlier pass (${job.scope})`,
              detail: { reused, scope: job.scope, outcome: job.state },
            }).catch(() => {});
            return no;
          }
        }
        // BOS-3943 (extending BOS-2880 / BOS-1664): attribute CI preflight to the ticket's assignee when present so failures wake the assignee rather than a non-assignee mover.
        if (ci) await deps.preflight!.start(t, t.assigneeAgentId ?? input.agentId, d).catch(() => null);
        // BOS-2714: the live job the agent asked for (request_check) now answers the hand-in. Its result belongs to the hold:
        // a pass opens the reviews with no agent run, and a failure wakes the agent once, from the hold's bounce.
        if (reused === "live" && job.requestedBy) await db.update(checkJobs).set({ requestedBy: null }).where(eq(checkJobs.id, job.id));
        return { held: true, where: reused === "passed" ? "the quick check already passed on this code; GitHub's CI jobs run next" : `${await checkPlace(queue, input.companyId, job)}${ci ? ", then GitHub's CI jobs" : ""}` };
      } catch {
        return no;
      }
    },

    /** BOS-1664: the move to review is refused while GitHub's CI jobs for a CI or image change haven't passed (or been marked not applicable). */
    async reviewRefusal(companyId: string, ticketId: string, mover?: string | null): Promise<string | null> {
      const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, companyId));
      if (!runner) return null;
      const head = new Map<string, Promise<Pick<WorkspaceDiff, "head" | "files">>>();
      const diff = (t: typeof tickets.$inferSelect) => {
        if (!head.has(t.id)) head.set(t.id, deps.diff(runner.id, t.projectId, t.id));
        return head.get(t.id)!;
      };
      const quick = await quickCheckRefusal(db, ticketId, diff, mover);
      if (quick) return quick;
      // BOS-2880 / BOS-3943 (reversing BOS-2880's assignee-only condition): any agent's move from In progress is held as "Being checked" (holdForReview starts GitHub's run and the
      // hold waits for it), so it is not refused for GitHub's CI. Any other move can't be held and is refused as before.
      const [t] = await db.select({ assignee: tickets.assigneeAgentId, state: tickets.systemState, noCode: tickets.noCode }).from(tickets).where(eq(tickets.id, ticketId));
      if (t && !t.noCode && !!mover && t.state === "in_progress") return null;
      return deps.preflight ? deps.preflight.reviewRefusal(ticketId, diff) : null;
    },
  };
}
