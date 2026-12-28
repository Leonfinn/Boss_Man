// BOS-4449 (DR-098 sections 8 and 9.1): agent programs start from files no command can read, and the runner checks the
// running program, not a file mode, before it is given any work. These tests use real processes and the real /proc: a
// program started from an execute-only copy (0111) refuses the read; the same program started from a readable copy (0755)
// gives it, and the run is stopped before its prompt. A runner started as root and a host with fs.suid_dumpable=1 make every
// process readable to the runner; that is simulated by a /proc source that reads everything.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { checkRunPrograms, programCheckMessage, programNotCheckedMessage, realProc, type ProcSource } from "../src/program-check.js";
import { adapterCommand, HARDENED_MISSING, HARDENED_STRIP_ENV_SHELL, NO_SIGNAL_DEBUGGER, programLaunchFromEnv, programProcessNames, type ProgramLaunch } from "../src/program-launch.js";
import { SessionManager } from "../src/session-manager.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fake-program-acp.mjs");
let dir: string;
let privateNode: string;
let readableNode: string;
let sleepXo: string;
let sleepReadable: string;
const started: ChildProcess[] = [];
const HOLD = ["-e", "setTimeout(() => {}, 30_000)"];
const SPAWN_CHILDREN =
  "for (const b of process.argv.slice(1)) require('node:child_process').spawn(b, ['-e', 'setTimeout(() => {}, 30_000)'], { stdio: 'ignore' }); setTimeout(() => {}, 30_000);";

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "bm-xo-"));
  const copy = (from: string, name: string, mode: number) => {
    const to = path.join(dir, name);
    copyFileSync(from, to);
    chmodSync(to, mode);
    return to;
  };
  privateNode = copy(process.execPath, "node-private", 0o111);
  readableNode = copy(process.execPath, "node-readable", 0o755);
  // BOS-4935: stand-ins are hard links to the Node copies, not /bin/sleep or /bin/sh. On Ubuntu 26.04 (GitHub's
  // ubuntu-latest), /bin/sleep is a uutils multicall binary that dispatches on argv[0], so renamed copies exit at once.
  sleepXo = path.join(dir, "sleep-xo");
  linkSync(privateNode, sleepXo);
  sleepReadable = path.join(dir, "sleep-readable");
  linkSync(readableNode, sleepReadable);
});
afterAll(() => {
  for (const c of started) c.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

const LOGIN = { ANTHROPIC_API_KEY: "sk-ant-dummy-not-a-real-key", PATH: process.env.PATH ?? "/usr/bin:/bin" };
/** Starts a process with a dummy model login and waits until the spawn has happened. */
async function startWithLogin(bin: string, args: string[], env: NodeJS.ProcessEnv = LOGIN, stdio: "ignore" | "pipe" = "ignore"): Promise<ChildProcess> {
  const c = spawn(bin, args, { env, stdio });
  started.push(c);
  await new Promise<void>((resolve, reject) => {
    c.once("spawn", () => resolve());
    c.once("error", reject);
  });
  return c;
}
/** Waits, polled with a deadline, until pid has a child that has exec'd `comm` (a fork not yet exec'd still has its parent's name). */
async function waitForChildNamed(pid: number, comm: string) {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 50))) {
    if (realProc.table().some((r) => r.ppid === pid && realProc.comm(r.pid) === comm)) return;
  }
  throw new Error(`no child of ${pid} named ${comm} within 10 s`);
}

describe("the start-up check reads the running program's /proc, not a file mode", () => {
  it("a program started from an execute-only file refuses the read: the check passes", async () => {
    const c = await startWithLogin(sleepXo, HOLD);
    expect(realProc.environ(c.pid!)).toEqual({ state: "refused" });
    expect(realProc.comm(c.pid!)).toBe("sleep-xo"); // the name stays readable for a protected process
    expect(await checkRunPrograms({ adapterPid: c.pid!, program: "OpenCode", programNames: [], secretNames: ["ANTHROPIC_API_KEY"] })).toMatchObject({ ok: true });
  });

  it("the same program from a readable file (a wrong mode) gives the read: the check fails with a plain message", async () => {
    const c = await startWithLogin(sleepReadable, HOLD);
    const r = await checkRunPrograms({ adapterPid: c.pid!, program: "OpenCode", programNames: [], secretNames: ["ANTHROPIC_API_KEY"] });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/adapter process .* let the runner read its environment/) });
    expect(!r.ok && r.message).toMatch(/^This run was stopped before it started work, because the agent's own commands could have read OpenCode's login/);
    expect(!r.ok && r.message).toContain("Build and update runners");
  });

  it("an adapter and the program it starts, both execute-only: passes once the program shows", async () => {
    const c = await startWithLogin(privateNode, ["-e", SPAWN_CHILDREN, sleepXo]);
    const r = await checkRunPrograms({ adapterPid: c.pid!, program: "Claude Code", programNames: ["sleep-xo"], secretNames: ["ANTHROPIC_API_KEY"], waitMs: 10_000 });
    expect(r).toMatchObject({ ok: true });
    expect(r.ok && r.protectedPids).toHaveLength(2);
  });

  it("a protected adapter whose program is readable and holds the login fails, naming the login (never its value)", async () => {
    // Round 1 (Freddy and Rod): the old check could see the shell's fork before it exec'd the readable program, take it for
    // the protected program and pass (3 in 400). The program is now found by its name, which a fork does not have yet.
    const c = await startWithLogin(privateNode, ["-e", SPAWN_CHILDREN, sleepReadable]);
    const r = await checkRunPrograms({ adapterPid: c.pid!, program: "Claude Code", programNames: ["sleep-readable"], secretNames: ["ANTHROPIC_API_KEY"], waitMs: 10_000 });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/agent program's process .* sleep-readable\) let the runner read its environment, which holds ANTHROPIC_API_KEY$/) });
    expect(JSON.stringify(r)).not.toContain(LOGIN.ANTHROPIC_API_KEY);
  });

  it("a fork of the adapter that hasn't exec'd yet is never taken for the program", async () => {
    // The adapter (pid 10) and its fork (pid 11) share the adapter's name and are both refused: that is not the program.
    const fork: ProcSource = {
      table: () => [{ pid: 11, ppid: 10, pgrp: 10, start: "1" }],
      comm: () => "node",
      environ: () => ({ state: "refused" }),
    };
    const r = await checkRunPrograms({ adapterPid: 10, program: "Codex", programNames: ["codex"], secretNames: ["OPENAI_API_KEY"], waitMs: 200, pollMs: 50, proc: fork });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/no process named codex showed under the adapter/) });
  });

  it("a fork of the program that exec's into git between the name read and the environment read is not taken for a readable program (Jane, round 2)", async () => {
    // pid 11 is the protected program; pid 12 was its fork (named codex) when its name was read, and git by the environment read.
    const reads = new Map<number, number>();
    const execing: ProcSource = {
      table: () => [
        { pid: 11, ppid: 10, pgrp: 10, start: "1" },
        { pid: 12, ppid: 11, pgrp: 10, start: "2" },
      ],
      comm: (pid) => {
        reads.set(pid, (reads.get(pid) ?? 0) + 1);
        return pid === 12 && reads.get(pid)! > 1 ? "git" : "codex";
      },
      environ: (pid) => (pid === 12 ? { state: "readable", names: ["OPENAI_API_KEY", "PATH"] } : { state: "refused" }),
    };
    const r = await checkRunPrograms({ adapterPid: 10, program: "Codex", programNames: ["codex"], secretNames: ["OPENAI_API_KEY"], waitMs: 200, pollMs: 50, proc: execing });
    expect(r).toMatchObject({ ok: true, protectedPids: [10, 11], readableWithLogin: ["12 git: OPENAI_API_KEY"] });
  });

  it("a readable process that isn't the program (a local tool server, a slow git) holding the login: the run goes on, and it is named for the log", async () => {
    const c = await startWithLogin(privateNode, ["-e", SPAWN_CHILDREN, sleepReadable, sleepXo]);
    await waitForChildNamed(c.pid!, "sleep-readable");
    const r = await checkRunPrograms({ adapterPid: c.pid!, program: "Claude Code", programNames: ["sleep-xo"], secretNames: ["ANTHROPIC_API_KEY"], waitMs: 10_000 });
    expect(r).toMatchObject({ ok: true, readableWithLogin: [expect.stringMatching(/^\d+ sleep-readable: ANTHROPIC_API_KEY$/)] });
  });

  it("fails closed when the program can't be found in time, worded as not confirmed (not as root or suid_dumpable)", async () => {
    const c = await startWithLogin(sleepXo, HOLD);
    const r = await checkRunPrograms({ adapterPid: c.pid!, program: "Codex", programNames: ["codex"], secretNames: ["OPENAI_API_KEY"], waitMs: 300, pollMs: 50 });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/no process named codex showed/) });
    expect(!r.ok && r.message).toMatch(/^This run was stopped before it started work, because Codex didn't start the way the runner expects/);
    expect(!r.ok && r.message).not.toMatch(/root|suid_dumpable/);
  });

  it("an adapter that has already ended is worded as not confirmed, not as a readable login", async () => {
    const gone: ProcSource = { table: () => [], comm: () => null, environ: () => ({ state: "gone" }) };
    const r = await checkRunPrograms({ adapterPid: 10, program: "Codex", programNames: ["codex"], secretNames: [], proc: gone });
    expect(!r.ok && r.message).toBe(programNotCheckedMessage("Codex", "the adapter process had already ended when it was checked"));
  });

  it("a runner started as root, or a host with fs.suid_dumpable=1, can read every process: the check fails", async () => {
    // Root reads every /proc/<pid>/environ; with suid_dumpable=1 no process is ever made undumpable. Either way every read works.
    const readsAll: ProcSource = { table: realProc.table, comm: realProc.comm, environ: () => ({ state: "readable", names: ["PATH", "ANTHROPIC_API_KEY"] }) };
    const c = await startWithLogin(sleepXo, HOLD);
    const r = await checkRunPrograms({ adapterPid: c.pid!, program: "Claude Code", programNames: ["sleep-xo"], secretNames: ["ANTHROPIC_API_KEY"], proc: readsAll });
    expect(r).toMatchObject({ ok: false });
    expect(!r.ok && r.message).toMatch(/must not run as root, and the host's fs\.suid_dumpable setting must be 0 or 2, not 1/);
  });

  it("the messages are a plain sentence first, with the raw reason only after Details", () => {
    for (const m of [programCheckMessage("Codex", "the adapter process (pid 7) let the runner read its environment"), programNotCheckedMessage("Codex", "the adapter process (pid 7) ended")]) {
      expect(m.split(" Details: ")[0]).not.toMatch(/\/proc|pid|environ|BOS-\d+/);
      expect(m).toMatch(/ Details: the adapter process \(pid 7\)/);
    }
  });

  it("the program's process names: Claude's executable (the pack's link or claude.exe), Codex's native program, none for OpenCode", () => {
    expect(programProcessNames("claude", { CLAUDE_CODE_EXECUTABLE: "/opt/pack/node_modules/.bin/claude" })).toEqual(["claude", "claude.exe"]);
    expect(programProcessNames("claude", { CLAUDE_CODE_EXECUTABLE: "/x/a-very-long-program-name" })).toContain("a-very-long-pro"); // the kernel keeps 15 bytes
    expect(programProcessNames("codex", { CODEX_PATH: "/x/vendor/x86_64-unknown-linux-musl/bin/codex" })).toEqual(["codex"]);
    expect(programProcessNames("opencode", {})).toEqual([]);
  });
});

describe("adapters start through the private execute-only Node (BOS-4449)", () => {
  const launch = (): ProgramLaunch => ({ privateNode, opencode: sleepXo, codex: sleepXo });

  it("Claude's and Codex's adapters run as <private node> --disable-sigusr1 <script>; Codex's adapter starts Codex's program directly; no launch keeps the old command", () => {
    expect(adapterCommand("codex", FAKE, [], launch())).toEqual({ bin: privateNode, args: [NO_SIGNAL_DEBUGGER, FAKE], env: { CODEX_PATH: sleepXo } });
    expect(adapterCommand("claude", FAKE, ["x"], launch())).toEqual({ bin: privateNode, args: [NO_SIGNAL_DEBUGGER, FAKE, "x"] });
    expect(adapterCommand("opencode", "opencode", ["acp"], launch())).toEqual({ bin: sleepXo, args: ["acp"] });
    expect(adapterCommand("codex", FAKE, [], null)).toEqual({ bin: FAKE, args: [] });
    expect(adapterCommand("antigravity", "/x/agy", ["a"], launch())).toEqual({ bin: "/x/agy", args: ["a"] });
  });

  it("the options the adapter's Node needs (the hook Codex's adapter starts behind, BOS-4629) go before the script on either launch, after the switch", () => {
    const hook = ["--import", "file:///app/hook.mjs"];
    expect(adapterCommand("codex", FAKE, ["x"], launch(), hook)).toEqual({ bin: privateNode, args: [NO_SIGNAL_DEBUGGER, ...hook, FAKE, "x"], env: { CODEX_PATH: sleepXo } });
    expect(adapterCommand("codex", FAKE, ["x"], null, hook)).toEqual({ bin: process.execPath, args: [...hook, FAKE, "x"] });
  });

  it("a missing private Node or program is refused, never a fallback to the readable Node or a name on PATH", () => {
    expect(() => adapterCommand("codex", FAKE, [], { privateNode: path.join(dir, "missing"), opencode: sleepXo })).toThrow(HARDENED_MISSING);
    expect(() => adapterCommand("opencode", "opencode", ["acp"], { privateNode, opencode: path.join(dir, "missing") })).toThrow(HARDENED_MISSING);
    expect(() => adapterCommand("opencode", "opencode", ["acp"], { privateNode, opencode: sleepXo, stripEnvShell: path.join(dir, "missing-wrapper") })).toThrow(/protected OpenCode command wrapper/);
    expect(() => adapterCommand("codex", FAKE, [], { privateNode, opencode: sleepXo, codex: path.join(dir, "missing") })).toThrow(/no Codex program/);
    expect(programLaunchFromEnv({ BOSSMAN_HARDENED_PROGRAMS: "1" })?.stripEnvShell).toBe(HARDENED_STRIP_ENV_SHELL);
    expect(programLaunchFromEnv({ BOSSMAN_HARDENED_PROGRAMS: "0" })).toBeNull();
  });

  // BOS-5032: OpenCode's strip-env-shell.sh ran on readable /bin/sh, so /proc/<pid>/environ stayed readable with
  // OPENCODE_CONFIG_CONTENT until `exec "$real"`, causing intermittent canary noProcessShowsLogin failures. Running the
  // wrapper on an execute-only copy of /bin/sh keeps /proc/<pid>/environ refused for its entire pre-exec lifetime.
  it("a shell wrapper started through an execute-only sh refuses /proc environ while holding a login, unlike readable /bin/sh (BOS-5032)", async () => {
    const shXo = path.join(dir, "sh-private");
    copyFileSync(realpathSync("/bin/sh"), shXo);
    chmodSync(shXo, 0o111);
    const body = 'printf "ready\\n"\nread _hold\n';
    const xoWrapper = path.join(dir, "strip-xo.sh");
    const plainWrapper = path.join(dir, "strip-plain.sh");
    writeFileSync(xoWrapper, `#!${shXo}\n${body}`, { mode: 0o755 });
    writeFileSync(plainWrapper, `#!/bin/sh\n${body}`, { mode: 0o755 });
    const startReady = async (script: string) => {
      const c = spawn(script, [], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OPENCODE_CONFIG_CONTENT: '{"dummy":"secret"}' }, stdio: ["pipe", "pipe", "pipe"] });
      started.push(c);
      await new Promise<void>((resolve, reject) => {
        c.stdout!.once("data", () => resolve());
        c.once("exit", (code) => reject(new Error(`${script} exited early (${code})`)));
      });
      return c;
    };
    const xo = await startReady(xoWrapper);
    const plain = await startReady(plainWrapper);
    try {
      expect(realProc.environ(xo.pid!)).toEqual({ state: "refused" });
      expect(realProc.environ(plain.pid!)).toMatchObject({ state: "readable", names: expect.arrayContaining(["OPENCODE_CONFIG_CONTENT"]) });
    } finally {
      xo.stdin!.end();
      plain.stdin!.end();
    }
  });

  it("a program started execute-only can't read even its own /proc/self/environ (what OpenCode's own read tool does), a readable one can", () => {
    // The kernel makes a not-dumpable process's /proc files root's, so the open is refused for the process itself too.
    const selfRead = "try { require('fs').readFileSync('/proc/self/environ'); console.log('read') } catch (e) { console.log(e.code) }";
    expect(spawnSync(privateNode, ["-e", selfRead], { env: LOGIN, encoding: "utf8" }).stdout.trim()).toBe("EACCES");
    expect(spawnSync(readableNode, ["-e", selfRead], { env: LOGIN, encoding: "utf8" }).stdout.trim()).toBe("read");
  });

  it("a Node script started by the private Node can't be read; by the readable Node it can", async () => {
    const xo = await startWithLogin(privateNode, ["-e", "setTimeout(() => {}, 30000)"]);
    const plain = await startWithLogin(readableNode, ["-e", "setTimeout(() => {}, 30000)"]);
    expect(realProc.environ(xo.pid!)).toEqual({ state: "refused" });
    expect(realProc.environ(plain.pid!)).toMatchObject({ state: "readable", names: expect.arrayContaining(["ANTHROPIC_API_KEY"]) });
  });

  it("SIGUSR1, which any command of the same user can send, opens no debugger in an adapter started as the runner starts it (Jane, round 1)", async () => {
    // --inspect-port=0: a debugger, if one opens, takes a free port, so two runs of this test never meet on 9229.
    // Signalled only once the adapter answers ACP's initialize: before Node has set itself up, SIGUSR1 ends any Node.
    const startAdapter = async (args: string[]) => {
      const c = await startWithLogin(privateNode, ["--inspect-port=0", ...args], LOGIN, "pipe");
      let err = "";
      c.stderr!.on("data", (d) => (err += String(d)));
      const answered = new Promise<void>((resolve) => c.stdout!.once("data", () => resolve()));
      c.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
      await answered;
      return { c, err: () => err };
    };
    // The control, started without the switch (the command before this round): the signal opens the debugger, and how long
    // that took on this machine sets how long the hardened adapter is watched below (the baseline, never a fixed guess).
    const open = await startAdapter([FAKE]);
    const t0 = Date.now();
    process.kill(open.c.pid!, "SIGUSR1");
    for (const deadline = Date.now() + 20_000; !/Debugger listening/.test(open.err()) && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 20));
    expect(open.err()).toMatch(/Debugger listening/);
    const baseline = Date.now() - t0;
    const hardened = await startAdapter(adapterCommand("claude", FAKE, [], launch()).args);
    process.kill(hardened.c.pid!, "SIGUSR1");
    // With the switch Node leaves SIGUSR1 to its default, which ends the adapter (a command can end its own run, as the same
    // signal already ends Claude Code's and OpenCode's programs; Jane, round 1: not a leak). Watched until it ends, or for
    // five times the control's time.
    for (const deadline = Date.now() + Math.max(1000, 5 * baseline); hardened.c.exitCode === null && hardened.c.signalCode === null && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 20));
    expect(hardened.err()).not.toMatch(/Debugger listening/);
    expect([null, "SIGUSR1"]).toContain(hardened.c.signalCode);
  });
});

describe("a run is checked before it gets any work (BOS-4449)", () => {
  async function run(opts: { program?: string; helper?: string; proc?: ProcSource; launch?: ProgramLaunch | null; stopWhileChecking?: boolean }) {
    const events: RunnerEvent[] = [];
    const runId = randomUUID();
    // stopWhileChecking: the second check sees the program late (hidden until the Stop is sent), and the Stop is sent the
    // first time the check finds it running, so it lands while the check is still waiting (Rod, round 2).
    let stopped = false;
    const late: ProcSource = {
      ...realProc,
      comm: (pid) => {
        const c = realProc.comm(pid);
        if (c !== "sleep-xo" || stopped) return c;
        stopped = true;
        m.handle({ type: "run.cancel", runId });
        return "not-yet";
      },
    };
    const proc = opts.stopWhileChecking ? late : opts.proc;
    const logs: string[] = [];
    const work = mkdtempSync(path.join(tmpdir(), "bm-xo-run-"));
    const prompted = path.join(work, "prompted");
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const m = new SessionManager({
      mcpUrl: "http://127.0.0.1:1/mcp",
      baseEnv: { PATH: process.env.PATH },
      // The run's environment comes from here (the base keeps only known names): the login and the fake's settings. The fake
      // starts FAKE_PROGRAM the way claude-agent-acp starts CLAUDE_CODE_EXECUTABLE, so both name the same file.
      resolveEnv: async () => ({
        ANTHROPIC_API_KEY: LOGIN.ANTHROPIC_API_KEY,
        FAKE_PROMPTED: prompted,
        ...(opts.program ? { FAKE_PROGRAM: opts.program, CLAUDE_CODE_EXECUTABLE: opts.program } : {}),
        ...(opts.helper ? { FAKE_HELPER: opts.helper } : {}),
      }),
      emit: (e) => {
        events.push(e);
        if (e.type === "run.ended") done();
      },
      log: (l) => logs.push(l),
      adapterBins: { claude: FAKE },
      programLaunch: opts.launch === undefined ? { privateNode, opencode: sleepXo } : opts.launch,
      programCheck: { waitMs: 10_000, ...(proc ? { proc } : {}) },
    });
    m.handle({ type: "run.start", runId, agentId: randomUUID(), agentKind: "claude", model: null, fundingSourceId: randomUUID(), cwd: work, prompt: "x", mcpToken: "bm_x" });
    await ended; // the test's own time limit ends a run that never does
    m.shutdown();
    const end = events.find((e): e is Extract<RunnerEvent, { type: "run.ended" }> => e.type === "run.ended");
    return { end, logs, prompted: existsSync(prompted), started: events.some((e) => e.type === "run.started") };
  }

  it("a normal start (private Node adapter, execute-only program) passes the check and gets its prompt", async () => {
    const r = await run({ program: sleepXo });
    expect(r.end).toMatchObject({ stopReason: "end_turn", error: null });
    expect(r.prompted).toBe(true);
  });

  it("a run whose program also starts a readable helper holding the login (a local tool server, a slow git) still gets its prompt", async () => {
    // Round 1 (Freddy, blockers 1 and 2): any readable process holding a login name stopped every such run.
    const r = await run({ program: sleepXo, helper: sleepReadable });
    expect(r.end).toMatchObject({ stopReason: "end_turn", error: null });
    expect(r.prompted).toBe(true);
    expect(r.logs.join("\n")).toMatch(/sleep-readable: ANTHROPIC_API_KEY/);
  });

  it("a Stop pressed while the program check is still waiting ends the run, and the program never gets its prompt (Rod, round 2)", async () => {
    const r = await run({ program: sleepXo, stopWhileChecking: true });
    expect(r.end).toMatchObject({ stopReason: "cancelled", error: null });
    expect(r.prompted).toBe(false);
  });

  it("a program started from a readable file stops the run before its prompt, with the plain message", async () => {
    const r = await run({ program: sleepReadable });
    expect(r.end?.error).toMatch(/^This run was stopped before it started work/);
    expect(r.end?.error).toMatch(/holds ANTHROPIC_API_KEY/);
    expect(r.prompted).toBe(false);
    expect(r.started).toBe(false);
  });

  it("an adapter started by the readable Node (an image from before this change) stops the run before the session opens", async () => {
    const r = await run({ program: sleepXo, launch: { privateNode: readableNode, opencode: sleepXo } });
    expect(r.end?.error).toMatch(/adapter process .* let the runner read its environment/);
    expect(r.prompted).toBe(false);
  });

  it("a runner that can read every process (root, or fs.suid_dumpable=1) stops the run", async () => {
    const r = await run({ program: sleepXo, proc: { table: realProc.table, comm: realProc.comm, environ: () => ({ state: "readable", names: ["ANTHROPIC_API_KEY"] }) } });
    expect(r.end?.error).toMatch(/^This run was stopped before it started work/);
    expect(r.prompted).toBe(false);
  });
});
