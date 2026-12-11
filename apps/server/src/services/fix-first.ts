/**
 * BOS-3569 rule D: while main is red, the fix for it goes first. Rule D of the 4 Dec cock-ups answer
 * (engineering/architecture/cock-ups-answer-4-dec-1440-…). On 4 Dec the fix for a broken main (BOS-3563) had its quick check
 * queued third, behind the checks it would unblock: fixesMain was set only on merge jobs of a ticket marked fixesMergeCheck.
 *
 * A ticket fixes the red main when main is red and either its branch changes one of main's red files (the test files named
 * when main turned red, main-rot.ts mainRedFiles) or the CEO or owner marked it fixesMergeCheck. Its queued quick (pre_review)
 * and merge jobs then carry fixesMain: first in the serving order, ahead of seated train members, the landing turn and gate
 * re-runs (check-queue serving()). Once main is no longer red, queued jobs lose the mark.
 *
 * The check dispatcher runs syncFixFirst at the top of every pump, so a mark set while a job waits (main turning red, the CEO
 * marking the ticket, the branch's files recorded later) takes effect before the next start. Each ticket picked for the first
 * time in this red spell is told to the CEO (fixFirstNote) and then recorded, so a restart between the two repeats the
 * notice rather than losing it. A pre-review job is also marked when it is queued (check-request.ts, fixFirstOnEnqueue),
 * after recording the branch's files, so a fresh fix ticket doesn't wait for the first pump or for the move to review's
 * own file record.
 */
import { and, eq, gte, inArray, ne, sql } from "drizzle-orm";
import { ticketRef, type WorkspaceDiff } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { activity, checkJobs, companies, projects, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { recordDiffFiles } from "./branch-overlaps.js";
import { isGateRerun } from "./check-queue.js";
import { isMainRerun, sameFile } from "./main-rerun.js";
import { mainRedFiles } from "./main-rot.js";
import { knownDiffFiles } from "./review-holds.js";

/** Activity kind recorded once per ticket and red spell when it is picked as main's fix. */
export const FIX_FIRST_KIND = "fix_first_picked";
/** The CEO's wake reason for that notice (wake-classes.ts: waiting, immediate). */
export const FIX_FIRST_WAKE = "fix first picked";

export type FixFirstWhy = { why: "touches"; files: string[] } | { why: "marked" };

/**
 * Whether this ticket's checks go first because it fixes its project's red main, and why. Null while main isn't red, and for
 * a ticket that neither changes a red file nor is marked. Unknown changed files count as touching nothing.
 */
export async function fixFirstReason(db: Db, t: { id: string; projectId: string; fixesMergeCheck: boolean }, red?: string[] | null): Promise<FixFirstWhy | null> {
  const files = red === undefined ? await mainRedFiles(db, t.projectId) : red;
  if (!files) return null;
  const changed = files.length ? await knownDiffFiles(db, t.id) : null;
  const hit = changed ? files.filter((f) => changed.some((c) => sameFile(c, f))) : [];
  if (hit.length) return { why: "touches", files: hit };
  if (t.fixesMergeCheck) return { why: "marked" };
  return null;
}

/**
 * At enqueue (request_check, the move to review's hold): record the branch's files from the runner diff just read, then say
 * whether the job carries fixesMain. Before this the files were recorded only after the job was queued (the move to review's
 * unawaited recordFiles) or never (request_check), so a fresh fix ticket's quick check missed the mark. Never throws.
 */
export async function fixFirstOnEnqueue(db: Db, t: { id: string; projectId: string; fixesMergeCheck: boolean }, d: Pick<WorkspaceDiff, "files" | "staleBase">): Promise<boolean> {
  try {
    await recordDiffFiles(db, t.id, d);
    return !!(await fixFirstReason(db, t));
  } catch {
    return false;
  }
}

/** The ticket's check jobs that a fix mark applies to: its own quick and merge checks, not a re-run of main or of GitHub's tests. */
const markable = (j: { kind: string; command: string | null }) => (j.kind === "pre_review" || j.kind === "merge") && !isMainRerun(j) && !isGateRerun(j);

export type FixFirstPick = { companyId: string; ticketId: string; ref: string | null; title: string; reason: FixFirstWhy };

/**
 * Sets fixesMain on the queued jobs of tickets that fix a red main, and clears it on queued jobs whose project's main is no
 * longer red. Returns the tickets picked for the first time in their project's current red spell (each recorded once on the
 * ticket). With `tell`, each new pick is told first (true: got through, or there is no one to tell) and recorded only then;
 * the check dispatcher passes its CEO notice. Never throws for the caller.
 */
export async function syncFixFirst(db: Db, now = new Date(), tell?: (p: FixFirstPick) => Promise<boolean>): Promise<FixFirstPick[]> {
  // not state: per-call locals.
  const picks: FixFirstPick[] = [];
  try {
    const queued = (await db.select({ id: checkJobs.id, projectId: checkJobs.projectId, ticketId: checkJobs.ticketId, kind: checkJobs.kind, command: checkJobs.command, fixesMain: checkJobs.fixesMain }).from(checkJobs).where(eq(checkJobs.state, "queued"))).filter(markable);
    if (!queued.length) return picks;
    const projectIds = [...new Set(queued.map((j) => j.projectId))];
    const states = await db.select({ id: projects.id, s: projects.mainState, since: projects.mainStateSince }).from(projects).where(inArray(projects.id, projectIds));
    const red = new Map(states.filter((p) => p.s === "red").map((p) => [p.id, p.since]));
    // Not red any more: the mark goes, so a job queued during the red spell doesn't keep the top of the line for good.
    const stale = queued.filter((j) => j.fixesMain && !red.has(j.projectId)).map((j) => j.id);
    if (stale.length) await db.update(checkJobs).set({ fixesMain: false }).where(and(inArray(checkJobs.id, stale), eq(checkJobs.state, "queued")));
    for (const [projectId, since] of red) {
      const files = await mainRedFiles(db, projectId);
      if (!files) continue;
      const ids = [...new Set(queued.filter((j) => j.projectId === projectId).map((j) => j.ticketId))];
      const rows = await db
        .select({ id: tickets.id, companyId: tickets.companyId, projectId: tickets.projectId, fixesMergeCheck: tickets.fixesMergeCheck, title: tickets.title, number: tickets.number, prefix: companies.ticketPrefix })
        .from(tickets)
        .innerJoin(companies, eq(companies.id, tickets.companyId))
        .where(and(inArray(tickets.id, ids), ne(tickets.systemState, "done")));
      for (const t of rows) {
        const reason = await fixFirstReason(db, t, files);
        const jobs = queued.filter((j) => j.ticketId === t.id);
        if (!reason) {
          // A mark set when the ticket qualified (merge-rounds) but no longer does (the CEO cleared fixesMergeCheck): it goes.
          const drop = jobs.filter((j) => j.fixesMain).map((j) => j.id);
          if (drop.length) await db.update(checkJobs).set({ fixesMain: false }).where(and(inArray(checkJobs.id, drop), eq(checkJobs.state, "queued")));
          continue;
        }
        const lift = jobs.filter((j) => !j.fixesMain).map((j) => j.id);
        if (lift.length) await db.update(checkJobs).set({ fixesMain: true }).where(and(inArray(checkJobs.id, lift), eq(checkJobs.state, "queued")));
        const spell = since ? since.toISOString() : "";
        // Led by company and time so Postgres reads activity_company_at, not the whole table, on every pump of a red spell.
        // The pick is written at or after `since` (below), so this range always holds it.
        const [told] = await db
          .select({ id: activity.id })
          .from(activity)
          .where(and(eq(activity.companyId, t.companyId), since ? gte(activity.at, since) : undefined, eq(activity.ticketId, t.id), eq(activity.kind, FIX_FIRST_KIND), sql`${activity.detail}->>'since' = ${spell}`))
          .limit(1);
        if (told) continue;
        const pick: FixFirstPick = { companyId: t.companyId, ticketId: t.id, ref: ticketRef(t.prefix, t.number), title: t.title, reason };
        // The CEO is told before the pick is recorded: a restart or a failed wake in between means the next pump tells again
        // (at worst a second notice), never that the notice is lost. A tell that did not get through is not recorded.
        if (tell && !(await tell(pick).catch(() => false))) continue;
        await record(db, { companyId: t.companyId, ticketId: t.id, kind: FIX_FIRST_KIND, summary: fixFirstSummary(reason), detail: { projectId, since: spell, why: reason.why, files: reason.why === "touches" ? reason.files : [] }, at: since && now < since ? since : now });
        picks.push(pick);
      }
    }
  } catch (err) {
    console.warn(`fix first: ${err instanceof Error ? err.message : String(err)}`);
  }
  return picks;
}

function whyWords(r: FixFirstWhy): string {
  return r.why === "touches" ? `its branch changes ${r.files.join(", ").slice(0, 300)}, which main fails on` : "the CEO or owner marked it as fixing the merge check";
}

/** The line kept on the picked ticket. */
export function fixFirstSummary(r: FixFirstWhy): string {
  return `Main is red, and this ticket is taken as its fix because ${whyWords(r)}. Its quick and merge checks now start first, ahead of every other check in the line.`;
}

/** The CEO's notice for a picked ticket. */
export function fixFirstNote(p: FixFirstPick): string {
  const name = p.ref ? `${p.ref} "${p.title}"` : `"${p.title}"`;
  return `Main is red. Boss Man picked ${name} as its fix because ${whyWords(p.reason)}, so its quick and merge checks now start first, ahead of seated merges and re-runs. ${p.reason.why === "marked" ? "If it is not the fix, clear its fixesMergeCheck mark with update_ticket." : "If another ticket is the real fix, mark that one fixesMergeCheck with update_ticket so it goes first too."} You get this once per ticket while main stays red.`;
}
