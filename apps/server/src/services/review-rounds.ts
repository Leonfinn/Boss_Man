// The review service's review rounds and verdicts (BOS-1904, move 4 of the BOS-1886 split): reading a ticket's work, a
// reviewer's verdict and what follows it (settle, approve, send back), the CEO's order and overrule, the owner's sign-off
// checks, the stalled-review card's actions and the "already passed this code" helpers. Each is a review service method
// moved out whole: it takes the service as `this` (so calls to other methods go through the assembled object, where tests
// spy on them) and the shared context as `ctx`. review.ts keeps one delegate line per method.
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { NEW_WORDS_REFUSAL, cleanRecommendedWhy, newWordsLine, newWordsProblem, touchesOwnerScreen } from "@boss-man/shared";
import { OWNER_STEPS_MISSING, OWNER_STEPS_OK, OWNER_STEPS_WRONG, realUseWalkthrough, type OwnerStepFlag, REAL_USE_REFUSAL, NO_CODE_REAL_USE_REFUSAL, touchesInstallSurface, usabilityGated } from "@boss-man/shared";
import { formatReviewComments, outsideDiffNote, outsideDiffRefusal, REVIEW_KINDS, riskOf, ruleFor, slotRef, type MigrationsResult, type ReviewComment, type ReviewSlot, type WorkspaceDiff, type WorkspaceLanded } from "@boss-man/shared";
import { activity, agents, companies, decisions, reviewDiffPins, reviewRequests, runners, ticketDependencies, ticketMessages, tickets } from "../db/schema.js";
import { openHoldingCard } from "./ticket-links.js";
import { serverIsGoLive } from "./go-live-wait.js";
import { RUNNER_LANDED_REQUEST_TIMEOUT_MS, RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS, RunnerGone, RunnerTimeout } from "./runners.js";
import { effectivePolicy, otherReviewers } from "./review-policy.js";
import { activeRows, decide, dropAnsweredReviewWakes, evaluate, hasInconsistentApprovedHeads, latestRows, recordReviewWait, reviveSkipped, setReviewOrder, skipPending, wakeReviewers, type ReviewRow } from "./review-kinds.js";
import { dropQueuedUnblockedWakes } from "./review-change-requests.js";
import { REASSIGN_REVIEW, SEND_BACK_FOR_MERGE, supersedeSignoffs, TAKE_REVIEW, WAIT_ANOTHER_HOUR, type DecisionContext } from "./decisions.js";
import { derivedSignoff, openSignoffCard, priorSignoff, raiseSignoffCard, refreshSignoffWhy, restoreNoReviewerCard, restoreSignoffCard, type SignoffCover } from "./signoff.js";
import { LESSON_ADD, LESSON_DROP, LESSON_EDIT, LESSON_MAX, lessonTooLongMessage, lessonsForCeo, normalizeLesson } from "./project-brief.js";
import { record } from "./activity.js";
import { lineEvent } from "./merge-line.js";
import { conflictNote } from "./merge-line-conflicts.js";
import { openHold } from "./review-holds.js";
import { overlappingFiles, quoteFileList } from "./review-diff-page.js";
import { ReviewError, ReviewHeldError, SignoffPendingError, when, type HoldInput } from "./review-common.js";
import type { ReviewCtx } from "./review-ctx.js";
import type { ReviewSelf } from "./review.js";
import { recordDiffFiles } from "./branch-overlaps.js";
import { termsOnBranch } from "./branch-owner-terms.js";
import { diffSectionForPath, diffSections, omittedHandWrittenFiles, sectionWasCut } from "./review-diff-page.js";
import { siteReviewCheck } from "./site-shots-move.js";
import { notifyStaleHoldWording } from "./hold-wording.js";
import { sendBackDetail } from "./boss-man-moves.js";
import { OVERLAP_RETURN_KIND, RETEST_RELEASED_KIND } from "./overlap-return.js";
import { needsPlanApproval, PLAN_APPROVAL_REFUSAL } from "./ticket-moves.js";

export type DiffPin = { runId: string; baseCommit: string; head: string; diffHash: string; staleBase: string | null };

/** BOS-4661: an approval can't be checked for unseen hand-written files when the runner won't return the diff. */
const DIFF_UNREADABLE_REFUSAL = "Couldn't read the branch's diff from the runner, so I can't check whether any hand-written files were left out. Retry submitting your review (or read the diff again first).";

function checkUnshownHandWritten(summary: string | undefined, missing: readonly string[]): void {
  if (missing.length && !outsideDiffNote(summary)) throw new ReviewError(422, outsideDiffRefusal(missing));
}

/** BOS-4656: the base, head and diff-text hash a reviewer's first page of this ticket's diff read, or null when they have not read one. */
export async function diffPin(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, reviewerAgentId: string | null | undefined): Promise<DiffPin | null> {
  if (!reviewerAgentId) return null;
  const [row] = await ctx.db
    .select({ runId: reviewDiffPins.runId, baseCommit: reviewDiffPins.baseCommit, head: reviewDiffPins.head, diffHash: reviewDiffPins.diffHash, staleBase: reviewDiffPins.staleBase })
    .from(reviewDiffPins)
    .where(and(eq(reviewDiffPins.ticketId, ticketId), eq(reviewDiffPins.reviewerAgentId, reviewerAgentId)));
  return row ?? null;
}

/** BOS-4656: remember the base, head and diff-text hash page 1 read, replacing any earlier pin for this reviewer and ticket. */
export async function saveDiffPin(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, reviewerAgentId: string | null | undefined, pin: DiffPin): Promise<void> {
  if (!reviewerAgentId) return;
  const values = { runId: pin.runId, baseCommit: pin.baseCommit, head: pin.head, diffHash: pin.diffHash, staleBase: pin.staleBase, updatedAt: new Date() };
  await ctx.db
    .insert(reviewDiffPins)
    .values({ ticketId, reviewerAgentId, ...values })
    .onConflictDoUpdate({ target: [reviewDiffPins.ticketId, reviewDiffPins.reviewerAgentId], set: values });
}

/** The ticket's changes against its base, from the runner that holds its worktree. A review diff is measured from the merge-base with the project's current default branch (BOS-694); a last-turn diff is that turn only. BOS-4656: a later page passes the base and head page 1 used so it cannot come from another diff. BOS-5053: `timeoutMs` caps the request to the sweep's remaining budget. */
export async function diff(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, companyId?: string, range: "base" | "last_turn" = "base", pin?: Pick<DiffPin, "baseCommit" | "head">, timeoutMs?: number): Promise<WorkspaceDiff> {
  const { db, deps, ticketWithRepo } = ctx;
  const { t, repoUrl, defaultBranch } = await ticketWithRepo(ticketId, companyId);
  if (!repoUrl) throw new ReviewError(422, "That ticket's project has no git repo, so there's no diff to review.");
  const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, t.companyId));
  if (!runner) throw new ReviewError(409, "The company has no runner.");
  const cap = Math.max(1, Math.min(timeoutMs ?? RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS, RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS));
  try {
    return await deps.runners.request<WorkspaceDiff>(
      runner.id,
      (requestId) => ({
        type: "workspace.diff",
        requestId,
        projectId: t.projectId,
        ticketId,
        ...(range === "last_turn" ? { range } : { baseRef: defaultBranch, ...(pin ? { pinnedBase: pin.baseCommit, pinnedHead: pin.head } : {}) }),
      }),
      cap,
    );
  } catch (err) {
    // BOS-5053: a silent or offline runner is retryable, so a sweep fallback leaves the ticket eligible rather than caching it.
    throw new ReviewError(409, (err as Error).message, err instanceof RunnerTimeout || err instanceof RunnerGone);
  }
}

export type ReviewFileDiff = { diff: string; truncated: boolean; head: string | null; files: string[]; cut: boolean };

/**
 * BOS-4661: one changed file's diff for the review tool. A runner with "diff-path" diffs just that
 * file; an older runner gets the full diff and the server slices it, saying plainly `cut` when the
 * runner truncated before that file. Returns `cut: true` rather than claiming a changed file is absent.
 */
export async function diffPath(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, path: string, companyId?: string, pin?: Pick<DiffPin, "baseCommit" | "head">, full?: WorkspaceDiff): Promise<ReviewFileDiff> {
  const { db, deps, ticketWithRepo } = ctx;
  const { t, repoUrl, defaultBranch } = await ticketWithRepo(ticketId, companyId);
  if (!repoUrl) throw new ReviewError(422, "That ticket's project has no git repo, so there's no diff to review.");
  const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, t.companyId));
  if (!runner) throw new ReviewError(409, "The company has no runner.");
  try {
    if (deps.runners.can(runner.id, "diff-path")) {
      const d = await deps.runners.request<WorkspaceDiff>(
        runner.id,
        (requestId) => ({
          type: "workspace.diff",
          requestId,
          projectId: t.projectId,
          ticketId,
          baseRef: defaultBranch,
          path,
          ...(pin ? { pinnedBase: pin.baseCommit, pinnedHead: pin.head } : {}),
        }),
        RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS,
      );
      if (pin && (d.baseCommit !== pin.baseCommit || d.head !== pin.head)) {
        throw new ReviewError(409, `This file's diff came from a different diff than the first page (base ${d.baseCommit.slice(0, 12)}, head ${d.head.slice(0, 12)}). Call review action diff again with no offset and no path to start again from the first page.`);
      }
      const files = d.files.map((f) => f.path);
      const section = diffSectionForPath(d.diff, path);
      // A generated cap carries its own note inside the section; a size cut without a marker is reported as cut.
      const sizeCut = !!d.cutFiles?.some((c) => c.path === path) && !!section && !sectionWasCut(section);
      return { diff: section ?? "", truncated: d.truncated, head: d.head || null, files, cut: (!section && files.includes(path)) || sizeCut };
    }
    // An older runner can't fetch one file: reuse the full diff the caller already read when it has one.
    const d = full ?? (await this.diff(ticketId, companyId, "base", pin));
    const files = d.files.map((f) => f.path);
    if (!files.includes(path)) return { diff: "", truncated: d.truncated, head: d.head || null, files, cut: false };
    const section = diffSectionForPath(d.diff, path);
    const secs = diffSections(d.diff);
    const partial = !!section && d.truncated && secs[secs.length - 1]?.path === path && (!d.cutFiles || !section.endsWith("\n"));
    return { diff: section ?? "", truncated: d.truncated, head: d.head || null, files, cut: !section || partial };
  } catch (err) {
    throw new ReviewError(409, (err as Error).message);
  }
}

/** BOS-4661: whether this ticket's runner can fetch one file's diff (feature "diff-path"). Older runners fall back to the full diff, so the move-to-review guards skip fetching on them. */
export async function canDiffPath(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, companyId?: string): Promise<boolean> {
  const { db, deps, ticketWithRepo } = ctx;
  const { t } = await ticketWithRepo(ticketId, companyId);
  const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, t.companyId));
  return !!runner && deps.runners.can(runner.id, "diff-path");
}

/**
 * BOS-3150: only the ticket's branch head, for sweeps that compare it with a commit. A runner with "branch-head" reads it with one
 * rev-parse (no fetch, repo lock or diff); an older runner is asked for the full diff as before. The same head either way.
 */
export async function head(this: ReviewSelf, ctx: ReviewCtx, ticketId: string): Promise<string | null> {
  const { db, deps, ticketWithRepo } = ctx;
  const { t, repoUrl } = await ticketWithRepo(ticketId);
  if (!repoUrl) throw new ReviewError(422, "That ticket's project has no git repo, so there's no branch head.");
  const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, t.companyId));
  if (!runner) throw new ReviewError(409, "The company has no runner.");
  if (!deps.runners.can(runner.id, "branch-head")) return (await this.diff(ticketId)).head || null;
  try {
    const out = await deps.runners.request<{ head: string }>(runner.id, (requestId) => ({ type: "workspace.head", requestId, projectId: t.projectId, ticketId }));
    return out.head || null;
  } catch (err) {
    throw new ReviewError(409, (err as Error).message);
  }
}

/**
 * BOS-5053: asks a runner with the "landed-check" feature whether the ticket's branch head is already in the fetched
 * default branch, and when it is, the commit that brought it in and the files of a merge commit. Read-only: no copy
 * rebuild, sync or diff. Null when there is nothing to ask or the runner can't answer (no repo, branch or runner, a
 * runner without "landed-check"); a runner error is thrown for the sweep to log rather than read as "not landed".
 */
export async function landedCheck(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, timeoutMs = RUNNER_LANDED_REQUEST_TIMEOUT_MS): Promise<WorkspaceLanded | null> {
  const { db, deps, ticketWithRepo } = ctx;
  const { t, repoUrl, defaultBranch } = await ticketWithRepo(ticketId);
  if (!repoUrl || !t.branch) return null;
  const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, t.companyId));
  if (!runner || !deps.runners.isConnected(runner.id) || !deps.runners.can(runner.id, "landed-check")) return null;
  const cap = Math.max(1, Math.min(timeoutMs, RUNNER_LANDED_REQUEST_TIMEOUT_MS));
  try {
    return await deps.runners.request<WorkspaceLanded>(
      runner.id,
      (requestId) => ({ type: "workspace.landed", requestId, projectId: t.projectId, ticketId, baseRef: defaultBranch }),
      cap,
    );
  } catch (err) {
    throw new ReviewError(409, (err as Error).message);
  }
}

/**
 * BOS-1567: remember the head a reviewer's `review diff` served, on every review they still hold open in the latest round.
 * submit() compares it with the branch as it is then, so an approval is never stamped with a head the reviewer didn't read.
 * Returns the head stored before (null when none), so the caller can tell a later page was read on another head.
 * Never throws: a failed stamp must not block a diff.
 */
export async function noteRead(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, reviewerAgentId: string | null | undefined, head: string | null | undefined, omitted?: readonly string[]): Promise<string | null> {
  const { db } = ctx;
  if (!reviewerAgentId) return null;
  try {
    const mine = (await latestRows(db, ticketId)).filter((r) => r.reviewerAgentId === reviewerAgentId && r.status === "pending");
    if (!mine.length) return null;
    const before = mine.find((r) => r.readHead)?.readHead ?? null;
    await db.update(reviewRequests).set({ readHead: head || null, readOmitted: omitted ? [...omitted] : null }).where(inArray(reviewRequests.id, mine.map((r) => r.id)));
    return before;
  } catch {
    return null;
  }
}

/**
 * Whether the ticket's new migration numbers are free (BOS-219). The review-time warning
 * (withOthers false) compares only against the default branch: a clash with another open
 * branch isn't the agent's to fix, since that branch may never merge, and advising a rename
 * against it caused renumber churn and gaps on main (DR-037). The check that counts, just
 * before the merge, uses the same comparison: once one ticket has merged, the next must not
 * be sent back because a branch it clashes with is still open, or two clashing tickets would
 * keep bouncing each other. An offline runner or an unreadable branch gives "couldn't say",
 * which never holds a ticket up.
 */
export async function migrations(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, companyId?: string, withOthers = false): Promise<MigrationsResult> {
  const { db, deps, ticketWithRepo } = ctx;
  const { t, repoUrl, defaultBranch } = await ticketWithRepo(ticketId, companyId);
  if (!repoUrl || t.noCode) return { needed: null, reason: "This ticket has no code of its own to check." };
  const others = !withOthers
    ? []
    : (
        await db
          .select({ branch: tickets.branch })
          .from(tickets)
          // watching: no (DR-080): a watching ticket's branch has merged, so it overlaps no open branch.
          .where(and(eq(tickets.companyId, t.companyId), eq(tickets.projectId, t.projectId), inArray(tickets.systemState, ["in_progress", "review", "blocked"]), isNotNull(tickets.branch)))
      )
        .map((o) => o.branch!)
        .filter((b) => b && b !== `bossman/${ticketId}`);
  const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, t.companyId));
  if (!runner) return { needed: null, reason: "The company has no runner, so there was nothing to compare." };
  try {
    return await deps.runners.request<MigrationsResult>(
      runner.id,
      (requestId) => ({ type: "workspace.migrations", requestId, projectId: t.projectId, ticketId, target: defaultBranch, others }),
      RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS,
    );
  } catch (err) {
    return { needed: null, reason: `I couldn't check the migration numbers: ${(err as Error).message}` };
  }
}

/**
 * True when a ticket that needs code changes has none yet: its project has a repo, it isn't
 * marked "no code", and the runner reports no commits and no changed files. If the runner
 * can't answer, this is false, so an offline runner never blocks a move to review. A ticket
 * with no branch was never worked on, so it has nothing, whatever the runner says.
 */
export async function needsChanges(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, companyId?: string): Promise<boolean> {
  const { ticketWithRepo } = ctx;
  const { t, repoUrl } = await ticketWithRepo(ticketId, companyId);
  if (!repoUrl || t.noCode) return false;
  if (!t.branch) return true;
  const d = await this.diff(ticketId, companyId).catch(() => null);
  return !!d && !d.commits.length && !d.files.length;
}

/**
 * BOS-3481: why the ticket's copy holds work the merge would never see, or null. The runner's diff sets `unsynced` when
 * the copy's HEAD isn't in its shared repo: the copy is on another branch (a reopened ticket's fix committed on a side
 * branch) or detached, and only the ticket's own branch is merged. A move to review on that would be approved, then
 * "merged" with nothing. Null when the diff can't be read (an offline runner never blocks a move), or has no such flag.
 */
export async function unsyncedReason(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, companyId?: string): Promise<string | null> {
  const { ticketWithRepo } = ctx;
  const { t, repoUrl } = await ticketWithRepo(ticketId, companyId);
  if (!repoUrl || t.noCode || !t.branch) return null;
  const d = await this.diff(ticketId, companyId).catch(() => null);
  return d?.unsynced ?? null;
}

/**
 * BOS-4619: the ticket's copy has files that aren't on its branch, or null. The runner lists them with the merge's own
 * rule (foreign files split out by BOS-1231), so the move to review and the merge never disagree. Foreign files are
 * never the author's to commit, so they don't cause a refusal; a no-code ticket is unchecked, and an older runner sends
 * no list, so the move goes ahead as before.
 */
export async function uncommittedRefusal(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, companyId?: string): Promise<string | null> {
  const { ticketWithRepo } = ctx;
  const { t, repoUrl } = await ticketWithRepo(ticketId, companyId);
  if (!repoUrl || t.noCode || !t.branch) return null;
  const d = await this.diff(ticketId, companyId).catch(() => null);
  const files = d?.uncommitted?.files ?? [];
  const foreign = d?.uncommitted?.foreign ?? [];
  if (!files.length) return null;
  if (overlappingFiles({ files, foreign }).length) {
    return `Not moved to review: the ticket's copy is at an older commit: it may have fallen behind its branch, or hold a staged undo of recent commits. These files in it aren't on the branch: ${quoteFileList(files)}. Don't commit them unless you staged an undo on purpose (then commit it); otherwise restore the copy to its branch head (or ask the CEO if you're unsure how), and look before restoring, since restoring discards an intended undo. Then move the ticket to review again.`;
  }
  if (foreign.length) {
    return `Not moved to review: the ticket's copy has fallen behind its branch (its index is at an older commit), and these files in it aren't on its branch: ${quoteFileList(files)}. Don't commit them: committing would undo newer commits on the branch. Get the copy back to its branch head (or ask the CEO if you're unsure how), then move the ticket to review again.`;
  }
  return `Not moved to review: these files in the ticket's copy aren't on its branch because they aren't committed: ${quoteFileList(files)}. Commit them or remove them, then move the ticket to review again.`;
}

/** One file of a ticket's work, from the runner that holds its repo (R77). */
export async function readFile(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, file: string, companyId?: string): Promise<{ text: string; truncated: boolean; from: "worktree" | "branch" }> {
  const { db, deps, ticketWithRepo } = ctx;
  const { t, repoUrl } = await ticketWithRepo(ticketId, companyId);
  if (!repoUrl) throw new ReviewError(422, "That ticket's project has no git repo.");
  const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, t.companyId));
  if (!runner) throw new ReviewError(409, "The company has no runner.");
  try {
    return await deps.runners.request(runner.id, (requestId) => ({ type: "workspace.file", requestId, projectId: t.projectId, ticketId, path: file }));
  } catch (err) {
    throw new ReviewError(409, (err as Error).message);
  }
}

/**
 * Records a review. Where the ticket has required reviews (see review-kinds.ts) an agent's verdict
 * fills its own; the ticket moves only when they are all in. Changes requested go to the agent
 * as one message and move the ticket back to in progress; approval finishes it.
 */
export async function submit(
  this: ReviewSelf,
  ctx: ReviewCtx,
  ticketId: string,
  input: { verdict: "approved" | "changes_requested"; comments?: ReviewComment[]; summary?: string; /** BOS-2074: the reviewer's verdict on the owner setup steps: OWNER_STEPS_OK, or the steps that are wrong. */ ownerSteps?: typeof OWNER_STEPS_OK | OwnerStepFlag[]; /** Optional one-line lesson learned, when sending it back (R-review-lessons); the owner decides. */ lesson?: string; reviewer: string; reviewerAgentId?: string | null; /** Which of the agent's reviews, when it holds several. */ kind?: string; companyId?: string; causedByRunId?: string | null; /** Land in the background and return at once (the owner's page polls `landing`). */ background?: boolean; /** "Passed, hold merge" (BOS-808): an approval that does not merge until the hold ends. */ hold?: HoldInput },
) {
  // `reviewState`, not `state`: as in review.ts, the ctx's state keeps the name it had there.
  const { db, state: reviewState, landings, ticketWithRepo, landingStale, checkHoldInput, startHold } = ctx;
  const { t, repoUrl, projectName } = await ticketWithRepo(ticketId, input.companyId);
  // The owner approving over a reviewer's hold must hear that nothing merged, not get a quiet "approved" (BOS-808).
  if (!input.reviewerAgentId && input.verdict === "approved" && (await openHold(db, ticketId))) throw new ReviewHeldError();
  if (input.hold) {
    if (input.verdict !== "approved") throw new ReviewError(422, "A hold goes with an approval (verdict approved_hold).");
    await checkHoldInput(t, input.hold, input.reviewerAgentId);
  }
  // The coder doesn't review its own work (R49).
  if (input.reviewerAgentId && t.assigneeAgentId === input.reviewerAgentId) throw new ReviewError(403, "You can't review a ticket assigned to you.");
  if (t.systemState === "done") throw new ReviewError(409, "That ticket is already done.");
  if (input.lesson?.trim() && input.verdict !== "changes_requested") throw new ReviewError(422, "A lesson goes with changes requested, not with an approval.");
  const rawLesson = input.lesson ?? "";
  const tooLong = lessonTooLongMessage(rawLesson);
  if (tooLong) throw new ReviewError(422, tooLong);
  const lesson = normalizeLesson(rawLesson);
  if (rawLesson.trim() && !lesson) throw new ReviewError(422, `A lesson is one line, up to ${LESSON_MAX} characters.`);
  const rows = input.reviewerAgentId ? await latestRows(db, ticketId) : [];
  if (input.verdict === "changes_requested" && !input.comments?.length && !input.summary?.trim()) throw new ReviewError(422, "Say what needs changing: add comments or a summary.");
  // BOS-2074: a reviewer who says an owner step is wrong can't approve; a code or infra approval of a ticket with owner setup steps must give a verdict on them.
  if (input.reviewerAgentId) {
    const flagged = Array.isArray(input.ownerSteps) ? input.ownerSteps.filter((s) => s.step.trim()) : [];
    if (input.verdict === "approved") {
      if (flagged.length) throw new ReviewError(422, OWNER_STEPS_WRONG);
      if (t.ownerSetup?.trim() && input.ownerSteps !== OWNER_STEPS_OK) {
        const openKinds = rows.filter((r) => r.reviewerAgentId === input.reviewerAgentId && r.status === "pending" && (!input.kind || r.kind === input.kind)).map((r) => r.kind);
        if (!rows.length || openKinds.some((k) => k === "code" || k === "infra")) throw new ReviewError(422, OWNER_STEPS_MISSING);
      }
    } else if (flagged.length) {
      input = { ...input, summary: `${input.summary?.trim() ? `${input.summary.trim()}\n\n` : ""}Owner setup steps that are wrong or not needed:\n${flagged.map((s) => `- ${s.step.trim()}: ${s.why.trim()}`).join("\n")}` };
    }
  }
  // BOS-1571 usability gate: an agent's approval of a feature, of work with owner setup steps, or of a change to what the
  // owner installs carries a written "Real use:" walk-through. The code and infra reviews (and the CEO approving a
  // ticket with no review rows) carry it; security and adversarial keep their own focus; the owner is never asked.
  if (input.verdict === "approved" && input.reviewerAgentId && !realUseWalkthrough(input.summary)) {
    const openKinds = rows.filter((r) => r.reviewerAgentId === input.reviewerAgentId && r.status === "pending" && (!input.kind || r.kind === input.kind)).map((r) => r.kind);
    const carries = !rows.length || openKinds.some((k) => k === "code" || k === "infra");
    if (carries && (usabilityGated(t) || touchesInstallSurface(await this.diff(ticketId).then((d) => d.files.map((f) => f.path), () => [] as string[])))) throw new ReviewError(422, t.noCode ? NO_CODE_REAL_USE_REFUSAL : REAL_USE_REFUSAL);
  }
  // BOS-2709: a code approval of a change to an owner screen (web pages and components) carries a "New words:" line,
  // "none" or the words, each of which is in the owner terms list. BOS-3262: Boss Man's own screens and terms list, so only
  // for the company whose merges this server deploys; another company's apps/web/src is its own app.
  const ownRepo = input.verdict === "approved" && !!input.reviewerAgentId && (await serverIsGoLive(db, t.companyId));
  if (ownRepo && newWordsLine(input.summary) === null) {
    const openKinds = rows.filter((r) => r.reviewerAgentId === input.reviewerAgentId && r.status === "pending" && (!input.kind || r.kind === input.kind)).map((r) => r.kind);
    if ((!rows.length || openKinds.some((k) => k === "code")) && touchesOwnerScreen(await this.diff(ticketId).then((d) => d.files.map((f) => f.path), () => [] as string[]))) throw new ReviewError(422, NEW_WORDS_REFUSAL);
  }
  if (ownRepo) {
    let problem = newWordsLine(input.summary) ? newWordsProblem(input.summary) : null;
    // BOS-3283: a word the branch itself adds to owner-terms.ts is not in the live list yet: read the branch's copy before refusing.
    if (problem) problem = newWordsProblem(input.summary, await termsOnBranch(this, ticketId));
    if (problem) throw new ReviewError(422, problem);
  }
  const needsBranchHead = !!repoUrl && !t.noCode && !!t.branch;
  // Each lesson becomes exactly one CEO decision (BOS-105): nothing reaches the brief without it, and the owner is told the outcome.
  if (lesson) {
    // BOS-3462: the CEO judges it for this project by default, or passes company: true to keep it once for every project in the company.
    const question = `Add this lesson to ${projectName}'s brief? "${lesson}"\n\nIt came from the review of ticket "${t.title}" (${ticketId}).\n\n${await lessonsForCeo(db, t.companyId, t.projectId)}\n\nJudge whether it overlaps a lesson already there and whether it is worth a line. Answer with a one-line reason as the note. Pass company: true when answering to keep it once for every project in this company ("Every project in this company"); otherwise it stays in this project's brief only.`;
    const [row] = await db
      .insert(decisions)
      .values({
        companyId: t.companyId,
        kind: "question",
        question,
        options: [LESSON_ADD, LESSON_EDIT, LESSON_DROP],
        recommendedOption: LESSON_ADD,
        recommendedWhy: cleanRecommendedWhy(`the reviewer suggested it after asking for changes on this ticket; adding it writes it into ${projectName}'s brief`),
        tier: "ceo",
        raisedByAgentId: input.reviewerAgentId ?? null,
        dedupeKey: `lesson:${ticketId}:${lesson}`,
        context: { type: "lesson", ticketId, projectId: t.projectId, projectName, lesson },
      })
      .onConflictDoNothing()
      .returning({ id: decisions.id });
    if (row) {
      const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, t.companyId), eq(agents.role, "ceo")));
      if (ceo) await reviewState.wake?.(ceo.id, { reason: "decision", note: `A decision is waiting for you: ${question}\nUse the decisions tool to read it and answer.` });
    }
  }
  let diffText = "";
  if (input.verdict === "changes_requested" && input.comments?.some((c) => !c.code)) diffText = await this.diff(ticketId).then((d) => d.diff, () => "");
  // BOS-4661: every agent approval on a code branch must say how hand-written files were read when the review
  // tool couldn't show them in full. Generated files (capped snapshots) alone don't trigger this. A recorded read
  // for this same head is used first; otherwise read the live diff, and refuse if that can't be read. Never skip the check.
  let approvalDiff: WorkspaceDiff | null | undefined;
  const getApprovalDiff = async (): Promise<WorkspaceDiff | null> => {
    if (approvalDiff === undefined) approvalDiff = await this.diff(ticketId).catch(() => null);
    return approvalDiff;
  };
  const checkUnshown = async (summary: string | undefined, approvedHead?: string | null, recorded?: Pick<ReviewRow, "readHead" | "readOmitted">): Promise<void> => {
    if (!input.reviewerAgentId || !needsBranchHead) return;
    let missing: string[] | null = null;
    // The reviewer's own recorded read for this exact head is cheaper than a fresh full diff (BOS-4503);
    // fall back to the live diff when there is no matching record.
    if (approvedHead && recorded?.readHead === approvedHead && recorded.readOmitted != null) missing = recorded.readOmitted;
    else {
      const d = await getApprovalDiff();
      if (d) missing = omittedHandWrittenFiles(d);
    }
    if (missing === null) throw new ReviewError(409, DIFF_UNREADABLE_REFUSAL);
    checkUnshownHandWritten(summary, missing);
  };
  if (!rows.length) {
    if (input.hold) throw new ReviewError(422, "You have no review on this ticket to hold the merge from.");
    if (input.verdict === "approved") {
      // BOS-4147: an apps/site/ change needs all 4 per-engine screenshots attached and opened by this reviewer before approval.
      // This path never calls readNowHead(), so the diff read cannot use up BOS-4503's retries.
      if (ownRepo) {
        const siteProblem = await siteReviewCheck(db, this, { ticketId, companyId: t.companyId, reviewerAgentId: input.reviewerAgentId!, diff: await getApprovalDiff() });
        if (siteProblem) throw new ReviewError(422, siteProblem);
      }
      await checkUnshown(input.summary);
      return this.approve(t, { reviewer: input.reviewer, reviewerAgentId: input.reviewerAgentId, background: input.background, causedByRunId: input.causedByRunId });
    }
    // The owner sending it back ends any reviews still open.
    if (!input.reviewerAgentId) await skipPending(db, await latestRows(db, ticketId));
    return this.sendBackRound(t, { reviewer: input.reviewer, comments: input.comments ?? [], text: formatReviewComments(input.reviewer, input.comments ?? [], diffText, input.summary), causedByRunId: input.causedByRunId });
  }

  // An agent's verdict fills one of the ticket's required reviews.
  const mine = rows.filter((r) => r.reviewerAgentId === input.reviewerAgentId && r.status === "pending" && (!input.kind || r.kind === input.kind));
  // Every review is already in (approved or overruled) but the merge never ran: nothing is left to fill, so say so,
  // and let an approval from a reviewer who held a slot start the merge instead of refusing it ("no open review").
  if (!mine.length && t.systemState === "review" && evaluate(rows) === "passed" && rows.some((r) => r.reviewerAgentId === input.reviewerAgentId)) {
    if (input.verdict !== "approved") throw new ReviewError(409, "Every review on this ticket is already in and approved; it is waiting to merge. Ask the CEO if it should go back to the agent.");
    const prior = rows.filter((r) => r.reviewerAgentId === input.reviewerAgentId).at(-1);
    await checkUnshown(input.summary, prior?.head ?? null, prior);
    // A reviewer who already passed it can still ask for the merge to wait (BOS-808): the pass stands.
    if (input.hold) {
      const mineApproved = rows.filter((r) => r.reviewerAgentId === input.reviewerAgentId && r.status === "approved").at(-1)!;
      await startHold(t, mineApproved, input.hold, input.reviewer);
      return { verdict: "approved" as const, outcome: "held" as const, delivered: `the pass stands; the merge is held: ${input.hold.reason.trim()}` };
    }
    if (await openHold(db, ticketId)) return { verdict: "approved" as const, outcome: "held" as const, delivered: "the merge is held by a reviewer; it goes on once the hold is released" };
    // The same holding rule as the gate (BOS-1078): a plain question on the ticket doesn't stop this merge.
    const holding = (await openSignoffCard(db, ticketId)) ?? (await openHoldingCard(db, ticketId));
    if (holding || (await derivedSignoff(db, t)).state === "waiting") throw new ReviewError(409, `Every review is in; the ticket is waiting on the owner's decision${holding ? ` (card ${holding})` : ""} before it merges.`);
    if (landings.get(ticketId)?.state === "running" && !(await landingStale(ticketId))) throw new ReviewError(409, "Every review is in and the merge is running now.");
    await record(db, { companyId: t.companyId, agentId: input.reviewerAgentId ?? null, ticketId, kind: "merge_restarted", summary: `All reviews were in but the merge had not run; ${input.reviewer} confirmed the approval, so Boss Man started it.` });
    return this.approve(t, { reviewer: input.reviewer, reviewerAgentId: input.reviewerAgentId, background: input.background, causedByRunId: input.causedByRunId });
  }
  if (!mine.length) throw new ReviewError(rows.some((r) => r.reviewerAgentId === input.reviewerAgentId) ? 409 : 403, "You have no open review on this ticket. The CEO can overrule a review that asked for changes.");
  const active = activeRows(rows);
  const ready = mine.filter((r) => active.some((a) => a.id === r.id));
  if (!ready.length) throw new ReviewError(409, `Not yet: your ${mine[0]!.kind} review waits for an earlier review to finish first. You'll be woken when it's your turn.`);
  if (ready.length > 1) throw new ReviewError(422, `You hold more than one review here (${ready.map((r) => r.kind).join(", ")}); say which with kind.`);
  const row = ready[0]!;
  const who = row.kind === "code" ? input.reviewer : `${input.reviewer}, ${row.kind} review`;
  // BOS-4503: read the branch head cheaply via head() (one rev-parse on runners with "branch-head", falling back to diff()
  // on older runners) instead of a full diff, and retry once if a transient runner error returns null on a code branch.
  const readNowHead = async (): Promise<string | null> => {
    const first = await this.head(ticketId).catch(() => null);
    if (first || !needsBranchHead) return first;
    return await this.head(ticketId).catch(() => null);
  };
  if (input.verdict === "approved") {
    // BOS-1528 / BOS-4503: stamp the head this reviewer approved on their own row, now, not whatever the branch is at when
    // the last review of the round comes in. Prefer head() over diff() and preserve row.readHead when the runner transiently
    // fails so an unchanged branch is never stamped with head: null and bounced at merge.
    const nowHead = await readNowHead();
    // BOS-1567: stamp the head the reviewer READ (their last `review diff`). If the branch moved since, only clean merges of
    // main (signoffCovers) may have come in; any other move refuses the approval, and the reviewer reads again. If the
    // submit-time lookup transiently failed, fall back to row.readHead (the commit the reviewer actually read) and never wipe it.
    let approvedHead = nowHead ?? row.readHead;
    if (row.readHead && nowHead && row.readHead !== nowHead) {
      const covered = (await this.signoffCovers(ticketId, row.readHead, nowHead).catch(() => null))?.covers === true;
      if (!covered) {
        // readHead stays: a retry without a fresh `review diff` is refused again (only a new diff replaces it).
        throw new ReviewError(409, `The branch moved since you read it (you read ${row.readHead.slice(0, 8)}, it is now ${nowHead.slice(0, 8)}). Read the diff again, then submit.`);
      }
      // Covered: the verdict on readHead carries over to nowHead. Stamping the older head would make it settle()'s
      // "newest" and reopen reviewers already approved on the newer head.
      approvedHead = nowHead;
    }
    if (needsBranchHead && !approvedHead) {
      // BOS-4503: never record an unstamped approval on a code branch when both submit-time head lookup and readHead are missing;
      // doing so poisons passedHead() and bounces the entire round back to in_progress at merge.
      throw new ReviewError(409, "Couldn't read the branch's current commit from the runner, so your approval wasn't recorded. Retry submitting your review (or read the diff again first).");
    }
    // BOS-4147: an apps/site/ change needs all 4 per-engine screenshots attached and opened by this reviewer before approval.
    // Runs only after the branch head has been read and refused above, so the diff read cannot use up BOS-4503's retries.
    if (ownRepo) {
      const siteProblem = await siteReviewCheck(db, this, { ticketId, companyId: t.companyId, reviewerAgentId: input.reviewerAgentId!, diff: await getApprovalDiff() });
      if (siteProblem) throw new ReviewError(422, siteProblem);
    }
    await checkUnshown(input.summary, approvedHead, row);
    await decide(db, row.id, { status: "approved", notes: input.summary?.trim() || null, head: approvedHead, readHead: approvedHead ?? row.readHead });
    // "Passed, hold merge": the pass stands, and every path into a merge now waits for the hold to end (BOS-808).
    if (input.hold) await startHold(t, row, input.hold, who);
  } else {
    // BOS-1958: keep the head this verdict was given on, so a later move to review can tell whether the code changed since.
    const askedHead = (await readNowHead()) ?? row.readHead;
    await decide(db, row.id, { status: "changes_requested", notes: formatReviewComments(who, input.comments ?? [], diffText, input.summary), comments: input.comments ?? [], head: askedHead });
    // BOS-4580: an older queued "unblocked" wake would start the author on the old "you need to do nothing" note; drop
    // stale ones now. Wakes carrying a card answer wait for send-back, which carries the answer into the review wake.
    await dropQueuedUnblockedWakes(db, t.assigneeAgentId, t.id).catch(() => ({ dropped: 0, carried: [] }));
  }
  // BOS-3855: an open sign-off card still waiting on the owner (such as "No agent can review it" while another
  // review was pending) gets its Why line rebuilt from the reviews as they stand now.
  await refreshSignoffWhy(db, t.id);
  // BOS-3943 (companion to reversing R85's mover-skip): if this reviewer already had a queued review wake for this ticket (e.g. they moved it to review and answered in the same run), drop or trim it now.
  await dropAnsweredReviewWakes(db, row.reviewerAgentId, t.id).catch(() => undefined);
  return this.settle(t, { verdict: input.verdict, reviewer: input.reviewer, reviewerAgentId: input.reviewerAgentId!, background: input.background, causedByRunId: input.causedByRunId, before: active });
}

/** BOS-4575: a review has asked for changes and no agent holds an active review that could finish the round. */
function changesRequestedWithNoAgentPending(rows: ReviewRow[]): boolean {
  return rows.some((r) => r.status === "changes_requested") && !activeRows(rows).some((r) => !!r.reviewerAgentId);
}

/** After a verdict, an overrule or a new order: wake who is next, send the work back, or approve it. */
export async function settle(this: ReviewSelf, ctx: ReviewCtx, t: typeof tickets.$inferSelect, o: { verdict: "approved" | "changes_requested"; reviewer: string; reviewerAgentId: string; background?: boolean; causedByRunId?: string | null; before: ReviewRow[] }) {
  const { db, state: reviewState } = ctx;
  let rows = await latestRows(db, t.id);
  let state = evaluate(rows);
  // BOS-4575: a changes-requested verdict is not waiting for reviews no agent can give (they wait on the owner):
  // skip those and send the work back, as for any failed round.
  if (state === "waiting" && changesRequestedWithNoAgentPending(rows)) {
    await skipPending(db, rows);
    rows = await latestRows(db, t.id);
    state = evaluate(rows);
  }
  if (state === "waiting") {
    const was = new Set(o.before.map((r) => r.id));
    if (reviewState.wake) await wakeReviewers(db, t, activeRows(rows).filter((r) => !was.has(r.id)), (id, i) => reviewState.wake!(id, i), [], o.causedByRunId);
    return { verdict: o.verdict, outcome: "waiting" as const, delivered: `recorded; waiting for the other reviews (${activeRows(rows).map((r) => r.kind).join(", ")})` };
  }
  if (state === "passed") {
    // BOS-1528: every approval must be on the same code. An earlier reviewer whose head differs from the newest approval's
    // reads again, unless only clean merges of main came in since (signoffCovers). Unstamped rows can't be compared.
    const stamped = rows.filter((r) => r.status === "approved" && r.head).sort((a, b) => (a.decidedAt?.getTime() ?? 0) - (b.decidedAt?.getTime() ?? 0));
    const newest = stamped.at(-1)?.head;
    if (newest) {
      const stale: ReviewRow[] = [];
      for (const r of stamped) {
        if (r.head === newest) continue;
        if (!(await this.signoffCovers(t.id, r.head!, newest).catch(() => null))?.covers) stale.push(r);
      }
      // Covered rows only saw clean merges of main since: restamp them to the newest head, so the round has one passed
      // head (passedHead and the merge pin would otherwise see mixed heads and send the ticket back at merge).
      if (!stale.length) for (const r of stamped) if (r.head !== newest) await db.update(reviewRequests).set({ head: newest }).where(eq(reviewRequests.id, r.id));
      if (stale.length) {
        const reopenedAt = new Date();
        for (const r of stale) await db.update(reviewRequests).set({ status: "pending", head: null, readHead: null, readOmitted: null, decidedAt: null, notes: null, createdAt: reopenedAt }).where(eq(reviewRequests.id, r.id));
        await record(db, { companyId: t.companyId, ticketId: t.id, kind: "review_reopened", summary: `The branch moved from ${stale.map((r) => r.head!.slice(0, 8)).join(", ")} to ${newest.slice(0, 8)} while the round was open, so ${stale.map((r) => (r.kind === "code" ? "the code" : `the ${r.kind}`)).join(" and ")} review${stale.length > 1 ? "s were" : " was"} reopened to read the newer code.` });
        const reopened = await latestRows(db, t.id);
        if (reviewState.wake) await wakeReviewers(db, t, activeRows(reopened).filter((r) => stale.some((s) => s.id === r.id)), (id, i) => reviewState.wake!(id, i), [], o.causedByRunId);
        return { verdict: o.verdict, outcome: "waiting" as const, delivered: `recorded; the branch moved since an earlier approval, so ${stale.length} review${stale.length > 1 ? "s were" : " was"} reopened` };
      }
    }
    const names = [...new Set(rows.filter((r) => r.status === "approved").map((r) => r.reviewerAgentId))];
    const label = names.length > 1 ? (await db.select({ name: agents.name }).from(agents).where(inArray(agents.id, names.filter((n): n is string => !!n)))).map((a) => a.name).join(" and ") : o.reviewer;
    return await this.approve(t, { reviewer: label, reviewerAgentId: o.reviewerAgentId, background: o.background, causedByRunId: o.causedByRunId });
  }
  await skipPending(db, rows);
  const failed = rows.filter((r) => r.status === "changes_requested");
  const text = failed.map((r) => r.notes).join("\n\n");
  const sent = await this.sendBackRound(t, { reviewer: failed.map((r) => (r.kind === "code" ? "the reviewer" : `the ${r.kind} reviewer`)).join(" and "), comments: failed.flatMap((r) => r.comments as ReviewComment[]), text, parts: failed.map((r) => ({ notes: r.notes ?? "", comments: r.comments as ReviewComment[] })), causedByRunId: o.causedByRunId });
  return sent;
}

/**
 * BOS-4575: a changes-requested verdict is written before settle() moves the ticket, so a restart or a failed
 * send-back can leave it in review for good, with no card and no send-back. Past a short grace, send it back the
 * same way settle() would; a ticket held by an open card (a review-loop escalation) is left to that card.
 * A resubmitted ticket whose new round has not opened yet (Being checked, held before review, or moved to review
 * since the verdict) still shows the old failed round: past the grace (from the move or from when its reviews were
 * free to open, if later), open the missed round the same way the move-to-review hook does (BOS-1958).
 */
export async function sweepStuckChangesRequested(this: ReviewSelf, ctx: ReviewCtx, now: Date, graceMs = 10 * 60_000): Promise<number> {
  const { db, deps } = ctx;
  const candidates = await db
    .select({ t: tickets })
    .from(tickets)
    .innerJoin(companies, eq(companies.id, tickets.companyId))
    .where(and(eq(tickets.systemState, "review"), eq(companies.paused, false)));
  let handled = 0;
  for (const { t } of candidates) {
    // BOS-1906 / BOS-3884: Being checked or held before review keeps the old round until the reviews reopen.
    if (t.checkHoldAt || t.reviewHeldAt) continue;
    const rows = await latestRows(db, t.id);
    const failed = rows.filter((r) => r.status === "changes_requested");
    if (!failed.length) continue;
    // A review an agent still holds can finish the round itself, and its settle() will send the work back.
    if (activeRows(rows).some((r) => !!r.reviewerAgentId)) continue;
    const since = Math.max(...failed.map((r) => (r.decidedAt ?? r.createdAt).getTime()));
    // BOS-1958 / BOS-4575: moved back to review after the verdict, so a fresh round should open.
    const resubmitted = t.stateChangedAt.getTime() > since;
    let from = since;
    if (resubmitted) {
      from = t.stateChangedAt.getTime();
      // BOS-3875: a long quick check (or a released same-files hold) frees the reviews later; run the grace from then.
      const [opened] = await db
        .select({ at: activity.at })
        .from(activity)
        .where(and(eq(activity.ticketId, t.id), inArray(activity.kind, ["check_passed_review_opened", OVERLAP_RETURN_KIND, RETEST_RELEASED_KIND])))
        .orderBy(desc(activity.at))
        .limit(1);
      if (opened && opened.at.getTime() > from) from = opened.at.getTime();
    }
    if (now.getTime() - from < graceMs) continue;
    // Any open card the ticket waits on holds it, whatever its tier (a CEO-tier review-loop card too).
    const [held] = await db
      .select({ id: decisions.id })
      .from(ticketDependencies)
      .innerJoin(decisions, eq(decisions.id, ticketDependencies.blockerDecisionId))
      .where(and(eq(ticketDependencies.blockedTicketId, t.id), eq(decisions.status, "open")))
      .limit(1);
    if (held) continue;
    if (await openSignoffCard(db, t.id)) continue;
    if (resubmitted) {
      // BOS-4575: the resubmitted ticket's new round never opened (a restart, or opening the reviews failed). Open it the
      // same way the hook does; never send the ticket back on its old verdict.
      if (await this.keptRound(t.id).catch(() => false)) continue;
      if (deps.openReviewRound) await deps.openReviewRound(t.id).catch(() => undefined);
      const opened = await latestRows(db, t.id);
      if (!opened.some((r) => r.status === "pending")) continue;
      await record(db, { companyId: t.companyId, ticketId: t.id, kind: "review_reopened", summary: "The ticket was moved back to review but its new review round never opened (a restart or a failed open), so Boss Man opened it." });
      handled++;
      continue;
    }
    await skipPending(db, rows);
    const result = await this.sendBackRound(t, {
      reviewer: failed.map((r) => (r.kind === "code" ? "the reviewer" : `the ${r.kind} reviewer`)).join(" and "),
      comments: failed.flatMap((r) => r.comments as ReviewComment[]),
      text: failed.map((r) => r.notes).join("\n\n"),
      parts: failed.map((r) => ({ notes: r.notes ?? "", comments: r.comments as ReviewComment[] })),
    });
    if (result.outcome === "escalated") continue;
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: "review_sent_back", summary: "A review asked for changes but the ticket was still in review, so Boss Man sent it back to the assignee." });
    handled++;
  }
  return handled;
}

/** Approval is final unless the owner signs off (R48); then it asks them. The CEO cannot stand in for that. */
export async function approve(this: ReviewSelf, ctx: ReviewCtx, t: typeof tickets.$inferSelect, o: { reviewer: string; reviewerAgentId?: string | null; background?: boolean; causedByRunId?: string | null }) {
  const { db, deps, state: reviewState } = ctx;
  const ticketId = t.id;
  // A reviewer's hold (BOS-808): the pass stands but nothing lands, asks the owner or starts a check until it is released.
  if (await openHold(db, ticketId)) return { verdict: "approved" as const, outcome: "held" as const, delivered: "passed; the merge is held by a reviewer and goes on once the hold is released" };
  // The head this round passed on (BOS-1173): a return to review on the same code keeps the round (keptRound).
  // The owner signs off a commit, not a ticket (DR-013). A runner that can't say the head never reuses a sign-off.
  let files: number | undefined;
  const head = await this.diff(ticketId).then(async (x) => {
    if (!x.staleBase) files = x.files.length;
    // Keep the files where the overlap warnings can read them without a runner call (BOS-1411, BOS-2179). Never fails a review.
    await recordDiffFiles(db, ticketId, x);
    return x.head || null;
  }, () => null);
  const needsOwnerSignoff = !!o.reviewerAgentId && ruleFor(await effectivePolicy(db, t), t.risk).ownerSignoff;
  // BOS-4454: never ask the owner to sign off a round that passedHead() will reject as soon as they click "Approve and merge"
  // (mixed heads, or a mix of stamped and unstamped approvals).
  const keepPreSignoffBounce = async (text: string) => {
    try {
      await db.insert(ticketMessages).values({ companyId: t.companyId, ticketId, author: "system", text });
    } catch (err) {
      console.warn(`bounce record for ticket ${ticketId} not kept: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  if (needsOwnerSignoff) {
    const rows = await latestRows(db, ticketId);
    const reviewedHead = await this.passedHead(t, rows).catch(() => null);
    if (!reviewedHead && hasInconsistentApprovedHeads(rows)) {
      const atHead = head ? ` (the branch is at ${head.slice(0, 8)})` : "";
      await record(db, { companyId: t.companyId, ticketId, kind: "merge_failed", summary: `Not sent for owner sign-off: the round's approvals were on different commits or one had no commit recorded${atHead}, so no sign-off card was raised and the ticket went back to its assignee.` });
      await keepPreSignoffBounce(`Boss Man sent this back before asking for owner sign-off: the round's approvals were on different commits (or one had no commit recorded)${atHead}. Check the work, then move the ticket back to review for a fresh round.`);
      const delivered = await this.sendBack(ticketId, `The reviews were approved, but on different commits (or one has no commit recorded), so no owner sign-off card was raised and nothing was merged${head ? `: the branch is at ${head.slice(0, 8)}` : ""}. Check the work, then move the ticket back to review for a fresh round.`, "Boss Man", o.causedByRunId);
      return { verdict: "approved" as const, outcome: "branch_changed" as const, delivered };
    }
  }
  await deps.loops.approved(ticketId, o.reviewer);
  await lineEvent(db, t, { event: "approved", by: o.reviewer, reviewerAgentId: o.reviewerAgentId ?? null });
  // BOS-1528: approvals are stamped by submit() with the head each reviewer approved; this read is for the sign-off card only.
  // Where the review policy says the owner signs off, an agent's approval asks them (R48).
  if (needsOwnerSignoff) {
    // One open sign-off card per ticket: this round replaces any older one (BOS-446).
    const prior = await priorSignoff(db, t, head);
    // A standing sign-off on an earlier commit also counts when only clean main merges came in since (BOS-734).
    if (!prior.reuse && head && prior.current && prior.current.head !== head && (await this.signoffCovers(ticketId, prior.current.head, head))?.covers) {
      prior.reuse = prior.current;
      await record(db, { companyId: t.companyId, agentId: o.reviewerAgentId, ticketId, kind: "signoff_carried", summary: `The owner's sign-off on ${prior.current.head.slice(0, 8)} still covers ${head.slice(0, 8)}: since then main was only merged in automatically, with no clashes and no new code from the ticket.` });
    }
    if (prior.reuse) {
      await record(db, { companyId: t.companyId, agentId: o.reviewerAgentId, ticketId, kind: "signoff_reused", summary: `The owner's sign-off from ${when(prior.reuse.at)} was reused: ${o.reviewer} approved the same commit ${head!.slice(0, 8)}, so it merges without asking again.` });
      return this.landApproved(ticketId, o);
    }
    // A real conflict with a branch ahead in the merge queue doesn't hold the card (BOS-1411): it adds a line
    // saying a sign-off now will likely need signing again. A read-only probe; nothing is linked.
    const conflicts = await this.mergeLineClashes(ticketId);
    const conflictsBecause = conflicts.length ? conflictNote(conflicts) : undefined;
    const id = await raiseSignoffCard(db, t, { reviewer: o.reviewer, reviewerAgentId: o.reviewerAgentId!, head, earlier: prior.earlier, files, ...(conflictsBecause ? { conflictsBecause } : {}) });
    await lineEvent(db, t, { event: "hold_started", hold: "sign_off", decisionId: id ?? null });
    return { verdict: "approved" as const, outcome: "owner_review" as const, delivered: `the owner reviews ${riskOf(t.risk)}-risk work; decision ${id}` };
  }
  // BOS-4290: the owner's own approval may end a named hold; look for old hold wording still in the company.
  if (!o.reviewerAgentId) {
    await notifyStaleHoldWording(db, {
      companyId: t.companyId,
      trigger: { action: "approval", ticketId: t.id, cardTitle: t.title },
      texts: [t.title, t.body, t.stateNote, t.plan, t.ceoPlan],
      wake: reviewState.wake ? (w) => reviewState.wake!(w.agentId, { reason: w.reason, note: w.note, priority: w.priority }) : undefined,
      now: new Date(),
    }).catch((err) => console.warn(`checking stale hold wording after the owner's approval failed: ${(err as Error).message}`));
  }
  return this.landApproved(ticketId, o);
}

/** The merge an approval starts. A merge that waits on another ticket (BOS-1173) is a normal outcome for the approver: held, not an error. */
export async function landApproved(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, o: { reviewer: string; background?: boolean; causedByRunId?: string | null }) {
  const { db } = ctx;
  try {
    if (o.background) return { verdict: "approved" as const, outcome: "landing" as const, delivered: null, landing: await this.startLanding(ticketId, o.reviewer, o.causedByRunId) };
    return { verdict: "approved" as const, ...(await this.landVisible(ticketId, o.reviewer, o.causedByRunId)) };
  } catch (err) {
    const h = err instanceof ReviewHeldError ? await openHold(db, ticketId) : null;
    if (h && !h.reviewerAgentId) return { verdict: "approved" as const, outcome: "held" as const, delivered: (err as Error).message };
    throw err;
  }
}

/** Changes requested: a review that keeps coming back goes to the owner instead of another round (R49). */
export async function sendBackRound(this: ReviewSelf, ctx: ReviewCtx, t: typeof tickets.$inferSelect, o: { reviewer: string; comments: ReviewComment[]; text: string; parts?: { notes: string; comments: ReviewComment[] }[]; causedByRunId?: string | null }) {
  const { deps } = ctx;
  const round = await deps.loops.reviewRound({ ticketId: t.id, reviewer: o.reviewer, comments: o.comments, message: o.text, parts: o.parts });
  if (round.escalated) return { verdict: "changes_requested" as const, outcome: "escalated" as const, delivered: `held: the review looks stuck, so the CEO (or the owner, if the CEO can't settle it) decides what happens next (decision ${round.escalated})`, message: o.text, round: round.round };
  const delivered = await this.sendBack(t.id, o.text, o.reviewer, o.causedByRunId);
  return { verdict: "changes_requested" as const, outcome: "sent_back" as const, delivered, message: o.text, round: round.round };
}

/**
 * BOS-1958: the author moved a ticket that is still in review back to review. Each reviewer in the open round who asked for
 * changes is asked again when the branch head differs from the one their verdict was given on (a verdict with no recorded
 * head counts as changed). Approved reviews are left alone. Returns the reviewers' names.
 */
export async function reAskChangesRequested(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, companyId: string, causedByRunId?: string | null): Promise<string[]> {
  const { db, state: reviewState, ticketWithRepo } = ctx;
  const { t } = await ticketWithRepo(ticketId, companyId);
  if (t.systemState !== "review") return [];
  const rows = await latestRows(db, ticketId);
  const asked = rows.filter((r) => r.status === "changes_requested" && r.reviewerAgentId);
  if (!asked.length) return [];
  const head = await this.diff(ticketId).then((x) => x.head || null, () => null);
  const again = asked.filter((r) => !r.head || !head || r.head !== head);
  if (!again.length) return [];
  // BOS-4603: this is a fresh ask of the same round's row, so its clock restarts here; the runs from the
  // earlier asks ended with their own verdicts and must not count against this one as no verdict.
  const askedAgainAt = new Date();
  for (const r of again) await db.update(reviewRequests).set({ status: "pending", head: null, readHead: null, readOmitted: null, decidedAt: null, notes: null, comments: [], createdAt: askedAgainAt }).where(eq(reviewRequests.id, r.id));
  const names = await db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, again.map((r) => r.reviewerAgentId!)));
  await record(db, { companyId: t.companyId, ticketId, kind: "review_reopened", summary: `The author moved the ticket to review again, so ${names.map((n) => n.name).join(" and ")} ${names.length > 1 ? "are" : "is"} asked to look again.` });
  const reopened = await latestRows(db, ticketId);
  if (reviewState.wake) await wakeReviewers(db, t, activeRows(reopened).filter((r) => again.some((a) => a.id === r.id)), (id, i) => reviewState.wake!(id, i), [], causedByRunId);
  return names.map((n) => n.name);
}

/** The CEO sets the order of a ticket's reviews, for when one depends on another. */
export async function sequence(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, order: string[], byAgentId: string, companyId: string) {
  const { db, state: reviewState, ticketWithRepo } = ctx;
  const { t } = await ticketWithRepo(ticketId, companyId);
  const woken = await setReviewOrder(db, t, order, byAgentId);
  if (reviewState.wake) await wakeReviewers(db, t, woken, (id, i) => reviewState.wake!(id, i));
  return woken.length;
}

/** The CEO overrules a "changes requested", with a reason kept on the ticket. Owner sign-off still applies. */
export async function overrule(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, input: { kind: string; reason: string; byAgentId: string; companyId: string; causedByRunId?: string | null; background?: boolean }) {
  const { db, deps, ticketWithRepo } = ctx;
  const { t } = await ticketWithRepo(ticketId, input.companyId);
  if (t.systemState === "done") throw new ReviewError(409, "That ticket is already done.");
  if (t.systemState === "blocked") throw new ReviewError(409, "That ticket is waiting on a decision from the owner.");
  const rows = await latestRows(db, ticketId);
  const row = rows.find((r) => r.kind === input.kind && r.status === "changes_requested");
  if (!row) throw new ReviewError(409, `There's no ${input.kind} review asking for changes on that ticket.`);
  if (!input.reason.trim()) throw new ReviewError(422, "Give the reason you're overruling it.");
  // BOS-4900: overruling a changes-requested review cannot move an unapproved plan-first ticket back into review.
  if (t.systemState !== "review" && needsPlanApproval(t, "review", { by: input.byAgentId })) throw new ReviewError(409, PLAN_APPROVAL_REFUSAL);
  const before = activeRows(rows);
  await decide(db, row.id, { status: "overruled", overruledByAgentId: input.byAgentId, overruleReason: input.reason.trim() });
  await refreshSignoffWhy(db, t.id);
  await record(db, { companyId: t.companyId, agentId: input.byAgentId, ticketId, kind: "review_overruled", summary: `The CEO overruled the ${input.kind} review's changes requested: ${input.reason.trim()}` });
  await reviveSkipped(db, rows);
  const after = await latestRows(db, ticketId);
  // Reviews that never ran now have to: the ticket goes back into review for them.
  if (evaluate(after) === "waiting" && t.systemState !== "review") await deps.work.updateTicket(ticketId, { state: "review", overLimit: true, byAgentId: input.byAgentId });
  return this.settle(t, { verdict: "approved", reviewer: "the CEO", reviewerAgentId: input.byAgentId, background: input.background, causedByRunId: input.causedByRunId, before });
}

/**
 * Whether the owner's sign-off on `signed` still covers the branch head: only clean automatic merges of the
 * default branch came in since (BOS-734, DR-038). The runner works it out from git; null when it can't say,
 * which every caller reads as "does not cover".
 */
export async function signoffCovers(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, signed: string, head?: string): Promise<SignoffCover | null> {
  const { db, deps, ticketWithRepo } = ctx;
  try {
    const { t, repoUrl, defaultBranch } = await ticketWithRepo(ticketId);
    if (!repoUrl || !t.branch) return null;
    const [runner] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, t.companyId));
    if (!runner || !deps.runners.isConnected(runner.id) || !deps.runners.can(runner.id, "signoff-covers")) return null;
    const r = await deps.runners.request<Partial<SignoffCover>>(runner.id, (requestId) => ({ type: "workspace.covers", requestId, projectId: t.projectId, ticketId: t.id, target: defaultBranch, signed, ...(head && /^[0-9a-f]{7,64}$/.test(head) ? { head } : {}) }), 20_000);
    if (typeof r?.covers !== "boolean") return null;
    return { covers: r.covers, reason: r.reason ?? "", newCommits: r.newCommits ?? 0, handMerges: r.handMerges ?? 0 };
  } catch {
    return null;
  }
}

/**
 * Before an owner's "Approve and merge" press: null when the card's commit still stands (it is the branch head,
 * or only clean main merges came in), otherwise the plain reason it can't, after replacing the card with one for
 * the current head. The owner is never left holding a card that is bound to fail (BOS-734).
 */
export async function signoffStale(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, cardHead: string): Promise<string | null> {
  const head = await this.diff(ticketId).then((x) => x.head || null, () => null);
  if (!head || head === cardHead) return null;
  const c = await this.signoffCovers(ticketId, cardHead, head);
  if (c?.covers) return null;
  // The runner couldn't say: keep the card, refuse the press, nothing is replaced or merged.
  if (!c) return `The branch changed after this card was raised (${cardHead.slice(0, 8)} is now ${head.slice(0, 8)}) and Boss Man couldn't check what came in right now, so nothing was merged. Try again in a few minutes.`;
  // New code of the ticket's own: the reviewers haven't seen it, so no new card until they pass it again (security review, BOS-734).
  return this.withdrawStaleSignoff(ticketId, cardHead, head, c.reason || "new code came in");
}

/** Withdraws a sign-off card for older code and sends the ticket back for a new review round; the next round raises the new card. */
export async function withdrawStaleSignoff(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, cardHead: string, head: string, why: string): Promise<string> {
  const { db, ticketWithRepo } = ctx;
  const { t } = await ticketWithRepo(ticketId);
  await supersedeSignoffs(db, t.id, { by: "system", note: `The branch changed after the card was raised (${why}).`, at: new Date().toISOString() });
  await record(db, { companyId: t.companyId, ticketId: t.id, kind: "signoff_card_moved", summary: `The sign-off card was for ${cardHead.slice(0, 8)} but the branch is at ${head.slice(0, 8)} (${why}), so it was withdrawn and the ticket sent back for a new review.` });
  await this.sendBack(t.id, `The owner's sign-off card was for ${cardHead.slice(0, 8)}, but the branch is now at ${head.slice(0, 8)} (${why}). The card was withdrawn. Make sure the work is committed, then move the ticket back to review for a new review round and sign-off.`, "Boss Man");
  return `The branch changed after this card was raised (${why}), so it can't be merged as it stands. The card was withdrawn and the ticket sent back for a new review; a new card comes once the reviewers have passed the current code.`;
}

/** Moves the ticket back to in progress and gives the agent the review. */
export async function sendBack(this: ReviewSelf, ctx: ReviewCtx, ticketId: string, text: string, reviewer: string, causedByRunId?: string | null) {
  const { db, deps, ticketWithRepo, tellAgent } = ctx;
  const { t } = await ticketWithRepo(ticketId);
  // BOS-4636: Boss Man's own sign-off/merge send-backs are marked structurally, so the stuck-work ledger skips them;
  // a reviewer's changes-requested send-back is met by the review record, and an owner's or agent's move still raises it.
  const bossMan = reviewer === "Boss Man";
  await deps.work.updateTicket(ticketId, {
    state: "in_progress",
    overLimit: true,
    internal: true,
    ...(bossMan ? { moveReason: "Boss Man sent this back: a new review round is needed", moveDetail: sendBackDetail("new review round needed") } : {}),
  });
  // BOS-4580: an older queued "unblocked" wake would start the author on the old "you need to do nothing" note and
  // could overtake this review wake. Drop it so the next run opens with the changes asked for; a card answer it was
  // carrying is kept and joined into the review wake's note, uncut, so nothing the author was told is lost.
  const carried = (await dropQueuedUnblockedWakes(db, t.assigneeAgentId, ticketId, { carryAnswers: true }).catch(() => ({ dropped: 0, carried: [] as string[] }))).carried;
  // BOS-4575: a card for this ticket (owner sign-off or "no agent can review") is stale the moment it leaves review.
  await supersedeSignoffs(db, ticketId, { by: "system", note: "The ticket went back to its assignee for changes.", at: new Date().toISOString() });
  const fullText = carried.length ? `${text}\n\n${carried.join("\n\n")}` : text;
  return tellAgent({ ...t, systemState: "in_progress" }, fullText, "review", causedByRunId);
}

/**
 * A stalled-review card's action (BOS-404, BOS-426, BOS-433 fix B): the review the card names is still
 * open, so do what the CEO or owner chose and record it on the ticket. Returns false when the review
 * has moved on (a verdict landed, the round changed, the ticket left review), so the card can be kept open.
 */
export async function reviewStall(this: ReviewSelf, rctx: ReviewCtx, ctx: Extract<DecisionContext, { type: "review_stall" }>, answer: string, byAgentId: string | null): Promise<boolean> {
  // The shared context is `rctx` here, not `ctx`: the card's own context keeps the name `ctx` it had in review.ts.
  const { db, state: reviewState } = rctx;
  const [t] = await db.select().from(tickets).where(eq(tickets.id, ctx.ticketId));
  if (!t || t.systemState !== "review") return false;
  const [r] = await db.select().from(reviewRequests).where(and(eq(reviewRequests.id, ctx.reviewId), eq(reviewRequests.ticketId, t.id)));
  if (!r || r.status !== "pending") return false;
  const [who] = await db.select({ name: agents.name }).from(agents).where(eq(agents.id, ctx.reviewerAgentId));
  const [by] = byAgentId ? await db.select({ name: agents.name }).from(agents).where(eq(agents.id, byAgentId)) : [];
  const actor = by?.name ?? "The owner";
  if (answer === TAKE_REVIEW) {
    // The CEO who took it is the reviewer now; a verdict from them is their own call.
    if (!byAgentId) return false;
    await db.update(reviewRequests).set({ reviewerAgentId: byAgentId }).where(eq(reviewRequests.id, r.id));
    await record(db, { companyId: t.companyId, agentId: byAgentId, ticketId: t.id, kind: "review_handover", summary: `${actor} took the ${r.kind} review from ${who?.name ?? "the reviewer"}.` });
    if (reviewState.wake) await wakeReviewers(db, t, [{ ...r, reviewerAgentId: byAgentId }], (id, i) => reviewState.wake!(id, i));
    return true;
  }
  if (answer === REASSIGN_REVIEW) {
    const rule = ruleFor(await effectivePolicy(db, t), t.risk);
    const ref = slotRef(rule, r.kind as ReviewSlot);
    const [to] = ref ? (await otherReviewers(db, t, r.kind as ReviewSlot, ref, [r.reviewerAgentId ?? ""])).filter((a) => a.id !== byAgentId) : [];
    if (!to) throw new ReviewError(409, "No other qualified reviewer is free to take it. Take it yourself, send it back to the author, or leave it another hour.");
    await db.update(reviewRequests).set({ reviewerAgentId: to.id }).where(eq(reviewRequests.id, r.id));
    await record(db, { companyId: t.companyId, agentId: byAgentId, ticketId: t.id, kind: "review_handover", summary: `${actor} gave the ${r.kind} review to ${to.name}, from ${who?.name ?? "the reviewer"}.` });
    if (reviewState.wake) await wakeReviewers(db, t, [{ ...r, reviewerAgentId: to.id }], (id, i) => reviewState.wake!(id, i));
    return true;
  }
  if (answer === SEND_BACK_FOR_MERGE) {
    await skipPending(db, [r]);
    await record(db, { companyId: t.companyId, agentId: byAgentId, ticketId: t.id, kind: "review_stall", summary: `${actor} sent the ticket back: ${who?.name ?? "the reviewer"} never gave the ${r.kind} review.` });
    await this.sendBack(t.id, `${actor} sent this back because the ${r.kind} review never got a verdict. Check the branch still merges cleanly with the default branch (a stale branch can block a reviewer), bring it up to date, then move the ticket back to review.`, actor);
    return true;
  }
  if (answer === WAIT_ANOTHER_HOUR) {
    // Nothing now, but the sweep must know it was left: it skips this review until the quiet time has
    // passed again, so the same card isn't raised within a minute (BOS-426, BOS-433 fix B). Both the
    // ticket's own line and the marker the sweep reads are written here.
    await record(db, { companyId: t.companyId, agentId: byAgentId, ticketId: t.id, kind: "review_stall", summary: `${actor} left the ${r.kind} review another hour with ${who?.name ?? "the reviewer"}.` });
    await recordReviewWait(db, { companyId: t.companyId, ticketId: t.id, reviewId: r.id, at: new Date(), agentId: byAgentId });
    return true;
  }
  return false;
}

/**
 * The head a passed round approved (BOS-1173): the one head its approvals were stamped with, or, for a round from
 * before heads were kept, the owner's standing sign-off on it when that came after the round. Null when unknown.
 */
export async function passedHead(this: ReviewSelf, ctx: ReviewCtx, t: typeof tickets.$inferSelect, rows: ReviewRow[]): Promise<string | null> {
  const { db } = ctx;
  const approved = rows.filter((r) => r.status === "approved");
  const heads = [...new Set(approved.map((r) => r.head).filter((h): h is string => !!h))];
  if (heads.length === 1 && approved.every((r) => r.head)) return heads[0]!;
  if (heads.length) return null;
  const since = Math.max(...rows.map((r) => (r.decidedAt ?? r.createdAt).getTime()));
  const prior = await priorSignoff(db, t, null);
  return prior.current?.head && new Date(prior.current.at).getTime() >= since ? prior.current.head : null;
}

/**
 * Whether a round already passed this branch head as it is now (BOS-1173): the same commit, or one that only took
 * clean merges of main since (DR-038). Null when it can't be told (no passed head, the runner didn't answer).
 */
export async function passedThisHead(this: ReviewSelf, ctx: ReviewCtx, t: typeof tickets.$inferSelect, rows: ReviewRow[]): Promise<{ head: string; how: string } | null> {
  const { db } = ctx;
  if (!rows.length || evaluate(rows) !== "passed") return null;
  // Every kind the ticket's risk asks for now must be among the passes: a risk raised since needs its new review.
  const rule = ruleFor(await effectivePolicy(db, t), t.risk);
  const wanted = ["code", ...REVIEW_KINDS.filter((k) => rule.kinds?.[k])];
  if (wanted.some((k) => !rows.some((r) => r.kind === k && (r.status === "approved" || r.status === "overruled")))) return null;
  const passed = await this.passedHead(t, rows);
  if (!passed) return null;
  const head = await this.diff(t.id).then((d) => d.head || null, () => null);
  if (!head) return null;
  if (head === passed) return { head, how: "the same commit" };
  const c = await this.signoffCovers(t.id, passed, head);
  return c?.covers ? { head, how: `${passed.slice(0, 8)} with only clean merges of main since` } : null;
}

/**
 * A ticket moved into review (BOS-1173, DR-053 point 6): true when its last round already passed this exact code,
 * so that round's approvals and the owner's sign-off stand and no new round is opened. The merge then goes on as
 * for any approved ticket (held if it waits on a fix). False opens a new round, as before, whenever anything is
 * unknown or changed.
 */
export async function keptRound(this: ReviewSelf, ctx: ReviewCtx, ticketId: string): Promise<boolean> {
  const { db, approvedAndWaiting } = ctx;
  const [t] = await db.select().from(tickets).where(eq(tickets.id, ticketId));
  if (!t || t.systemState !== "review") return false;
  const rows = await latestRows(db, ticketId);
  const same = await this.passedThisHead(t, rows);
  if (!same) return false;
  await record(db, { companyId: t.companyId, ticketId, kind: "review_kept", summary: `Back in review on ${same.head.slice(0, 8)}, which round ${rows[0]!.round} already passed (${same.how}), so those approvals and any sign-off stand and no new review round was opened.` });
  if (await approvedAndWaiting(ticketId)) await this.startLanding(ticketId, "Boss Man (back in review on code its reviews already passed)").catch(() => undefined);
  return true;
}

/**
 * A round opened on code an earlier round already passed, with no verdict in it yet (BOS-1173): it is withdrawn, so
 * nobody reviews the same code again, and the merge goes on from the earlier pass. Rounds with any verdict are left
 * to finish. Each ticket's round is judged once per server run (`judged`), so a changed head isn't asked about again.
 */
export async function withdrawRepeatRounds(this: ReviewSelf, ctx: ReviewCtx, judged: Set<string>): Promise<string[]> {
  const { db, deps, approvedAndWaiting } = ctx;
  if (deps.isLeader && !deps.isLeader()) return [];
  const inReview = await db.select().from(tickets).where(eq(tickets.systemState, "review"));
  const out: string[] = [];
  for (const t of inReview) {
    const rows = await latestRows(db, t.id);
    const round = rows[0]?.round ?? 0;
    if (round < 2 || rows.some((r) => r.status !== "pending") || judged.has(`${t.id}:${round}`)) continue;
    judged.add(`${t.id}:${round}`);
    const before = await db.select().from(reviewRequests).where(and(eq(reviewRequests.ticketId, t.id), eq(reviewRequests.round, round - 1)));
    const same = await this.passedThisHead(t, before);
    if (!same) continue;
    const gone = await db.delete(reviewRequests).where(and(eq(reviewRequests.ticketId, t.id), eq(reviewRequests.round, round), eq(reviewRequests.status, "pending"))).returning({ id: reviewRequests.id });
    if (!gone.length) continue;
    await record(db, { companyId: t.companyId, ticketId: t.id, kind: "review_kept", summary: `Review round ${round} was withdrawn before anyone gave a verdict: the branch is still at ${same.head.slice(0, 8)}, which round ${round - 1} passed (${same.how}). Those approvals and any sign-off stand.` });
    out.push(t.id);
    if (await approvedAndWaiting(t.id)) await this.startLanding(t.id, "Boss Man (a repeat review round on unchanged code was withdrawn)").catch(() => undefined);
  }
  return out;
}

/**
 * Refuses a merge the owner hasn't signed off when the policy needs it (BOS-503, DR-021). `head` null: any
 * recorded sign-off for this round will do (the early check); a string: the sign-off must cover that commit,
 * and "" (the runner couldn't say) passes only an owner's own approval, which covers what is there now.
 */
export async function requireSignoff(this: ReviewSelf, ctx: ReviewCtx, t: typeof tickets.$inferSelect, head: string | null, because?: string) {
  const { db } = ctx;
  const d = await derivedSignoff(db, t, head || null);
  if (d.state === "not_needed") {
    // BOS-4024 (Dougal's round-1 finding): a risk the policy doesn't ask the owner to sign off can still have reviews no
    // agent could take. Landing past them would merge code nobody reviewed. This is the owner's wait, not a gate fault:
    // raise the one card and treat it as a sign-off wait, so no retry card or "merges keep failing" alert is raised.
    const held = (await latestRows(db, t.id)).filter((r) => r.status === "pending" && !r.reviewerAgentId);
    if (held.length) {
      await restoreNoReviewerCard(db, t, new Date(), async () => head || null);
      throw new SignoffPendingError();
    }
    return;
  }
  if (d.state === "signed_off" && (head === null || head === "" || d.head === null || d.head === head)) {
    // No commit was read (the runner was away or its diff failed): a failed prep, never a different commit.
    // land() asks again like for a runner that went away; the sign-off is not in question (BOS-1396).
    if (head === "" && d.head !== null) throw new RunnerGone("The runner didn't say which commit would merge.");
    return;
  }
  if (d.state === "waiting" && head) {
    // Signed off for another commit, with no new review since: the code changed under the sign-off, and nobody
    // reviewed what would merge now. Refuse in plain sight (the merge card that follows lets the owner send it back).
    const was = await derivedSignoff(db, t, null);
    if (was.state === "signed_off" && was.head && was.head !== head) {
      // Only clean automatic merges of the default branch since: the sign-off still covers it (BOS-734, DR-038).
      const c = await this.signoffCovers(t.id, was.head, head);
      if (c?.covers) {
        await record(db, { companyId: t.companyId, ticketId: t.id, kind: "signoff_carried", summary: `The owner's sign-off on ${was.head.slice(0, 8)} still covers ${head.slice(0, 8)}: since then main was only merged in automatically, with no clashes and no new code from the ticket.` });
        return;
      }
    }
    if (was.state === "signed_off" && was.head && was.head !== head) throw new ReviewError(409, `The owner signed off commit ${was.head.slice(0, 8)}, but the branch is now at ${head.slice(0, 8)}, so nothing was merged. Send it back for a new review and sign-off.`);
  }
  if (d.state === "waiting") {
    // BOS-4454: never raise an owner sign-off card on a round passedHead() will reject (mixed or partly unstamped heads).
    const rows = await latestRows(db, t.id);
    if (hasInconsistentApprovedHeads(rows)) {
      throw new ReviewError(409, "The reviews were approved on different commits (or one has no commit recorded), so no sign-off card was raised.");
    }
    // Raise its card if it went missing; either way the owner's answer is what starts the merge.
    await restoreSignoffCard(db, t, "a merge was about to start without it", head || null, because);
    throw new SignoffPendingError();
  }
  if (d.state === "reviews_pending") {
    // BOS-4024: when the only reviews still open are ones no agent could take (held by the owner), this is the owner's
    // wait, not a gate fault: raise the one card they need and treat it as a sign-off wait. Otherwise a merge attempt
    // raised a fresh retry card and a "merges keep failing" alert each time, with no card to answer the review itself.
    const pending = (await latestRows(db, t.id)).filter((r) => r.status === "pending");
    if (pending.length && pending.every((r) => !r.reviewerAgentId)) {
      await restoreNoReviewerCard(db, t, new Date(), async () => head || null);
      throw new SignoffPendingError();
    }
    throw new ReviewError(409, "This ticket needs the owner's sign-off and its reviews aren't all in, so it wasn't merged.");
  }
  // Signed off, but for another commit: the code changed after the owner approved it.
  throw new ReviewError(409, `The owner signed off commit ${d.head!.slice(0, 8)}, but ${head!.slice(0, 8)} would merge, so nothing was merged. It needs a new review and sign-off.`);
}
