// BOS-3548: the size each Boss Man folder is expected to stay under, one entry per folder the Server health disk card measures.
//
// Why this exists: the OpenCode folder reached 75 GB against a predicted 17 GB and nobody noticed, because the prediction was for
// one file inside the folder, not the folder the card measures, and no check read it a week later. A clean-up now ships with its
// ceiling here, for the SAME thing the card measures, and the server watches it (apps/server/src/services/folder-ceilings.ts):
// the card shows the ceiling beside the size, and one CEO fault is raised when a folder stays above it for 24 hours.
//
// How to use it: the ticket that adds or changes a folder's clean-up sets that folder's `ceilingBytes` below, in the same change,
// and its predicted size names the whole folder (see docs/36-folder-ceilings.md). A folder with no clean-up yet keeps
// `ceilingBytes: null` and says so: the server then raises a fault when it grows on 7 days in a row instead.
// Pure data: no host path or name here (the card says "Runner workspaces", not where they are).

/** The folders the Server health disk card measures, in the order the card lists them. The runner reports these keys (apps/runner/src/disk-folders.ts). */
export const FOLDER_KEYS = ["workspaces", "runnerData", "opencode", "claude"] as const;
export type FolderCeilingKey = (typeof FOLDER_KEYS)[number];

export type FolderCeiling = {
  /** The code that cleans this folder up (a repo path and name), or null when nothing does yet. */
  cleanUp: string | null;
  /** The most one runner's whole folder is expected to hold, in bytes. Null: no ceiling set (the reason is in `note`). */
  ceilingBytes: number | null;
  /** Why the ceiling is what it is, or why there is none. One plain line. */
  note: string;
};

const GB = 1024 ** 3;
/** Turns whole gigabytes into bytes, so an entry reads as the number the ticket predicted. */
export const gigabytes = (n: number): number => n * GB;

export const FOLDER_CEILINGS: Record<FolderCeilingKey, FolderCeiling> = {
  // The runner's hourly clean-up releases workspaces of tickets done for a while (apps/server/src/services/disk.ts, apps/runner/src/workspace.ts,
  // SCRATCH_KEEP_MS in protocol.ts). Its own limit is per company (the workspace disk cap), not for the whole folder, so no folder ceiling yet.
  workspaces: { cleanUp: "apps/runner/src/workspace.ts (the hourly clean-up)", ceilingBytes: null, note: "the clean-up works by age and a per-company cap, not by the size of the whole folder; no ceiling set yet" },
  // BOS-3475 + BOS-4049: agent homes (Claude transcripts pruned after 14 days by agent-history.ts; each agent's OpenCode database
  // pruned after 3 days and capped at 10 GB by opencode-prune.ts), plus OpenCode clean-up backups (expired after 7 days).
  // No ceiling yet, on purpose (review round 1): on 9 Dec the homes held ~38 GiB that is not OpenCode, and nothing measured what
  // it was, so any number here would be a guess that fires and stays on. The card now splits the homes four ways (disk-folders.ts);
  // BOS-4637 sets the ceiling from a week of that reading. Until then the growth watch (7 days in a row) covers this folder.
  runnerData: { cleanUp: "apps/runner/src/agent-history.ts and apps/runner/src/opencode-prune.ts", ceilingBytes: null, note: "agent homes (Claude transcripts 14 days, OpenCode databases 3 days / 10 GB each / 35 GB together across all OpenCode databases) and 7-day clean-up backups; ceiling set from the live split of the homes (BOS-4637)" },
  // BOS-3475 + BOS-4049: runner's own OpenCode folder (opencode.db capped at 10 GB + WAL, snapshots, logs, tool-output).
  // At 3 days keep-for and 10 GB DB cap plus non-DB headroom, the whole folder stays under 15 GB.
  opencode: { cleanUp: "apps/runner/src/opencode-prune.ts", ceilingBytes: gigabytes(15), note: "3-day keep-for and 10 GB DB cap (35 GB together across all OpenCode databases, BOS-4776) with hourly incremental vacuum and per-agent one-off VACUUM; whole folder under 15 GB (BOS-3475)" },
  // BOS-4102: the runner's own Claude folder. Only runs with no fence write their transcripts here (a fenced agent's are in its home,
  // under runnerData), so where the fence is on it holds only leftovers from before (5.7 GB on 9 Dec 2026, the same two days later).
  // With the fence off every agent writes here: one busy agent made about 0.4 GB in 14 days, so 3 GB is room for about seven of
  // those. A busier company with no fence passes it and gets the fault, which is the point of it.
  claude: { cleanUp: "apps/runner/src/agent-history.ts (pruneSharedHistory)", ceilingBytes: gigabytes(3), note: "Claude transcripts of runs with no fence, removed after 14 days untouched; whole folder under 3 GB (BOS-4102)" },
};

/**
 * The ceiling in bytes for a folder key, or null when it has none (also for a key this build does not know: a newer runner's folder).
 * The card adds up the folders of every runner on the disk (one per company), and each runner's clean-up keeps only its own folder
 * under the ceiling, so the sum of `runners` folders may be that many times as big (BOS-3475 review).
 */
export function ceilingFor(key: string, runners = 1): number | null {
  const one = (FOLDER_CEILINGS as Record<string, FolderCeiling | undefined>)[key]?.ceilingBytes ?? null;
  return one === null ? null : one * runners;
}

/** Days in a row a folder with no ceiling must grow before the server raises its fault (the growth rule needs one more reading than this). */
export const GROWTH_DAYS_BEFORE_FAULT = 7;
/** How long a folder must stay above its ceiling before the server raises its fault. */
export const OVER_CEILING_HOURS = 24;
/** A folder's growth over its run of growing days must also come to at least this much: a few kilobytes a day is a log file, not a leak. */
export const GROWTH_FLOOR_BYTES = 1 * GB;
