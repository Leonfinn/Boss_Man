// The trial merge, server side (BOS-4470, BOS-4433 section 5). The same-files hold used to hold a ticket on a shared file
// name alone (BOS-4465: 85 of 121 such holds merge with no clash). Before it holds anything now, it asks the company's
// runner to try the merge (workspace.trialMerge: the held branch on main with each approved ticket ahead merged first)
// and holds only on a real clash. Read-only on the runner: no pushes, at most one fetch per pass.
//
// No answer (no runner, an older runner with neither feature, a timeout, a branch it can't read) is `null` or
// "unreadable", never "clean" and never "clash": the caller then opens the reviews (the merge queue still refuses a real
// clash at merge, BOS-4433 point 6) and never falls back to the file-name rule.
import { and, eq, inArray } from "drizzle-orm";
import { realClashFiles, TRIAL_MERGE_BATCH, type MergeLineConflictsResult, type RunnerCommand, type RUNNER_FEATURES, type TrialMergeResult } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { projects, runners, tickets } from "../db/schema.js";

/** The part of the runners service the trial merge uses (tests pass a fake). */
export type TrialRunners = {
  isConnected(runnerId: string): boolean;
  can(runnerId: string, feature: (typeof RUNNER_FEATURES)[number]): boolean;
  request<T>(runnerId: string, build: (requestId: string) => RunnerCommand, timeoutMs?: number): Promise<T>;
};

/** How long the server waits for one trial-merge batch (the runner's own budget is 2 s plus a wait for the repo lock). */
export const TRIAL_REQUEST_MS = 30_000;

export type TrialClash = { ticketId: string; files: string[] };
/** One held ticket's answer: `clashes` in the order the tickets ahead were given; `unreadable`: ahead tickets with no answer. */
export type TrialAnswer = { ticketId: string; clashes: TrialClash[]; clean: string[]; unreadable: string[] };

type Held = { id: string; companyId: string; projectId: string };

async function runnerFor(db: Db, runnersSvc: TrialRunners, companyId: string): Promise<{ id: string; trial: boolean } | null> {
  const [r] = await db.select({ id: runners.id }).from(runners).where(eq(runners.companyId, companyId));
  if (!r || !runnersSvc.isConnected(r.id)) return null;
  if (runnersSvc.can(r.id, "trial-merge")) return { id: r.id, trial: true };
  // An older runner: workspace.mergeLine's pair test (BOS-1411) is still a real clash test, if a rougher one.
  if (runnersSvc.can(r.id, "merge-conflicts")) return { id: r.id, trial: false };
  return null;
}

/**
 * Tries the merge for up to TRIAL_MERGE_BATCH held tickets of one project, each against its tickets ahead (merge-queue
 * order). Returns an answer per held ticket that the runner could read (a held ticket missing from the result had no
 * answer), or null when the runner gave none at all. `fetch`: true on a pass's first batch only (BOS-4433 point 1).
 */
export async function trialBatch(db: Db, runnersSvc: TrialRunners, companyId: string, projectId: string, items: Array<{ ticketId: string; ahead: string[] }>, fetch: boolean): Promise<TrialAnswer[] | null> {
  try {
    if (!items.length) return [];
    const runner = await runnerFor(db, runnersSvc, companyId);
    if (!runner) return null;
    const [p] = await db.select({ defaultBranch: projects.defaultBranch }).from(projects).where(eq(projects.id, projectId));
    if (!p) return null;
    const ids = [...new Set(items.flatMap((i) => [i.ticketId, ...i.ahead]))];
    const rows = await db.select({ id: tickets.id, branch: tickets.branch }).from(tickets).where(and(eq(tickets.projectId, projectId), inArray(tickets.id, ids)));
    // A ticket with no branch recorded uses the runner's own name for it (workspace.ts branchFor); a branch the runner
    // doesn't have comes back "unreadable", never clean.
    const branchOf = new Map(rows.map((r) => [r.id, r.branch || `bossman/${r.id}`]));
    const out: TrialAnswer[] = [];
    if (!runner.trial) {
      for (const item of items) {
        const ahead = item.ahead.filter((a) => branchOf.has(a));
        const r = await runnersSvc.request<MergeLineConflictsResult>(
          runner.id,
          (requestId) => ({ type: "workspace.mergeLine", requestId, projectId, ticketId: item.ticketId, target: p.defaultBranch, branches: ahead.map((a) => ({ ticketId: a, branch: branchOf.get(a)! })) }),
          TRIAL_REQUEST_MS,
        );
        const clashes = (r?.conflicts ?? []).filter((c) => c.clashes).map((c) => ({ ticketId: c.ticketId, files: realClashFiles(c.files, []) })).filter((c) => c.files.length);
        const clashing = new Set(clashes.map((c) => c.ticketId));
        // mergeLine lists clashes only, so a branch it couldn't read looks clean here. Accepted: either way nothing is
        // held, the merge queue still refuses a real clash, and the go-live re-test never uses this path.
        out.push({ ticketId: item.ticketId, clashes, clean: ahead.filter((a) => !clashing.has(a)), unreadable: item.ahead.filter((a) => !branchOf.has(a)) });
      }
      return out;
    }
    let rest = items.slice(0, TRIAL_MERGE_BATCH);
    let first = fetch;
    // The runner stops after its time budget and says done: false; the rest is sent again (a few rounds at most).
    for (let round = 0; rest.length && round < TRIAL_MERGE_BATCH; round++) {
      const batch = rest;
      const r = await runnersSvc.request<TrialMergeResult>(
        runner.id,
        (requestId) => ({
          type: "workspace.trialMerge",
          requestId,
          projectId,
          target: p.defaultBranch,
          fetch: first,
          items: batch.map((i) => ({ ticketId: i.ticketId, ahead: i.ahead.filter((a) => branchOf.has(a)).map((a) => ({ ticketId: a, branch: branchOf.get(a)! })) })),
        }),
        TRIAL_REQUEST_MS,
      );
      first = false;
      for (const it of r.items) {
        const asked = batch.find((b) => b.ticketId === it.ticketId);
        if (!asked || !it.head) continue;
        const clashes = it.ahead.filter((a) => a.result === "clash" && a.files.length).map((a) => ({ ticketId: a.ticketId, files: a.files }));
        out.push({
          ticketId: it.ticketId,
          // In the order the tickets ahead were given (merge-queue order): the first one is the one a note names.
          clashes: asked.ahead.flatMap((a) => clashes.filter((c) => c.ticketId === a)),
          clean: it.ahead.filter((a) => a.result === "clean").map((a) => a.ticketId),
          unreadable: asked.ahead.filter((a) => !it.ahead.some((x) => x.ticketId === a && x.result !== "unreadable")),
        });
      }
      const answered = new Set(r.items.map((i) => i.ticketId));
      rest = r.done ? [] : batch.filter((b) => !answered.has(b.ticketId));
      if (r.items.length === 0) break;
    }
    return out;
  } catch {
    return null;
  }
}

/** One held ticket against the tickets ahead of it: its answer, or null when the runner gave none. */
export async function realClashes(db: Db, runnersSvc: TrialRunners, held: Held, ahead: string[], fetch = true): Promise<TrialAnswer | null> {
  const r = await trialBatch(db, runnersSvc, held.companyId, held.projectId, [{ ticketId: held.id, ahead }], fetch);
  return r?.find((a) => a.ticketId === held.id) ?? null;
}
