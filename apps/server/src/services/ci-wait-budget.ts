// BOS-3952: how long the merge gate lets GitHub CI run after Boss Man's own check of the same merge passed.
// BOS-3542 fixed it at 30 minutes. GitHub's own run then took 30 to 49 minutes (7 Dec: main 48, merge copies that passed 30 to
// 47), so about half of the healthy runs were cancelled while still going. The wait now follows what GitHub's recent runs on
// the default branch really took: the slow end of them plus a margin, never under the old 30 minutes and never over an hour,
// so a hung run still frees its seat. Nothing here touches the database: the caller passes the host and says what to do.
import type { CiTarget } from "./ci-publish.js";
import type { gitHostService, WorkflowRun } from "./git-hosts.js";

const MIN = 60_000;
/** Never shorter than BOS-3542's original wait. */
export const CI_WAIT_FLOOR_MS = 30 * MIN;
/** Never longer: a run still going after this is hung, and it holds a merge seat and the line behind it. */
export const CI_WAIT_CEILING_MS = 60 * MIN;
/** Added to the slow end of recent runs: one run a little slower than any of the last ones must still fit. */
export const CI_WAIT_MARGIN_MS = 10 * MIN;
/** The workflow file whose runs are timed (the one merge copies run too), and how many recent runs are read. */
export const CI_WORKFLOW_FILE = "ci.yml";
export const CI_WAIT_RUNS_READ = 50;
/** The slow end: this share of recent runs finished within the time taken (nearest rank). */
export const CI_WAIT_PERCENTILE = 0.95;
/** Fewer completed runs than this say too little: the floor is kept. */
export const CI_WAIT_MIN_RUNS = 5;

export type CiWaitBudget = {
  /** How long GitHub gets after Boss Man's own check passed. */
  ms: number;
  /** How many completed runs it was worked out from (0: none could be read, so the floor applies). */
  runs: number;
  /** Median and slowest of those runs, in ms; null when none were used. */
  medianMs: number | null;
  slowestMs: number | null;
  /** Why the floor applies when it does not come from the runs. */
  floorBecause?: string;
};

/**
 * How long each of these runs took: first attempts of the workflow that ended in success, from creation to its last update.
 * A re-run (attempt 2 and later) restarts its clock on GitHub and would read short, a failed or cancelled run stops early;
 * neither says how long a healthy run takes.
 */
export function runDurationsMs(runs: WorkflowRun[]): number[] {
  const out: number[] = [];
  for (const r of runs) {
    if (r.status !== "completed" || r.conclusion !== "success" || r.attempt !== 1) continue;
    const ms = Date.parse(r.updatedAt) - Date.parse(r.createdAt);
    if (Number.isFinite(ms) && ms > 0) out.push(ms);
  }
  return out;
}

const minutes = (ms: number) => Math.round(ms / MIN);

/** The wait from the durations of recent healthy runs: their slow end plus the margin, between the floor and the ceiling. */
export function ciWaitBudget(durationsMs: number[]): CiWaitBudget {
  if (durationsMs.length < CI_WAIT_MIN_RUNS) {
    return { ms: CI_WAIT_FLOOR_MS, runs: 0, medianMs: null, slowestMs: null, floorBecause: durationsMs.length ? `only ${durationsMs.length} recent GitHub runs could be timed` : "GitHub's recent run times could not be read" };
  }
  const sorted = [...durationsMs].sort((a, b) => a - b);
  const slow = sorted[Math.min(sorted.length - 1, Math.ceil(CI_WAIT_PERCENTILE * sorted.length) - 1)]!;
  const median = sorted[Math.floor((sorted.length - 1) / 2)]!;
  const ms = Math.min(CI_WAIT_CEILING_MS, Math.max(CI_WAIT_FLOOR_MS, Math.ceil((slow + CI_WAIT_MARGIN_MS) / MIN) * MIN));
  return { ms, runs: sorted.length, medianMs: median, slowestMs: sorted[sorted.length - 1]! };
}

/** The wait for the default branch's recent runs. A failed read keeps the floor (the old 30 minutes) and says so. */
export async function readCiWaitBudget(hosts: Pick<ReturnType<typeof gitHostService>, "runsOfWorkflow">, target: CiTarget, branch: string): Promise<CiWaitBudget> {
  try {
    return ciWaitBudget(runDurationsMs(await hosts.runsOfWorkflow(target.cfg, target.token, CI_WORKFLOW_FILE, branch, CI_WAIT_RUNS_READ)));
  } catch {
    return ciWaitBudget([]);
  }
}

/**
 * The merge card's reason (it follows "GitHub CI "): how long GitHub was waited for, which jobs were still going, and what the
 * wait was set from, so a wait that is too short shows on the card. `budget` is null when the caller fixed the wait.
 */
export function gaveUpReason(waitMs: number, budget: CiWaitBudget | null, waiting: string[]): string {
  return `was still running ${minutes(waitMs)} minutes after Boss Man's own check of this merge passed${waiting.length ? ` (${waiting.join(", ")})` : ""}${budget ? `; the wait is ${describeCiWait(budget)}` : ""}`;
}

/** The wait in words for a card or a note: "55 minutes", and what it rests on. */
export function describeCiWait(b: CiWaitBudget): string {
  const wait = `${minutes(b.ms)} minutes`;
  if (b.runs === 0) return `${wait}, the shortest wait (${b.floorBecause ?? "no recent runs"})`;
  return `${wait}, set from GitHub's last ${b.runs} completed CI runs on the main branch (median ${minutes(b.medianMs!)} minutes, slowest ${minutes(b.slowestMs!)} minutes)`;
}
