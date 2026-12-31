// BOS-2522: the reads behind the list-guard check at the move to review; the rule itself is the pure list-guard-gate.ts.
// Like the screen-change check (render-check-move.ts, BOS-2511), a project without a repo or a diff the runner can't
// give skips it, and so does any error here: this check only saves the author a failed quick check, which still runs
// the real guards, so it must never be the reason a move is stuck.
import { and, eq } from "drizzle-orm";
import type { WorkspaceDiff } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { projects, tickets } from "../db/schema.js";
import { guardReads, listGuardRefusal, wantsAddedLines } from "./list-guard-gate.js";
import { omittedDiffFiles } from "./review-diff-page.js";

export type DiffPathPin = { baseCommit: string; head: string };

export type MoveReads = {
  diff(ticketId: string, companyId?: string): Promise<WorkspaceDiff>;
  readFile(ticketId: string, path: string, companyId?: string): Promise<{ text: string; truncated: boolean }>;
  /** BOS-4661: one file's diff, for a changed source file the runner cut out of the full diff. */
  diffPath?(ticketId: string, path: string, companyId?: string, pin?: DiffPathPin): Promise<{ diff: string; truncated: boolean; cut?: boolean }>;
  /** BOS-4661: whether the runner can fetch one file's diff, so an older runner is not asked for a full diff per file. */
  canDiffPath?(ticketId: string, companyId?: string): Promise<boolean>;
};

/** The same reads with the diff asked of the runner once per move: the screen-change check and this one both use it. */
export function diffOnce(review: MoveReads): MoveReads {
  let d: Promise<WorkspaceDiff> | undefined;
  return {
    diff: (ticketId, companyId) => (d ??= review.diff(ticketId, companyId)),
    readFile: (ticketId, path, companyId) => review.readFile(ticketId, path, companyId),
    ...(review.diffPath ? { diffPath: (ticketId: string, path: string, companyId?: string, pin?: DiffPathPin) => review.diffPath!(ticketId, path, companyId, pin) } : {}),
    ...(review.canDiffPath ? { canDiffPath: (ticketId: string, companyId?: string) => review.canDiffPath!(ticketId, companyId) } : {}),
  };
}

/** BOS-4661: fetch per-file diffs a few at a time, so a branch with many cut source files doesn't fire a burst of full diffs at the runner. */
export const DIFF_PATH_CONCURRENCY = 4;
export async function fetchDiffPaths(review: { diffPath?: MoveReads["diffPath"] }, ticketId: string, companyId: string, paths: string[], pin?: DiffPathPin): Promise<string[]> {
  if (!review.diffPath || !paths.length) return [];
  const out: string[] = new Array(paths.length).fill("");
  let next = 0;
  const worker = async () => {
    while (next < paths.length) {
      const i = next++;
      const p = paths[i]!;
      out[i] = await review.diffPath!(ticketId, p, companyId, pin).then((r) => (r.cut ? "" : r.diff), () => "");
    }
  };
  await Promise.all(Array.from({ length: Math.min(DIFF_PATH_CONCURRENCY, paths.length) }, () => worker()));
  return out;
}

/**
 * BOS-4661: when the runner cut the full diff, fetch the diff of each changed server/web source file
 * the rules need and were not given in full, so a big generated snapshot can't hide a source file
 * from the guard. A runner that can't fetch one file leaves the old skip behaviour in the gate.
 */
export async function completeGuardDiff(review: MoveReads, ticketId: string, companyId: string, d: WorkspaceDiff): Promise<WorkspaceDiff> {
  if (!d.truncated || !review.diffPath) return d;
  if (review.canDiffPath && !(await review.canDiffPath(ticketId, companyId).catch(() => false))) return d;
  const omitted = new Set(omittedDiffFiles({ diff: d.diff, files: d.files.map((f) => f.path), truncated: d.truncated, cutFiles: d.cutFiles }).map((o) => o.path));
  const missing = d.files.map((f) => f.path).filter((p) => wantsAddedLines(p) && omitted.has(p));
  if (!missing.length) return d;
  const fetched = await fetchDiffPaths(review, ticketId, companyId, missing, { baseCommit: d.baseCommit, head: d.head });
  const extra = fetched.filter(Boolean).join("\n");
  return extra ? { ...d, diff: `${d.diff}\n${extra}` } : d;
}

export const LIST_GUARD_WRONG_MIN = 10;
export const LIST_GUARD_WRONG_MAX = 300;
export function listGuardWrongProblem(why: string): string | null {
  const t = why.trim();
  if (t.length < LIST_GUARD_WRONG_MIN) return `listGuardWrong needs a reason of at least ${LIST_GUARD_WRONG_MIN} characters: say which edit is wrong and why (e.g. "the label is built from a variable").`;
  if (/[\r\n]/.test(t)) return "listGuardWrong must be one line.";
  return null;
}

export async function listGuardForMove(db: Db, review: MoveReads, input: { ticketId: string; companyId: string }): Promise<{ refusal?: string; skipped?: boolean }> {
  try {
    const [t] = await db.select({ url: projects.repoUrl }).from(tickets).innerJoin(projects, eq(projects.id, tickets.projectId)).where(and(eq(tickets.id, input.ticketId), eq(tickets.companyId, input.companyId)));
    if (!t?.url) return {};
    const raw = await review.diff(input.ticketId, input.companyId).catch(() => null);
    if (!raw) return { skipped: true };
    const d = await completeGuardDiff(review, input.ticketId, input.companyId, raw);
    const plan = guardReads(d);
    const paths = [...plan.lists, ...plan.webFiles];
    if (!paths.length) return {};
    // A truncated read counts as unread: a list cut short could drop the very entry being looked for.
    const read = await Promise.all(paths.map((p) => review.readFile(input.ticketId, p, input.companyId).then((f) => (f.truncated ? null : f.text), () => null)));
    const refusal = listGuardRefusal(plan, Object.fromEntries(paths.map((p, i) => [p, read[i] ?? null])));
    return refusal ? { refusal } : {};
  } catch {
    return { skipped: true };
  }
}
