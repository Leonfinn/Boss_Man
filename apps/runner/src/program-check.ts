// BOS-4449 (DR-098 section 8, Jane's condition 1): the start-up check on the running program, not on a file mode. After the
// agent program has started and before it is given any work, the runner tries to open /proc/<pid>/environ of the adapter it
// started and of every process the adapter has started by then (the program itself, and its helpers). The runner reads /proc
// as the same user as the agent's commands, outside their fence, so a read that works for the runner would work for a command
// too. The program and the adapter must refuse it; any other process that can be read must hold none of the run's secret
// names. Otherwise the run stops with a plain message that says what to do.
//
// What makes a read work: a program file the user can read (an image or pack from before this change, a pin that unpacks
// itself to a readable file), a runner started as root (root reads every process's /proc), or a host with
// fs.suid_dumpable=1 (every process stays dumpable). A file-mode check would see only the first.
import { readFileSync } from "node:fs";
import { readProcTable, type ProcRow } from "./run-procs.js";

/** What one /proc/<pid>/environ open gave: refused (protected), gone, or readable with these variable names. */
export type EnvironRead = { state: "refused" } | { state: "gone" } | { state: "readable"; names: string[] };

export type ProcSource = {
  /** Every live process's parent (from /proc/<pid>/stat, which stays readable for a protected process). */
  table: () => ProcRow[];
  environ: (pid: number) => EnvironRead;
};

/** The real /proc. A refusal is EACCES or EPERM; a process that has gone (ENOENT, ESRCH) is not a finding. */
export const realProc: ProcSource = {
  table: () => readProcTable(),
  environ: (pid) => {
    try {
      const text = readFileSync(`/proc/${pid}/environ`, "latin1");
      return { state: "readable", names: text.split("\0").filter(Boolean).map((kv) => kv.split("=")[0]!) };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      return code === "EACCES" || code === "EPERM" ? { state: "refused" } : { state: "gone" };
    }
  },
};

export type ProgramCheckResult = { ok: true; protectedPids: number[]; readablePids: number[] } | { ok: false; reason: string; message: string };

/** What a failed check tells the owner: what happened and the three things that cause it, plainly. */
export function programCheckMessage(program: string, reason: string): string {
  return (
    `This run was stopped before it started work, because the agent's own commands could have read ${program}'s login from the running program. ` +
    "Press Build and update runners in Settings → Server and runner → Updates so the agent programs are installed so that they can't be read. " +
    "If it happens again, the server's host needs two settings checked: the runner container must not run as root, and the host's fs.suid_dumpable setting must be 0 or 2, not 1. " +
    `Details: ${reason}.`
  );
}

const descendantsOf = (root: number, rows: ProcRow[]): number[] => {
  const children = new Map<number, number[]>();
  for (const r of rows) {
    const list = children.get(r.ppid);
    if (list) list.push(r.pid);
    else children.set(r.ppid, [r.pid]);
  }
  const out: number[] = [];
  const queue = [root];
  while (queue.length) {
    for (const c of children.get(queue.pop()!) ?? []) {
      if (out.includes(c)) continue;
      out.push(c);
      queue.push(c);
    }
  }
  return out;
};

/**
 * Checks a started run's processes (BOS-4449). `adapterPid` is the process the runner started (after the start wrapper and the
 * fence helper exec'd into it). `programStartsChild`: Claude's and Codex's adapters start the real program as a child, which
 * must be found and refused within `waitMs`; OpenCode is its own adapter. `secretNames`: the run's granted secret names, which
 * no readable process may hold.
 */
export async function checkRunPrograms(opts: {
  adapterPid: number;
  /** The program's name for the message: "Claude Code", "Codex", "OpenCode". */
  program: string;
  programStartsChild: boolean;
  secretNames: string[];
  waitMs?: number;
  pollMs?: number;
  proc?: ProcSource;
}): Promise<ProgramCheckResult> {
  const proc = opts.proc ?? realProc;
  const secret = new Set(opts.secretNames);
  const waitMs = opts.waitMs ?? 10_000;
  const pollMs = opts.pollMs ?? 100;
  const fail = (reason: string): ProgramCheckResult => ({ ok: false, reason, message: programCheckMessage(opts.program, reason) });
  const adapter = proc.environ(opts.adapterPid);
  if (adapter.state === "gone") return fail("the adapter process had already ended when it was checked");
  if (adapter.state === "readable") return fail(`the adapter process (pid ${opts.adapterPid}) let the runner read its environment`);
  const deadline = Date.now() + waitMs;
  for (;;) {
    const kids = descendantsOf(opts.adapterPid, proc.table());
    const protectedPids = [opts.adapterPid];
    const readablePids: number[] = [];
    for (const pid of kids) {
      const r = proc.environ(pid);
      if (r.state === "refused") protectedPids.push(pid);
      else if (r.state === "readable") {
        const held = r.names.filter((n) => secret.has(n));
        if (held.length) return fail(`a process the program started (pid ${pid}) let the runner read its environment, which holds ${held.sort().join(", ")}`);
        readablePids.push(pid);
      }
    }
    // The program itself: a protected child of the adapter. Until it shows, wait; past the deadline, fail closed.
    if (!opts.programStartsChild || protectedPids.length > 1) return { ok: true, protectedPids, readablePids };
    if (Date.now() >= deadline) return fail(`the agent program's process wasn't found protected under the adapter within ${Math.round(waitMs / 1000)} s`);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
