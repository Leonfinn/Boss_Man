// BOS-4449 (DR-098 section 8, Jane's condition 1): the start-up check on the running program, not on a file mode. After the
// agent program has started and before it is given any work, the runner tries to open /proc/<pid>/environ of the adapter it
// started and of the agent program the adapter started. The runner reads /proc as the same user as the agent's commands,
// outside their fence, so a read that works for the runner would work for a command too. The program and the adapter must
// refuse it; otherwise the run stops with a plain message that says what to do.
//
// The program is told apart from everything else the adapter starts by its process name (/proc/<pid>/comm, readable for every
// process), never by "a second protected process": a fork of the adapter that has not exec'd yet is still a copy of the
// protected adapter and would pass for it (Freddy and Rod, round 1). Anything else the program starts before it gets work (a
// project's local tool server, a hook, a slow `git`) is not the program: a readable one holding a login name is reported to
// the runner's log, never a reason to stop the run, because this ticket does not take logins out of those processes. Each
// remaining case has its open ticket (DR-098 section 10; the image canary's KNOWN_LOGIN_HELPERS): Claude's own git on a
// subscription token, BOS-4634; Codex's own git and shell snapshot, BOS-4631; OpenCode's own git and local tool servers,
// BOS-4633 (Claude's commands, hooks, local tool servers and git on paid API keys were closed in BOS-4627).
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
  /** The process's name (/proc/<pid>/comm, world-readable), or null when it has gone. */
  comm: (pid: number) => string | null;
};

/** The real /proc. A refusal is EACCES or EPERM; a process that has gone (ENOENT, ESRCH) is not a finding. */
export const realProc: ProcSource = {
  table: () => readProcTable(),
  comm: (pid) => {
    try {
      return readFileSync(`/proc/${pid}/comm`, "utf8").replace(/\n$/, "");
    } catch {
      return null;
    }
  },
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

export type ProgramCheckResult =
  | {
      ok: true;
      /** The adapter, and the program when the adapter starts one. */
      protectedPids: number[];
      /** Other processes the adapter had started whose environment the runner could read and which hold a login name: "pid comm: NAMES". For the log. */
      readableWithLogin: string[];
    }
  | { ok: false; reason: string; message: string };

/** What a failed check tells the owner when a read worked: what happened and the three things that cause it, plainly. */
export function programCheckMessage(program: string, reason: string): string {
  return (
    `This run was stopped before it started work, because the agent's own commands could have read ${program}'s login from the running program. ` +
    "Press Build and update runners in Settings → Server and runner → Updates so the agent programs are installed so that they can't be read. " +
    "If it happens again, the server's host needs two settings checked: the runner container must not run as root, and the host's fs.suid_dumpable setting must be 0 or 2, not 1. " +
    `Details: ${reason}.`
  );
}

/**
 * What a failed check tells the owner when no read worked but the check could not finish (Rod, round 1): the adapter ended
 * early, or the program never showed. Nothing was readable, so the wording doesn't point at root or suid_dumpable.
 */
export function programNotCheckedMessage(program: string, reason: string): string {
  return (
    `This run was stopped before it started work, because ${program} didn't start the way the runner expects, so the runner couldn't confirm its login is out of reach of the agent's commands. ` +
    "The next run tries again by itself. If every run stops like this, press Build and update runners in Settings → Server and runner → Updates. " +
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
 * fence helper exec'd into it). `programNames`: the process names of the program the adapter starts (program-launch.ts,
 * programProcessNames), which must show under the adapter and be refused within `waitMs`; empty when the adapter is the
 * program (OpenCode), or when only the adapter is checked. `secretNames`: the run's login names, looked for (names only) in
 * any other readable process, for the log.
 */
export async function checkRunPrograms(opts: {
  adapterPid: number;
  /** The program's name for the message: "Claude Code", "Codex", "OpenCode". */
  program: string;
  programNames: string[];
  secretNames: string[];
  waitMs?: number;
  pollMs?: number;
  proc?: ProcSource;
}): Promise<ProgramCheckResult> {
  const proc = opts.proc ?? realProc;
  const secret = new Set(opts.secretNames);
  const names = new Set(opts.programNames);
  const waitMs = opts.waitMs ?? 10_000;
  const pollMs = opts.pollMs ?? 100;
  const readable = (reason: string): ProgramCheckResult => ({ ok: false, reason, message: programCheckMessage(opts.program, reason) });
  const unchecked = (reason: string): ProgramCheckResult => ({ ok: false, reason, message: programNotCheckedMessage(opts.program, reason) });
  const adapter = proc.environ(opts.adapterPid);
  if (adapter.state === "gone") return unchecked("the adapter process had already ended when it was checked");
  if (adapter.state === "readable") return readable(`the adapter process (pid ${opts.adapterPid}) let the runner read its environment`);
  const deadline = Date.now() + waitMs;
  for (;;) {
    const kids = descendantsOf(opts.adapterPid, proc.table());
    let program: number | null = null;
    const others: string[] = [];
    for (const pid of kids) {
      let comm = proc.comm(pid);
      if (comm === null) continue;
      const r = proc.environ(pid);
      // Jane, round 2: a fork of the program that exec'd (say into git) between the two reads still had the program's name
      // when it was read; it is not the program. Read again after a readable result, so a good run isn't stopped for it.
      if (names.has(comm) && r.state === "readable") comm = proc.comm(pid) ?? comm;
      if (names.has(comm)) {
        if (r.state === "readable") return readable(`the agent program's process (pid ${pid}, ${comm}) let the runner read its environment${heldText(r.names, secret)}`);
        if (r.state === "refused") program ??= pid;
      } else if (r.state === "readable") {
        const held = r.names.filter((n) => secret.has(n)).sort();
        if (held.length) others.push(`${pid} ${comm}: ${held.join(", ")}`);
      }
    }
    if (!names.size) return { ok: true, protectedPids: [opts.adapterPid], readableWithLogin: others };
    if (program !== null) return { ok: true, protectedPids: [opts.adapterPid, program], readableWithLogin: others };
    if (proc.environ(opts.adapterPid).state === "gone") return unchecked("the adapter process ended before the agent program showed");
    if (Date.now() >= deadline) return unchecked(`no process named ${[...names].join(" or ")} showed under the adapter within ${Math.round(waitMs / 1000)} s`);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

const heldText = (names: string[], secret: Set<string>) => {
  const held = names.filter((n) => secret.has(n)).sort();
  return held.length ? `, which holds ${held.join(", ")}` : "";
};
