// BOS-3475: Claude keeps a transcript of every run it ever made in the agent's own home
// (`<home>/.claude/projects/<project>/<session>.jsonl`, plus a folder of tool results beside it). Claude Code has its own clean-up
// (`cleanupPeriodDays`, 30 days), but whether it runs for the runs Boss Man starts has not been checked, so nothing here relies on
// it. A fenced agent's home is under the runner's data folder. This removes transcripts nobody has touched for a while.
// BOS-4102: runs with no fence keep theirs in the runner's own Claude folder instead; pruneSharedHistory (below) cleans that one.
//
// Safe by construction:
// - Only files named `<anything>.jsonl` directly in a project folder, and session folders named with a UUID, are removed. The
//   project's `memory` folder (the agent's notes, kept across runs) and everything else in the home are never touched.
// - An agent with a run live or starting is skipped whole, checked again right before every removal, and a session with any
//   file modified inside the keep-for window stays whole (its transcript and its folder of tool results go together or not at all).
// - Nothing is followed through a link: agent homes are the agent's (BOS-321 treats agents as untrusted), so every folder on
//   the way down is looked at with lstat and must be a real folder, and a file must be a real file.
// - That look is only a first sort: a process an agent leaves behind can swap a folder for a link after it (security round 2,
//   must-fix 1). So on a fenced runner the removal itself runs in a child held by the Landlock fence to that one agent's home
//   (fencedRemover): whatever a link in the path points at, the kernel refuses to delete anything outside the home. An agent
//   can at worst make the clean-up delete its own old files, which it could already do itself. On a runner with no fence the
//   agents run as the runner's user with no fence at all, so an in-process removal reaches nothing they couldn't already.
// - One home that can't be read (or throws for any other reason) is logged and skipped; the pass goes on to the next home
//   (security round 2, must-fix 2).
// - A run that reopens a session whose transcript is gone starts a fresh one (session-manager.ts); only the earlier conversation is lost.
import { execFile } from "node:child_process";
import { lstatSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { type FenceRules, fencedCommand } from "./fence.js";

export const DEFAULT_HISTORY_DAYS = 14;
const DAY = 86_400_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** BOSSMAN_AGENT_HISTORY_DAYS: a whole number of days, 0 to turn the clean-up off. Anything else falls back to the default, said out loud. */
export function historyDaysFrom(value: string | undefined, warn?: (m: string) => void): number {
  if (value === undefined || value.trim() === "") return DEFAULT_HISTORY_DAYS;
  const n = Number(value);
  if (Number.isInteger(n) && n >= 0) return n;
  warn?.(`BOSSMAN_AGENT_HISTORY_DAYS=${JSON.stringify(value.slice(0, 40))} isn't a whole number of days: using ${DEFAULT_HISTORY_DAYS}`);
  return DEFAULT_HISTORY_DAYS;
}

export interface AgentHistoryOptions {
  /** Where the fenced agents' homes are: one folder per agent id. */
  agentsRoot: string;
  /** Transcripts untouched for this many days go; 0 or less turns the clean-up off. */
  keepDays: number;
  /** Agents with a run live right now: their homes are skipped. */
  liveAgentIds?: () => Iterable<string>;
  /** Removes paths inside one agent's home. Default: in-process (unfenced runner, tests); a fenced runner passes fencedRemover(). */
  remove?: Remover;
  now?: number;
  log?: (m: string) => void;
}

/** Removes `targets` (all inside `home`); resolves with an error message for the log, or null. Never rejects. */
export type Remover = (home: string, targets: string[]) => Promise<string | null>;

export const inProcessRemover: Remover = async (_home, targets) => {
  const errors: string[] = [];
  for (const t of targets) {
    try {
      rmSync(t, { recursive: true, force: true });
    } catch (err) {
      errors.push(String((err as Error)?.message ?? err));
    }
  }
  return errors.length ? errors.join("; ") : null;
};

/** What the removal child may touch: run rm, and write (delete) only beneath the one agent's home. */
export function removalRules(home: string): FenceRules {
  return { ro: ["/usr", "/bin", "/lib", "/lib64", "/etc"], rw: [path.resolve(home)], roFiles: [], rwFiles: ["/dev/null"] };
}

/**
 * The removal for a fenced runner (security round 2, must-fix 1): `rm -rf` in a child the Landlock helper fences to the home.
 * The rule is pinned to the home folder as it is when the child starts (the agents' root isn't writable by any agent, so the
 * home itself can't be swapped); a link anywhere below it can't carry the delete outside, the kernel refuses it.
 * `--one-file-system` keeps rm off anything mounted into the home. `bin` is for the tests.
 */
export function fencedRemover(bin = "rm"): Remover {
  return (home, targets) =>
    new Promise((resolve) => {
      const cmd = fencedCommand(removalRules(home), bin, ["-rf", "--one-file-system", "--", ...targets]);
      execFile(cmd.bin, cmd.args, { timeout: 10 * 60_000, killSignal: "SIGKILL", encoding: "utf8", env: { PATH: "/usr/bin:/bin" } }, (err, _out, stderr) => {
        resolve(err ? (stderr || "").trim().split("\n").slice(-3).join(" ") || err.message : null);
      });
    });
}

/** Paths per removal child: well under the kernel's argument limit even with long session paths. */
const BATCH = 200;

export interface AgentHistoryResult {
  agents: number;
  removed: number;
  bytes: number;
}

const realDir = (p: string) => lstatSync(p, { throwIfNoEntry: false })?.isDirectory() === true;
const names = (p: string) => {
  try {
    return readdirSync(p);
  } catch {
    return [] as string[];
  }
};

/** Bytes a folder holds (allocated, links not followed), for the log line only. */
function sizeOf(p: string): number {
  const st = lstatSync(p, { throwIfNoEntry: false });
  if (!st) return 0;
  let total = typeof st.blocks === "number" ? st.blocks * 512 : st.size;
  if (st.isDirectory()) for (const n of names(p)) total += sizeOf(path.join(p, n));
  return total;
}

/**
 * The newest change anywhere in a path (links not followed). A folder's own mtime changes only when an entry is added or removed
 * directly in it, not when a file deeper down (tool-results/, subagents/) is written, so the folder alone can look old while a
 * run wrote into it today (review round 1, must-fix 1).
 */
function newestMtime(p: string): number {
  const st = lstatSync(p, { throwIfNoEntry: false });
  if (!st) return 0;
  let newest = st.mtimeMs;
  if (st.isDirectory()) for (const n of names(p)) newest = Math.max(newest, newestMtime(path.join(p, n)));
  return newest;
}

/**
 * One session's files in a project folder: `<id>.jsonl` and the `<id>/` folder beside it. They are judged and removed as one:
 * the session's age is the newest change in either, so a fresh tool result keeps the transcript and a fresh transcript keeps its
 * folder. A `.jsonl` not named with a UUID is a session of its own, judged by itself.
 */
function sessionsIn(dir: string): Map<string, string[]> {
  const sessions = new Map<string, string[]>();
  for (const entry of names(dir)) {
    const st = lstatSync(path.join(dir, entry), { throwIfNoEntry: false });
    if (!st) continue;
    let id: string | null = null;
    if (st.isFile() && entry.endsWith(".jsonl")) id = entry.slice(0, -".jsonl".length);
    else if (st.isDirectory() && UUID.test(entry)) id = entry;
    if (id === null) continue; // `memory` and anything else the agent keeps stays
    const key = UUID.test(id) ? id.toLowerCase() : `file:${entry}`;
    sessions.set(key, [...(sessions.get(key) ?? []), path.join(dir, entry)]);
  }
  return sessions;
}

export async function pruneAgentHistory(opts: AgentHistoryOptions): Promise<AgentHistoryResult> {
  const result: AgentHistoryResult = { agents: 0, removed: 0, bytes: 0 };
  if (!(opts.keepDays > 0) || !realDir(opts.agentsRoot)) return result;
  const cutoff = (opts.now ?? Date.now()) - opts.keepDays * DAY;
  // Read again right before every removal, not once for the pass: the walk lets other work run between projects, and a run
  // may start for this agent meanwhile (review round 1, must-fix 2). The session manager counts a run from run.start, setup included.
  const isLive = (agent: string) => new Set(opts.liveAgentIds?.() ?? []).has(agent);
  const remove = opts.remove ?? inProcessRemover;
  for (const agent of names(opts.agentsRoot).sort()) {
    if (!UUID.test(agent) || isLive(agent)) continue;
    const home = path.join(opts.agentsRoot, agent);
    // One home that can't be read, or throws for any reason, is skipped; the others are still cleaned (security round 2, must-fix 2).
    try {
      if (await pruneHome(agent, home)) result.agents++;
    } catch (err) {
      opts.log?.(`Agent history clean-up: skipped agent ${agent}: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
    }
  }

  /** Cleans one home; true if anything went. */
  async function pruneHome(agent: string, home: string): Promise<boolean> {
    // Every folder from the agents' root down must be a real folder, not a link to somewhere else.
    const projects = path.join(home, ".claude", "projects");
    if (![home, path.join(home, ".claude"), projects].every(realDir)) return false;
    let touched = false;
    for (const project of names(projects)) {
      const dir = path.join(projects, project);
      if (!realDir(dir)) continue;
      // Old sessions in batches of whole sessions, so a session's transcript and folder always go in the same removal.
      const batches: { path: string; bytes: number }[][] = [];
      for (const targets of sessionsIn(dir).values()) {
        if (Math.max(...targets.map(newestMtime)) >= cutoff) continue;
        const last = batches.at(-1);
        const batch = last && last.length + targets.length <= BATCH ? last : (batches.push([]), batches.at(-1)!);
        for (const t of targets) batch.push({ path: t, bytes: sizeOf(t) });
      }
      for (const batch of batches) {
        if (isLive(agent)) return touched; // a run started for this agent: leave the rest of its home alone
        const error = await remove(home, batch.map((t) => t.path));
        if (error) opts.log?.(`Agent history clean-up: couldn't remove everything in agent ${agent}'s home: ${error.slice(0, 300)}`);
        // Count what is gone, whatever the remover said: a refused or half-done removal counts only what it removed.
        for (const t of batch) {
          if (lstatSync(t.path, { throwIfNoEntry: false })) continue;
          result.removed++;
          result.bytes += t.bytes;
          touched = true;
        }
      }
      // Don't hold the runner for a long walk: let anything else waiting go between projects.
      await new Promise<void>((r) => setImmediate(r));
    }
    return touched;
  }
  if (result.removed) opts.log?.(`Agent history clean-up: removed ${result.removed} Claude transcript${result.removed === 1 ? "" : "s"} untouched for ${opts.keepDays} days from ${result.agents} agent home${result.agents === 1 ? "" : "s"}, ${(result.bytes / 1024 ** 2).toFixed(0)} MB`);
  return result;
}

export interface SharedHistoryOptions {
  /** The runner's own Claude folder (CLAUDE_CONFIG_DIR), which runs with no fence share. */
  configDir: string;
  /** Sessions untouched for this many days go; 0 or less turns the clean-up off. */
  keepDays: number;
  /** Claude session ids in use right now, or about to be reopened: never removed, whatever their age. */
  liveSessionIds?: () => Iterable<string>;
  now?: number;
  log?: (m: string) => void;
}

/**
 * BOS-4102: the same clean-up for the runner's own Claude folder. Runs with no fence write their transcripts there, and so did
 * every run before the fence came on; nothing ever removed them (5.7 GB). Same rules as above: whole sessions judged by their
 * newest file, only transcripts and session folders, never a project's `memory` (fenced agents' notes live there too), no link followed.
 *
 * Two things differ from the agents' homes:
 * - All agents share this folder, so skipping it while any agent runs would mean a busy runner never cleans it. Instead a run
 *   protects its own session. That is looked up in the same tick as the removal, so no run can start in between.
 * - The removal is in-process, not fenced. The only thing under here a fenced agent can write is the inside of a `memory` folder,
 *   which this never enters, so it can't swap a folder on the way for a link. An agent with no fence can already
 *   delete anything the runner's user can.
 */
export async function pruneSharedHistory(opts: SharedHistoryOptions): Promise<{ removed: number; bytes: number }> {
  const result = { removed: 0, bytes: 0 };
  const projects = path.join(opts.configDir, "projects");
  if (!(opts.keepDays > 0) || !realDir(projects)) return result;
  const cutoff = (opts.now ?? Date.now()) - opts.keepDays * DAY;
  const errors: string[] = [];
  // Other work goes between sessions, so a long first pass doesn't hold the runner.
  const letOthersRun = () => new Promise<void>((r) => setImmediate(r));
  for (const project of names(projects)) {
    const dir = path.join(projects, project);
    try {
      if (!realDir(dir)) continue;
      for (const [id, targets] of sessionsIn(dir)) {
        await letOthersRun();
        // No await from here to the end of the removal: see the note on sessions in use above.
        if (Math.max(...targets.map(newestMtime)) >= cutoff) continue;
        if ([...(opts.liveSessionIds?.() ?? [])].some((live) => live.toLowerCase() === id)) continue;
        for (const target of targets) {
          const bytes = sizeOf(target);
          try {
            rmSync(target, { recursive: true, force: true });
            result.removed++;
            result.bytes += bytes;
          } catch (err) {
            errors.push(`${project}: ${String((err as Error)?.message ?? err)}`);
          }
        }
      }
    } catch (err) {
      errors.push(`${project}: ${String((err as Error)?.message ?? err)}`); // one project that can't be read doesn't stop the rest
    }
    await letOthersRun();
  }
  if (errors.length) opts.log?.(`Shared Claude history clean-up: ${errors.length} problem${errors.length === 1 ? "" : "s"}, the first: ${errors[0]!.slice(0, 300)}`);
  if (result.removed) opts.log?.(`Shared Claude history clean-up: removed ${result.removed} Claude transcript${result.removed === 1 ? "" : "s"} untouched for ${opts.keepDays} days, ${(result.bytes / 1024 ** 2).toFixed(0)} MB`);
  return result;
}
