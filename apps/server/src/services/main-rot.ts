/**
 * BOS-3567: notice when main breaks between merges. Rules A and C of the 4 Dec cock-ups answer
 * (engineering/architecture/cock-ups-answer-4-dec-1440-…); rule B (the re-run's result sets main red) is in check-queue.ts
 * mainTipResult, next to the tip check it extends.
 *
 *  A. A check fails on a test file its ticket's branch doesn't touch, and a check of a second ticket failed on the same file
 *     within 60 minutes (its branch doesn't touch it either): one re-run of only those files on main's tip is queued, at the
 *     front of the line. At most one per file and main commit an hour, and none while main is already red.
 *  C. While main is red, or while such a re-run of the files is still to report, a quick check of a ticket waiting in "Being
 *     checked" whose only failing test files are main's is main's fault: the ticket is not sent back and keeps its place. When
 *     main is green again its quick check runs again, at its old place in line. At the merge gate the same failure holds the
 *     approved ticket instead of sending it back (merge-attempt.ts).
 */
import { and, desc, eq, gte, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { MainLogResult, RunnerCommand } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, checkJobs, projects, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { checkQueue, type CheckJob } from "./check-queue.js";
import { knownDiffFiles } from "./review-holds.js";
import { allWithin, CHECK_MAIN_FAULT_KIND, failingTestFiles, isMainRerun, MAIN_RED_KIND, MAIN_RERUN_MARK, MAIN_RERUN_QUEUED_KIND, mainRerunCommand, mainRerunFiles, sameFile, SUSPECT_WINDOW_MS } from "./main-rerun.js";
import { RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS } from "./runners.js";

/** The activity kind check-failure-key.ts records every failed check under (kept here as a literal so this file imports nothing from it). */
const CHECK_FAILURE_KIND = "check_failure_key";

/** BOS-4520: a small clock-skew margin when deciding which main commits are newer than a merge check's start. */
export const MAIN_GAINED_CLOCK_SKEW_MS = 60_000;

type MainLogCaller = {
  can(runnerId: string, feature: string): boolean;
  request<T>(runnerId: string, build: (requestId: string) => RunnerCommand, timeoutMs?: number): Promise<T>;
};

/**
 * BOS-4520: the files main's newest first-parent commits touched since `since`, or null when that can't be told (a runner
 * without "main-log", an empty or failed read, more than 20 new commits, or a commit whose files couldn't be read). A known
 * empty list means main gained no commits since `since`.
 */
export async function mainGainedFilesSince(runners: MainLogCaller, runnerId: string, projectId: string, target: string, since: Date): Promise<string[] | null> {
  if (!runners.can(runnerId, "main-log")) return null;
  try {
    const ask = (filesFor?: string[]) =>
      runners.request<MainLogResult>(runnerId, (requestId) => ({ type: "workspace.mainLog", requestId, projectId, target, max: 200, ...(filesFor?.length ? { filesFor } : {}) }), RUNNER_WORKSPACE_REQUEST_TIMEOUT_MS);
    const log = await ask();
    const commits = log?.commits ?? [];
    if (!commits.length) return null;
    const cutoff = since.getTime() - MAIN_GAINED_CLOCK_SKEW_MS;
    const fresh = commits.filter((c) => {
      const at = Date.parse(c.at);
      return Number.isFinite(at) && at >= cutoff;
    });
    if (!fresh.length) return [];
    if (fresh.length > 20) return null;
    const withFiles = await ask(fresh.map((c) => c.sha));
    const files = new Map((withFiles?.commits ?? []).filter((c) => Array.isArray(c.files)).map((c) => [c.sha, c.files!]));
    const out: string[] = [];
    for (const c of fresh) {
      const touched = files.get(c.sha);
      if (!touched) return null;
      out.push(...touched);
    }
    return out;
  } catch {
    return null;
  }
}

/** Main's tip for a project: its newest recorded merge commit and the ticket that made it (the same reading as mainTipResult). */
export async function mainTip(db: Db, projectId: string): Promise<{ commit: string; ticketId: string } | null> {
  const [tip] = await db
    .select({ commit: tickets.mergeCommit, id: tickets.id })
    .from(tickets)
    .where(and(eq(tickets.projectId, projectId), isNotNull(tickets.mergeCommit)))
    .orderBy(desc(tickets.mergedAt))
    .limit(1);
  return tip?.commit ? { commit: tip.commit, ticketId: tip.id } : null;
}

/** The test files among `files` that this ticket's branch does not change. Unknown changed files: none (nothing pinned on a guess). */
async function untouched(db: Db, ticketId: string, files: string[]): Promise<string[]> {
  const changed = await knownDiffFiles(db, ticketId);
  if (!changed) return [];
  return files.filter((f) => !changed.some((p) => sameFile(p, f)));
}

/** Main re-runs of this project still queued or running. */
async function liveReruns(db: Db, projectId: string): Promise<CheckJob[]> {
  const rows = await db
    .select()
    .from(checkJobs)
    .where(and(eq(checkJobs.projectId, projectId), inArray(checkJobs.state, ["queued", "running"]), sql`${checkJobs.command} like ${`${MAIN_RERUN_MARK}%`}`));
  return rows.filter(isMainRerun);
}

/**
 * Rule A. Called after a failed check is recorded (check-failure-key noteCheckFailure, which records `tests` on the row). Returns
 * the queued re-run job, or null when nothing was queued. Never throws for the caller: errors come back as null.
 */
export async function suspectMain(db: Db, t: { id: string; companyId: string; projectId: string }, tests: string[], at = new Date()): Promise<CheckJob | null> {
  const mine = await untouched(db, t.id, tests);
  if (!mine.length) return null;
  const [p] = await db.select({ s: projects.mainState }).from(projects).where(eq(projects.id, t.projectId));
  if (!p || p.s === "red") return null;
  // The other tickets of this project that failed on one of these files in the last hour, whose branches don't touch it either.
  const rows = await db
    .select({ ticketId: activity.ticketId, detail: activity.detail })
    .from(activity)
    .innerJoin(tickets, eq(tickets.id, activity.ticketId))
    .where(and(eq(activity.companyId, t.companyId), eq(activity.kind, CHECK_FAILURE_KIND), gte(activity.at, new Date(at.getTime() - SUSPECT_WINDOW_MS)), eq(tickets.projectId, t.projectId)));
  // not state: per-call locals (the suspect files, and each other ticket's changed files read once).
  const suspect = new Set<string>();
  const seen = new Map<string, string[]>();
  for (const r of rows) {
    if (!r.ticketId || r.ticketId === t.id) continue;
    const theirs = ((r.detail ?? {}) as { tests?: unknown }).tests;
    if (!Array.isArray(theirs)) continue;
    const shared = mine.filter((f) => theirs.some((o) => typeof o === "string" && sameFile(o, f)));
    if (!shared.length) continue;
    const free = seen.get(r.ticketId) ?? (await knownDiffFiles(db, r.ticketId)) ?? null;
    if (!free) continue;
    seen.set(r.ticketId, free);
    for (const f of shared) if (!free.some((c) => sameFile(c, f))) suspect.add(f);
  }
  if (!suspect.size) return null;
  const tip = await mainTip(db, t.projectId);
  if (!tip) return null;
  // One re-run per file and main commit an hour: a live one, or one that ended within the hour, already answers.
  const recent = await db
    .select({ command: checkJobs.command, commit: checkJobs.commit })
    .from(checkJobs)
    .where(and(eq(checkJobs.projectId, t.projectId), eq(checkJobs.commit, tip.commit), sql`${checkJobs.command} like ${`${MAIN_RERUN_MARK}%`}`, or(inArray(checkJobs.state, ["queued", "running"]), gte(checkJobs.endedAt, new Date(at.getTime() - SUSPECT_WINDOW_MS)))));
  const asked = recent.flatMap((r) => mainRerunFiles(r.command));
  const files = [...suspect].filter((f) => !asked.some((a) => sameFile(a, f))).sort();
  if (!files.length) return null;
  const { job } = await checkQueue(db).enqueue({
    companyId: t.companyId,
    projectId: t.projectId,
    // The job belongs to the ticket whose merge made main's tip: a merged ticket, so nothing settles or wakes on it (app.ts onEnded).
    ticketId: tip.ticketId,
    kind: "pre_review",
    scope: "quick",
    commit: tip.commit,
    // Not a real tree: a fresh key, so no earlier pass on main's tree answers it (the test may have broken with the clock since).
    tree: `main-rerun:${tip.commit}:${at.toISOString()}`,
    command: mainRerunCommand(files, at),
    priority: 0,
    requestedBy: null,
  });
  await record(db, {
    companyId: t.companyId,
    ticketId: t.id,
    kind: MAIN_RERUN_QUEUED_KIND,
    summary: `Two tickets failed the same test that neither branch changes (${files.join(", ").slice(0, 300)}), so Boss Man re-runs it on main (${tip.commit.slice(0, 12)}) at the front of the line. If it fails there too, main is marked red and nobody is sent back for it.`,
    detail: { projectId: t.projectId, files, commit: tip.commit, jobId: job.id },
    at,
  });
  return job;
}

/** Main's red files: the test files named when main last turned red (since main_state_since). Null when main isn't red. */
export async function mainRedFiles(db: Db, projectId: string): Promise<string[] | null> {
  const [p] = await db.select({ s: projects.mainState, since: projects.mainStateSince, companyId: projects.companyId }).from(projects).where(eq(projects.id, projectId));
  if (!p || p.s !== "red") return null;
  const [row] = await db
    .select({ detail: activity.detail })
    .from(activity)
    .where(and(eq(activity.companyId, p.companyId), eq(activity.kind, MAIN_RED_KIND), sql`${activity.detail}->>'projectId' = ${projectId}`, p.since ? gte(activity.at, p.since) : undefined))
    .orderBy(desc(activity.at))
    .limit(1);
  const files = ((row?.detail ?? {}) as { files?: unknown }).files;
  return Array.isArray(files) ? files.filter((f): f is string => typeof f === "string") : [];
}

/** Whether this failure is main's: every failing test file is one of main's red files and the branch changes none of them. */
export async function redCovers(db: Db, t: { id: string; projectId: string }, tests: string[]): Promise<boolean> {
  if (!tests.length) return false;
  const red = await mainRedFiles(db, t.projectId);
  if (!red || !allWithin(tests, red)) return false;
  return (await untouched(db, t.id, tests)).length === tests.length;
}

export type MainFault = "red" | "rerun" | "again" | null;

async function recordOnce(db: Db, t: { id: string; companyId: string }, job: CheckJob, why: "red" | "rerun", summary: string, files: string[]): Promise<void> {
  const [had] = await db
    .select({ id: activity.id })
    .from(activity)
    .where(and(eq(activity.ticketId, t.id), eq(activity.kind, CHECK_MAIN_FAULT_KIND), sql`${activity.detail}->>'jobId' = ${job.id}`, sql`${activity.detail}->>'why' = ${why}`))
    .limit(1);
  if (!had) await record(db, { companyId: t.companyId, ticketId: t.id, kind: CHECK_MAIN_FAULT_KIND, summary, detail: { jobId: job.id, why, files } });
}

/**
 * Rule C for a held quick check (check-hold settle). For the ticket's failed quick check `job`:
 *  - "red": main is red and every failing test file is main's: recorded once as main's fault; the ticket stays where it is;
 *  - "rerun": a main re-run of every failing file is still to report: the ticket waits for it instead of being sent back now;
 *  - "again": this failure was main's fault and main is no longer red: its quick check runs again at its old place (done here);
 *  - null: the ticket's own failure, sent back as before.
 */
export async function mainFaultFor(db: Db, t: { id: string; companyId: string; projectId: string }, job: CheckJob): Promise<MainFault> {
  const tests = failingTestFiles(job.logTail ?? "", job.id);
  if (!tests.length || (await untouched(db, t.id, tests)).length !== tests.length) return null;
  const red = await mainRedFiles(db, t.projectId);
  if (red && allWithin(tests, red)) {
    await recordOnce(db, t, job, "red", `Its quick check failed only on main's own broken test (${tests.join(", ").slice(0, 300)}), which this branch doesn't change. That is main's fault, so it was not sent back: it keeps its place and is checked again once main is fixed. Nothing to do.`, tests);
    return "red";
  }
  if (red) return null;
  const pending = (await liveReruns(db, t.projectId)).flatMap((j) => mainRerunFiles(j.command));
  if (allWithin(tests, pending)) {
    await recordOnce(db, t, job, "rerun", `Its quick check failed only on a test that other tickets failed too and this branch doesn't change (${tests.join(", ").slice(0, 300)}). Boss Man is re-running it on main first; the ticket waits for that answer instead of being sent back.`, tests);
    return "rerun";
  }
  const [wasMain] = await db
    .select({ id: activity.id })
    .from(activity)
    .where(and(eq(activity.ticketId, t.id), eq(activity.kind, CHECK_MAIN_FAULT_KIND), sql`${activity.detail}->>'jobId' = ${job.id}`, sql`${activity.detail}->>'why' = 'red'`))
    .limit(1);
  if (!wasMain) return null;
  const { job: again } = await checkQueue(db).enqueue({ companyId: job.companyId, projectId: job.projectId, ticketId: job.ticketId, kind: "pre_review", scope: job.scope as "quick" | "full", commit: job.commit, tree: job.tree, command: job.command, priority: job.priority, requestedBy: null, placeAt: job.queuedAt });
  await record(db, { companyId: t.companyId, ticketId: t.id, kind: CHECK_MAIN_FAULT_KIND, summary: `Main is no longer red, so the quick check of ${job.commit.slice(0, 8)} runs again at its old place in line.`, detail: { jobId: job.id, why: "again", againJobId: again.id } });
  return "again";
}
