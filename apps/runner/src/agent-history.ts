// BOS-3475: Claude keeps a transcript of every run it ever made in the agent's own home
// (`<home>/.claude/projects/<project>/<session>.jsonl`, plus a folder of tool results beside it) and never deletes any. A fenced
// agent's home is under the runner's data folder, so on a busy runner this is a folder that only grows. This removes transcripts
// nobody has touched for a while.
//
// Safe by construction:
// - Only files named `<anything>.jsonl` directly in a project folder, and session folders named with a UUID, are removed. The
//   project's `memory` folder (the agent's notes, kept across runs) and everything else in the home are never touched.
// - An agent with a run live or starting is skipped whole, checked again right before every removal, and a session with any
//   file modified inside the keep-for window stays whole (its transcript and its folder of tool results go together or not at all).
// - Nothing is followed through a link: agent homes are the agent's (BOS-321 treats agents as untrusted), so every folder on
//   the way down is looked at with lstat and must be a real folder, and a file must be a real file.
// - A run that reopens a session whose transcript is gone starts a fresh one (session-manager.ts); only the earlier conversation is lost.
import { lstatSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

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
  now?: number;
  log?: (m: string) => void;
}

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
  for (const agent of names(opts.agentsRoot)) {
    if (!UUID.test(agent) || isLive(agent)) continue;
    // Every folder from the agents' root down must be a real folder, not a link to somewhere else.
    const home = path.join(opts.agentsRoot, agent);
    const projects = path.join(home, ".claude", "projects");
    if (![home, path.join(home, ".claude"), projects].every(realDir)) continue;
    let touched = false;
    for (const project of names(projects)) {
      const dir = path.join(projects, project);
      if (!realDir(dir)) continue;
      for (const targets of sessionsIn(dir).values()) {
        if (Math.max(...targets.map(newestMtime)) >= cutoff) continue;
        if (isLive(agent)) break; // a run started for this agent: leave the rest of its home alone
        for (const target of targets) {
          const bytes = sizeOf(target);
          try {
            rmSync(target, { recursive: true, force: true });
          } catch (err) {
            opts.log?.(`Agent history clean-up: couldn't remove ${target}: ${String((err as Error)?.message ?? err).slice(0, 200)}`);
            continue;
          }
          result.removed++;
          result.bytes += bytes;
          touched = true;
        }
      }
      // Don't hold the runner for a long walk: let anything else waiting go between projects.
      await new Promise<void>((r) => setImmediate(r));
    }
    if (touched) result.agents++;
  }
  if (result.removed) opts.log?.(`Agent history clean-up: removed ${result.removed} Claude transcript${result.removed === 1 ? "" : "s"} untouched for ${opts.keepDays} days from ${result.agents} agent home${result.agents === 1 ? "" : "s"}, ${(result.bytes / 1024 ** 2).toFixed(0)} MB`);
  return result;
}
