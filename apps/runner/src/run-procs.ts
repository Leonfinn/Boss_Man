// BOS-4084: which processes belong to an agent run, for the stop and for the per-run memory and CPU figures.
//
// Before this, a run was its started program's process group: the stop signalled the group (killGroup) and the memory guard
// and CPU sampler added up the group. But an agent's shell commands don't stay in that group: OpenCode 1.19.3 starts each shell
// command with a session and process group of its own, and so does Claude Code (seen on this runner on 10 Dec 2026: a run's
// shell had pgid = sid = its own pid). So a stopped run could leave a build, a test or a `sleep 300` running as a child of
// pid 1, and the per-run figures saw the agent program but not the commands it ran (BOS-4046 p10).
//
// Now each run gets a mark of its own in its environment (BOSSMAN_RUN_MARK, a random UUID), which every program it starts
// inherits. A run's processes are:
//   1. the processes in the started program's process group (the old rule, kept);
//   2. every process whose environment carries the run's mark, wherever it sits (a new session, re-parented to pid 1);
//   3. every descendant of a process in 1 or 2 (a command started with a cleared environment while its parent is alive).
// The runner reads other processes' environments from /proc: it runs outside the runs' Landlock fence as the same user, so it
// may (a fenced session may not read another session's /proc/<pid>/environ, which is why the agents themselves can't do this).
//
// Limits: a process that clears its environment (env -i) and whose parent is gone before the next listing is found only while
// it stays in the started program's group; a program that replaces its environment on exec keeps the mark it was started
// with only if it passes it on. The method is the one that worked in BOS-4046's trial on OpenCode 1.19.3 and 2.5.0 (p1-p4, p6).
// Since BOS-4449 an agent program (and the private Node) starts from an execute-only file, and the kernel then refuses its
// /proc/<pid>/environ to the runner too, so rule 2 can't see the mark on it. A protected program started in a session of its
// own whose parent is gone (`setsid opencode serve &` from a shell that then exits) is found by none of the three rules, the
// same way `env -i setsid` already escapes: no new way out, and DR-098 section 10 lists it (Rod, BOS-4449 round 1).
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";

/** The environment variable that marks a run's processes. */
export const RUN_MARK_ENV = "BOSSMAN_RUN_MARK";
/** A new mark for one run (or one model-list probe). */
export const newRunMark = (): string => randomUUID();

/**
 * One run to find processes for: its started program's pid (which leads its process group) and its mark, if it has one.
 * `harnessDepth` (BOS-4036) is how many levels below the started program the agent's own harness runs; unset means 0.
 */
export type RunRoot = { pid: number; mark: string | null; harnessDepth?: number };

/**
 * BOS-4036: where each kind of agent's harness runs, seen from the program the runner starts. OpenCode and Google's agy are
 * started directly (0). Claude Code is the child of its ACP adapter (1). Codex is the grandchild of its own: the adapter starts
 * the npm package's small Node launcher, and that starts the Codex program (2). All of them stay in the started program's
 * process group; the commands an agent runs get a session of their own.
 * `hardened` (BOS-4449): Codex's adapter starts the Codex program itself, with no launcher between them, so it is the child (1).
 */
const HARNESS_DEPTH: Record<string, number> = { claude: 1, codex: 2 };
export const harnessDepthOf = (agentKind: string, hardened: boolean): number => (agentKind === "codex" && hardened ? 1 : (HARNESS_DEPTH[agentKind] ?? 0));

export type ProcRow = { pid: number; ppid: number; pgrp: number; start: string };

/** One /proc/<pid>/stat line: parent, process group and start time (field 22), or null when it can't be read. */
export function parseStatRow(pid: number, stat: string): ProcRow | null {
  // The command name is in parentheses and may hold spaces and ")": everything we need is after the last ")".
  const end = stat.lastIndexOf(")");
  if (end < 0) return null;
  const f = stat.slice(end + 2).split(" ");
  // f[0] is field 3 (state), so field n is f[n - 3]: ppid = 4, pgrp = 5, starttime = 22.
  const ppid = Number(f[1]);
  const pgrp = Number(f[2]);
  if (!Number.isInteger(ppid) || !Number.isInteger(pgrp)) return null;
  return { pid, ppid, pgrp, start: f[19] ?? "" };
}

/** The value of BOSSMAN_RUN_MARK in a /proc/<pid>/environ text (NUL-separated), or null. */
export function markIn(environ: string): string | null {
  const key = `${RUN_MARK_ENV}=`;
  for (const kv of environ.split("\0")) if (kv.startsWith(key)) return kv.slice(key.length) || null;
  return null;
}

export type ReadFile = (file: string) => string | null;
const readOrNull: ReadFile = (f) => {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return null;
  }
};
const listProc = (): string[] => readdirSync("/proc");

/** Every live process's parent, group and start time. Empty when there is no /proc (macOS). */
export function readProcTable(readFile: ReadFile = readOrNull, list: () => string[] = listProc): ProcRow[] {
  let names: string[];
  try {
    names = list();
  } catch {
    return [];
  }
  const out: ProcRow[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const stat = readFile(`/proc/${name}/stat`);
    const row = stat ? parseStatRow(Number(name), stat) : null;
    if (row) out.push(row);
  }
  return out;
}

/**
 * Finds runs' processes. Keeps each process's mark by pid and start time, so a process's environment is read once in its life
 * (the memory guard lists every 2 s), and forgets processes that have gone.
 */
export class RunProcs {
  private readonly marks = new Map<string, string | null>();
  constructor(
    private readonly readFile: ReadFile = readOrNull,
    private readonly list: () => string[] = listProc,
  ) {}

  private markOf(row: ProcRow): string | null {
    const key = `${row.pid}:${row.start}`;
    if (this.marks.has(key)) return this.marks.get(key)!;
    const environ = this.readFile(`/proc/${row.pid}/environ`);
    const mark = environ ? markIn(environ) : null;
    this.marks.set(key, mark);
    return mark;
  }

  /** Each live process that belongs to one of the runs: pid -> the run's root pid. `rows` defaults to a fresh /proc listing. */
  owners(roots: RunRoot[], rows: ProcRow[] = readProcTable(this.readFile, this.list)): Map<number, number> {
    const owner = new Map<number, number>();
    const seen = new Set(rows.map((r) => `${r.pid}:${r.start}`));
    for (const k of [...this.marks.keys()]) if (!seen.has(k)) this.marks.delete(k);
    if (!roots.length) return owner;
    const byGroup = new Map(roots.map((r) => [r.pid, r.pid]));
    const byMark = new Map(roots.flatMap((r) => (r.mark ? [[r.mark, r.pid] as [string, number]] : [])));
    for (const row of rows) {
      const g = byGroup.get(row.pgrp);
      if (g !== undefined) {
        owner.set(row.pid, g);
        continue;
      }
      if (!byMark.size) continue;
      const m = this.markOf(row);
      const r = m === null ? undefined : byMark.get(m);
      if (r !== undefined) owner.set(row.pid, r);
    }
    // Descendants of a run's process belong to that run too, marked or not.
    const children = new Map<number, number[]>();
    for (const row of rows) {
      const list = children.get(row.ppid);
      if (list) list.push(row.pid);
      else children.set(row.ppid, [row.pid]);
    }
    const queue = [...owner.keys()];
    while (queue.length) {
      const pid = queue.pop()!;
      for (const c of children.get(pid) ?? []) {
        if (owner.has(c)) continue;
        owner.set(c, owner.get(pid)!);
        queue.push(c);
      }
    }
    return owner;
  }

  /** The pids of one run's live processes. */
  pidsOf(root: RunRoot): number[] {
    return [...this.owners([root]).keys()];
  }
}

/** The runner's one finder: the stop, the memory guard and the CPU sampler share its cache. */
export const runProcs = new RunProcs();

type Kill = (pid: number, signal: NodeJS.Signals) => void;

/**
 * Stops a run and everything it started (BOS-4084): lists the run's processes (its group, its mark, their descendants), sends
 * SIGTERM, lists again after the grace and sends SIGKILL to what is left, then once more a second later for anything started in
 * between. graceMs 0 sends SIGKILL at once (the memory guard: a runaway may grow by gigabytes a second). The started program's
 * group is signalled too, as before, so a run without /proc (macOS) is still stopped.
 */
export function stopRun(root: RunRoot, graceMs = 5000, finder: RunProcs = runProcs, kill: Kill = process.kill.bind(process)): void {
  if (!root.pid) return;
  const signalAll = (sig: NodeJS.Signals): boolean => {
    let any = false;
    const pids = finder.pidsOf(root);
    try {
      kill(-root.pid, sig);
      any = true;
    } catch {
      // the group is already gone
    }
    for (const pid of pids) {
      if (pid === process.pid) continue; // never the runner itself
      try {
        kill(pid, sig);
        any = true;
      } catch {
        // gone in the meantime
      }
    }
    return any;
  };
  const finalKill = () => {
    if (signalAll("SIGKILL")) setTimeout(() => signalAll("SIGKILL"), 1000).unref();
  };
  if (graceMs <= 0) finalKill();
  else if (signalAll("SIGTERM")) setTimeout(finalKill, graceMs).unref();
}
