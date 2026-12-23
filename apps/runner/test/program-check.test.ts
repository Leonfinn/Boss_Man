// BOS-4449 (DR-098 sections 8 and 9.1): agent programs start from files no command can read, and the runner checks the
// running program, not a file mode, before it is given any work. These tests use real processes and the real /proc: a
// program started from an execute-only copy (0111) refuses the read; the same program started from a readable copy (0755)
// gives it, and the run is stopped before its prompt. A runner started as root and a host with fs.suid_dumpable=1 make every
// process readable to the runner; that is simulated by a /proc source that reads everything.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { checkRunPrograms, programCheckMessage, realProc, type ProcSource } from "../src/program-check.js";
import { adapterCommand, HARDENED_MISSING, type ProgramLaunch } from "../src/program-launch.js";
import { SessionManager } from "../src/session-manager.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, "fake-program-acp.mjs");
let dir: string;
let privateNode: string;
let readableNode: string;
let sleepXo: string;
let sleepReadable: string;
let shXo: string;
const started: ChildProcess[] = [];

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
  sleepXo = copy("/bin/sleep", "sleep-xo", 0o111);
  sleepReadable = copy("/bin/sleep", "sleep-readable", 0o755);
  shXo = copy("/bin/sh", "sh-xo", 0o111);
});
afterAll(() => {
  for (const c of started) c.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

const LOGIN = { ANTHROPIC_API_KEY: "sk-ant-dummy-not-a-real-key", PATH: process.env.PATH ?? "/usr/bin:/bin" };
/** Starts a process with a dummy model login and waits until it has exec'd (its /proc/<pid>/exe is the program). */
async function startWithLogin(bin: string, args: string[], env: NodeJS.ProcessEnv = LOGIN): Promise<ChildProcess> {
  const c = spawn(bin, args, { env, stdio: "ignore" });
  started.push(c);
  await new Promise<void>((resolve, reject) => {
    c.once("spawn", () => resolve());
    c.once("error", reject);
  });
  return c;
}
/** Waits until pid has a child (a forked shell's command): polled, with a deadline. */
async function waitForChild(pid: number) {
  for (const deadline = Date.now() + 10_000; Date.now() < deadline; await new Promise((r) => setTimeout(r, 50))) {
    if (realProc.table().some((r) => r.ppid === pid)) return;
  }
  throw new Error(`no child of ${pid} within 10 s`);
}

describe("the start-up check reads the running program's /proc, not a file mode", () => {
  it("a program started from an execute-only file refuses the read: the check passes", async () => {
    const c = await startWithLogin(sleepXo, ["30"]);
    expect(realProc.environ(c.pid!)).toEqual({ state: "refused" });
    expect(await checkRunPrograms({ adapterPid: c.pid!, program: "OpenCode", programStartsChild: false, secretNames: ["ANTHROPIC_API_KEY"] })).toMatchObject({ ok: true });
  });

  it("the same program from a readable file (a wrong mode) gives the read: the check fails with a plain message", async () => {
    const c = await startWithLogin(sleepReadable, ["30"]);
    const r = await checkRunPrograms({ adapterPid: c.pid!, program: "OpenCode", programStartsChild: false, secretNames: ["ANTHROPIC_API_KEY"] });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/adapter process .* let the runner read its environment/) });
    expect(!r.ok && r.message).toMatch(/^This run was stopped before it started work, because the agent's own commands could have read OpenCode's login/);
    expect(!r.ok && r.message).toContain("Build and update runners");
  });

  it("an adapter and the program it starts, both execute-only: passes once the program shows", async () => {
    const c = await startWithLogin(shXo, ["-c", `${sleepXo} 30 & wait`]);
    await waitForChild(c.pid!);
    const r = await checkRunPrograms({ adapterPid: c.pid!, program: "Claude Code", programStartsChild: true, secretNames: ["ANTHROPIC_API_KEY"], waitMs: 5000 });
    expect(r).toMatchObject({ ok: true });
    expect(r.ok && r.protectedPids.length).toBeGreaterThanOrEqual(2);
  });

  it("a protected adapter whose program is readable and holds the login fails, naming the login (never its value)", async () => {
    const c = await startWithLogin(shXo, ["-c", `${sleepReadable} 30 & wait`]);
    await waitForChild(c.pid!);
    const r = await checkRunPrograms({ adapterPid: c.pid!, program: "Claude Code", programStartsChild: true, secretNames: ["ANTHROPIC_API_KEY"], waitMs: 5000 });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/holds ANTHROPIC_API_KEY$/) });
    expect(JSON.stringify(r)).not.toContain(LOGIN.ANTHROPIC_API_KEY);
  });

  it("fails closed when the program can't be found protected in time", async () => {
    const c = await startWithLogin(sleepXo, ["30"]);
    const r = await checkRunPrograms({ adapterPid: c.pid!, program: "Codex", programStartsChild: true, secretNames: ["OPENAI_API_KEY"], waitMs: 300, pollMs: 50 });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/wasn't found protected/) });
  });

  it("a runner started as root, or a host with fs.suid_dumpable=1, can read every process: the check fails", async () => {
    // Root reads every /proc/<pid>/environ; with suid_dumpable=1 no process is ever made undumpable. Either way every read works.
    const readsAll: ProcSource = { table: realProc.table, environ: () => ({ state: "readable", names: ["PATH", "ANTHROPIC_API_KEY"] }) };
    const c = await startWithLogin(sleepXo, ["30"]);
    const r = await checkRunPrograms({ adapterPid: c.pid!, program: "Claude Code", programStartsChild: true, secretNames: ["ANTHROPIC_API_KEY"], proc: readsAll });
    expect(r).toMatchObject({ ok: false });
    expect(!r.ok && r.message).toMatch(/must not run as root, and the host's fs\.suid_dumpable setting must be 0 or 2, not 1/);
  });

  it("the message is a plain sentence first, with the raw reason only after Details", () => {
    const m = programCheckMessage("Codex", "the adapter process (pid 7) let the runner read its environment");
    expect(m.split(" Details: ")[0]).not.toMatch(/\/proc|pid|environ|BOS-\d+/);
    expect(m).toMatch(/ Details: the adapter process \(pid 7\)/);
  });
});

describe("adapters start through the private execute-only Node (BOS-4449)", () => {
  const launch = (): ProgramLaunch => ({ privateNode, opencode: sleepXo });

  it("Claude's and Codex's adapters run as <private node> <script>; OpenCode from its fixed program path; no launch keeps the old command", () => {
    expect(adapterCommand("codex", FAKE, [], launch())).toEqual({ bin: privateNode, args: [FAKE] });
    expect(adapterCommand("claude", FAKE, ["x"], launch())).toEqual({ bin: privateNode, args: [FAKE, "x"] });
    expect(adapterCommand("opencode", "opencode", ["acp"], launch())).toEqual({ bin: sleepXo, args: ["acp"] });
    expect(adapterCommand("codex", FAKE, [], null)).toEqual({ bin: FAKE, args: [] });
    expect(adapterCommand("antigravity", "/x/agy", ["a"], launch())).toEqual({ bin: "/x/agy", args: ["a"] });
  });

  it("a missing private Node or program is refused, never a fallback to the readable Node or a name on PATH", () => {
    expect(() => adapterCommand("codex", FAKE, [], { privateNode: path.join(dir, "missing"), opencode: sleepXo })).toThrow(HARDENED_MISSING);
    expect(() => adapterCommand("opencode", "opencode", ["acp"], { privateNode, opencode: path.join(dir, "missing") })).toThrow(HARDENED_MISSING);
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
});

describe("a run is checked before it gets any work (BOS-4449)", () => {
  async function run(opts: { program?: string; proc?: ProcSource; launch?: ProgramLaunch | null }) {
    const events: RunnerEvent[] = [];
    const work = mkdtempSync(path.join(tmpdir(), "bm-xo-run-"));
    const prompted = path.join(work, "prompted");
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const m = new SessionManager({
      mcpUrl: "http://127.0.0.1:1/mcp",
      baseEnv: { PATH: process.env.PATH },
      // The run's environment comes from here (the base keeps only known names): the login and the fake's two settings.
      resolveEnv: async () => ({ ANTHROPIC_API_KEY: LOGIN.ANTHROPIC_API_KEY, FAKE_PROMPTED: prompted, ...(opts.program ? { FAKE_PROGRAM: opts.program } : {}) }),
      emit: (e) => {
        events.push(e);
        if (e.type === "run.ended") done();
      },
      adapterBins: { claude: FAKE },
      programLaunch: opts.launch === undefined ? { privateNode, opencode: sleepXo } : opts.launch,
      programCheck: { waitMs: 5000, ...(opts.proc ? { proc: opts.proc } : {}) },
    });
    const runId = randomUUID();
    m.handle({ type: "run.start", runId, agentId: randomUUID(), agentKind: "claude", model: null, fundingSourceId: randomUUID(), cwd: work, prompt: "x", mcpToken: "bm_x" });
    await Promise.race([ended, new Promise((r) => setTimeout(r, 30_000))]);
    m.shutdown();
    const end = events.find((e): e is Extract<RunnerEvent, { type: "run.ended" }> => e.type === "run.ended");
    return { end, prompted: existsSync(prompted), started: events.some((e) => e.type === "run.started") };
  }

  it("a normal start (private Node adapter, execute-only program) passes the check and gets its prompt", async () => {
    const r = await run({ program: sleepXo });
    expect(r.end).toMatchObject({ stopReason: "end_turn", error: null });
    expect(r.prompted).toBe(true);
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
    const r = await run({ program: sleepXo, proc: { table: realProc.table, environ: () => ({ state: "readable", names: ["ANTHROPIC_API_KEY"] }) } });
    expect(r.end?.error).toMatch(/^This run was stopped before it started work/);
    expect(r.prompted).toBe(false);
  });
});
