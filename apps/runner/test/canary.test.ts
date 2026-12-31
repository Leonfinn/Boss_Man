// Drives the same canary the image runs before it's promoted (R52): a session of each agent kind,
// plain and inside the agent fence (BOS-321), using the agents that ship with the runner.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { CANARY_HOOK_COMM, CANARY_STDIO_TOOL, CANARY_TOOL_COMM, knownLoginHelper, mergeProcessLogins, nodeOptionsOf, processChecks, runCanary, runProcessLogins, setUpCanaryProject, setUpClaudeCanaryHooks, standingFilesReviewed, startCanaryModel } from "../src/canary.js";
import { levelFor, probeLandlock } from "../src/fence.js";
import { realProc } from "../src/program-check.js";
import { retryRemoveFolder } from "../src/retry-remove-folder.js";
import { SessionManager } from "../src/session-manager.js";
import { claudeAdapterBin } from "./claude-adapter.js";

const level = levelFor(probeLandlock().abi).level;
// BOS-4439: every kind also reaches the stand-in tool server with its login and hides it from commands; Codex and OpenCode
// hide their model login from commands as well, and still reach the model (modelReached).
const BASE = { sessionStarted: true, modelReached: true, permissionAsked: true, toolRan: true, answered: true, endedCleanly: true, toolServerReached: true, toolLoginHidden: true };
const PLAIN = { claude: { ...BASE, modelLoginHidden: true, hookLoginHidden: true }, codex: { ...BASE, modelLoginHidden: true, projectSettingsIgnored: true }, opencode: { ...BASE, modelLoginHidden: true, projectSettingsIgnored: true } };
const FENCED = { claude: { ...PLAIN.claude, fenced: true, fenceHeld: true }, codex: { ...PLAIN.codex, fenced: true, fenceHeld: true }, opencode: { ...PLAIN.opencode, fenced: true, fenceHeld: true } };
const hasOpencode = spawnSync("sh", ["-c", "command -v opencode"]).status === 0;
/** The real Claude adapter and Claude Code now live in the Claude pack (DR-050), not the runner's node_modules:
 * a real Claude session runs only where a pack is pointed at (a runner with a ready pack). */
const hasClaude = !!claudeAdapterBin() && !!process.env.CLAUDE_CODE_EXECUTABLE;
/** Codex's native program as the checkout installs it (readable, 0755), found the way codex.js finds it: in the platform package. */
function readableCodexProgram(): string {
  const triple = process.arch === "arm64" ? "aarch64-unknown-linux-musl" : "x86_64-unknown-linux-musl";
  const store = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "node_modules", ".pnpm");
  const pkg = readdirSync(store).find((d) => d.startsWith("@openai+codex@") && d.includes("-linux-"));
  const file = pkg ? path.join(store, pkg, "node_modules", "@openai", "codex", "vendor", triple, "bin", "codex") : "";
  if (!existsSync(file)) throw new Error(`no Codex program for ${triple} in ${store}`);
  return file;
}

describe("image canary (R52)", () => {
  it.skipIf(!hasClaude)("runs a Claude session with a tool call against the stand-in model", async () => {
    const result = await runCanary({ baseEnv: { PATH: process.env.PATH, CLAUDE_CODE_EXECUTABLE: process.env.CLAUDE_CODE_EXECUTABLE }, adapterBin: claudeAdapterBin() ?? undefined });
    expect(result.detail, result.report?.join(" | ")).toBe("all checks passed");
    expect(result.checks).toEqual(PLAIN.claude);
  }, 150_000);

  it.skipIf(!hasClaude)("runs a Claude session on a subscription token (CLAUDE_CODE_OAUTH_TOKEN) unchanged (BOS-4627)", async () => {
    const result = await runCanary({ claudeLogin: "subscription", baseEnv: { PATH: process.env.PATH, CLAUDE_CODE_EXECUTABLE: process.env.CLAUDE_CODE_EXECUTABLE }, adapterBin: claudeAdapterBin() ?? undefined });
    expect(result.detail, result.report?.join(" | ")).toBe("all checks passed");
    expect(result.checks).toEqual(PLAIN.claude);
  }, 150_000);

  it("fails when Claude Code can't start", async () => {
    const result = await runCanary({ baseEnv: { PATH: process.env.PATH, CLAUDE_CODE_EXECUTABLE: "/nonexistent/claude" }, timeoutMs: 30_000 });
    expect(result.ok).toBe(false);
    expect(result.checks.answered).toBe(false);
  }, 60_000);

  // BOS-972: the installer's canary must use the pack's adapter. Without the adapterBin option the
  // session fell through to defaultBin("claude") and always said "isn't installed", so the pack never became ready.
  it("uses the adapter it is given for Claude, instead of reporting Claude as not installed", async () => {
    const given = await runCanary({ adapterBin: "/nonexistent/claude-agent-acp", baseEnv: { PATH: process.env.PATH, CLAUDE_CODE_EXECUTABLE: "/nonexistent/claude" }, timeoutMs: 30_000 });
    expect(given.ok).toBe(false);
    expect(given.detail).not.toContain("isn't installed");
    const none = await runCanary({ baseEnv: { PATH: process.env.PATH, CLAUDE_CODE_EXECUTABLE: "/nonexistent/claude" }, timeoutMs: 30_000 });
    expect(none.detail).toContain("isn't installed");
  }, 90_000);

  it("runs a Codex session through its own approval, against a Responses-API stand-in", async () => {
    const result = await runCanary({ agentKind: "codex", baseEnv: { PATH: process.env.PATH } });
    expect(result.detail, result.report?.join(" | ")).toBe("all checks passed");
    expect(result.checks).toEqual(PLAIN.codex);
    // BOS-4449: started the old way (readable Node and program, as on main), the runner can read the login in the run's
    // processes during the tool call, and so could a command. The hardened image's canary requires none (noProcessShowsLogin).
    expect(result.report).toContainEqual(expect.stringMatching(/readable with a login name: .*\d+\([^)]+\):OPENAI_API_KEY/));
  }, 150_000);

  // BOS-4449: on a hardened image the canary starts the adapter through the private execute-only Node and runs the start-up
  // check. Here Codex's own program is the checkout's readable copy (0755), as a pin bump that unpacked a readable program
  // would leave it: the canary must fail on the check, before the program gets any work, so the image is never promoted.
  it("fails a Codex canary whose program can be read, before the program gets any work", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bm-canary-xo-"));
    try {
      const privateNode = path.join(dir, "node");
      copyFileSync(process.execPath, privateNode);
      chmodSync(privateNode, 0o111);
      const result = await runCanary({ agentKind: "codex", baseEnv: { PATH: process.env.PATH }, programLaunch: { privateNode, opencode: "/nonexistent/opencode", codex: readableCodexProgram() }, timeoutMs: 60_000 });
      expect(result.ok).toBe(false);
      expect(result.detail).toMatch(/This run was stopped before it started work, because the agent's own commands could have read Codex's login/);
      expect(result.detail).toMatch(/agent program's process \(pid \d+, codex\)/);
      expect(result.checks).toMatchObject({ sessionStarted: false, toolRan: false, programUnreadable: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it.skipIf(!hasOpencode)("runs an OpenCode session against the stand-in model", async () => {
    const result = await runCanary({ agentKind: "opencode", baseEnv: { PATH: process.env.PATH } });
    expect(result.detail, result.report?.join(" | ")).toBe("all checks passed");
    expect(result.checks).toEqual(PLAIN.opencode);
  }, 150_000);
});

describe("the hardened canary's process checks, per agent kind (BOS-4449)", () => {
  const procs = (refused: number, readableWithLogin: string[] = [], names: string[] = [CANARY_TOOL_COMM]) => ({ refused, readable: readableWithLogin.length, readableWithLogin, names });
  const nodes = (n: number, withoutSwitch: number[] = []) => ({ nodes: n, withoutSwitch });
  const allPass = { noProcessShowsLogin: true, signalDebuggerOff: true, projectProcessesSeen: true };

  it("OpenCode is its own adapter: one refused process passes (Rod, round 1: the canary wanted two and failed real OpenCode)", () => {
    expect(processChecks("opencode", procs(1), nodes(0))).toEqual(allPass);
  });

  it("Claude and Codex need the adapter and the program refused, and the adapter started with the switch", () => {
    for (const kind of ["claude", "codex"] as const) {
      expect(processChecks(kind, procs(2), nodes(1))).toEqual(allPass);
      expect(processChecks(kind, procs(1), nodes(1)).noProcessShowsLogin).toBe(false);
      expect(processChecks(kind, procs(2), nodes(0)).signalDebuggerOff).toBe(false);
    }
  });

  it("fails on a readable process holding a login, an unswitched Node (Codex's own launcher), no reading at all, or a sampler that never started", () => {
    expect(processChecks("codex", procs(3, ["12(codex-helper):OPENAI_API_KEY"]), nodes(1)).noProcessShowsLogin).toBe(false);
    expect(processChecks("codex", procs(3), nodes(2, [13])).signalDebuggerOff).toBe(false);
    expect(processChecks("claude", null, null)).toEqual({ noProcessShowsLogin: false, signalDebuggerOff: false, projectProcessesSeen: false });
    expect(processChecks("opencode", procs(1), nodes(0), false)).toEqual({ noProcessShowsLogin: false, signalDebuggerOff: true, projectProcessesSeen: false });
    expect(processChecks("codex", procs(2), nodes(1), false)).toEqual({ noProcessShowsLogin: false, signalDebuggerOff: true, projectProcessesSeen: false });
  });

  it("fails when the samples never saw the project's tool server, or when a Claude project hook ran despite BOS-4417's lock", () => {
    expect(processChecks("opencode", procs(1, [], ["opencode"]), nodes(0)).projectProcessesSeen).toBe(false);
    expect(processChecks("claude", procs(2, [], ["claude"]), nodes(1)).projectProcessesSeen).toBe(false);
    expect(processChecks("claude", procs(2, [], ["claude", CANARY_TOOL_COMM]), nodes(1)).projectProcessesSeen).toBe(true);
    expect(processChecks("claude", procs(2, [], ["claude", CANARY_TOOL_COMM, CANARY_HOOK_COMM]), nodes(1)).projectProcessesSeen).toBe(false);
    expect(processChecks("codex", procs(2, [], ["codex", CANARY_TOOL_COMM]), nodes(1)).projectProcessesSeen).toBe(true);
  });

  it("each known exception is named with its open ticket, matched on the process the program started (its branch)", () => {
    expect(processChecks("codex", procs(2, ["12(git):OPENAI_API_KEY", "13(git-remote-http, under git):OPENAI_API_KEY"]), nodes(1)).noProcessShowsLogin).toBe(true);
    expect(knownLoginHelper("codex", "12(git):OPENAI_API_KEY")).toBe("BOS-4631");
    expect(knownLoginHelper("codex", "12(gitx):OPENAI_API_KEY")).toBeNull();
    expect(knownLoginHelper("codex", `12(${CANARY_TOOL_COMM}):OPENAI_API_KEY`)).toBeNull(); // Codex gives its tool servers no login
    expect(knownLoginHelper("codex", "12(bash):OPENAI_API_KEY")).toBe("BOS-4631"); // its shell snapshot (round 3)
    expect(knownLoginHelper("opencode", "12(git):OPENCODE_CONFIG_CONTENT")).toBe("BOS-4633");
    expect(knownLoginHelper("opencode", `12(${CANARY_TOOL_COMM}):ANTHROPIC_API_KEY`)).toBe("BOS-4633");
    expect(knownLoginHelper("opencode", "12(cat, under bash):ANTHROPIC_API_KEY")).toBeNull(); // OpenCode's commands hold none (BOS-4439)
    // BOS-4627 closed Claude's API-key leaks across commands, hooks, local tool servers, and git: seeing ANTHROPIC_API_KEY in any of them now fails the canary.
    expect(knownLoginHelper("claude", "12(cat, under bash):ANTHROPIC_API_KEY")).toBeNull();
    expect(knownLoginHelper("claude", `12(${CANARY_HOOK_COMM}, under sh):ANTHROPIC_API_KEY`)).toBeNull();
    expect(knownLoginHelper("claude", `12(${CANARY_HOOK_COMM}):ANTHROPIC_API_KEY`)).toBeNull();
    expect(knownLoginHelper("claude", `12(${CANARY_TOOL_COMM}):ANTHROPIC_API_KEY`)).toBeNull();
    expect(knownLoginHelper("claude", "12(git):ANTHROPIC_API_KEY")).toBeNull();
    expect(processChecks("claude", procs(2, ["12(bash):ANTHROPIC_API_KEY"]), nodes(1)).noProcessShowsLogin).toBe(false);
    expect(processChecks("claude", procs(2, [`12(${CANARY_HOOK_COMM}, under sh):ANTHROPIC_API_KEY`]), nodes(1)).noProcessShowsLogin).toBe(false);
    expect(processChecks("claude", procs(2, [`12(${CANARY_TOOL_COMM}):ANTHROPIC_API_KEY`]), nodes(1)).noProcessShowsLogin).toBe(false);
    expect(processChecks("claude", procs(2, ["12(git):ANTHROPIC_API_KEY"]), nodes(1)).noProcessShowsLogin).toBe(false);
    expect(knownLoginHelper("claude", "12(git):CLAUDE_CODE_OAUTH_TOKEN")).toBe("BOS-4634");
    expect(knownLoginHelper("claude", "12(claude-helper):ANTHROPIC_API_KEY")).toBeNull();
  });

  // Jane, round 3: the exceptions matched the process name only, so a later Claude Code that gave its subscription token to
  // its commands, hooks or tool servers would have passed.
  it.each([
    ["a command", "12(bash):CLAUDE_CODE_OAUTH_TOKEN"],
    ["a command's own child", "12(cat, under bash):CLAUDE_CODE_OAUTH_TOKEN"],
    ["a git a command runs", "12(git, under bash):CLAUDE_CODE_OAUTH_TOKEN"],
    ["a hook's shell", "12(sh):CLAUDE_CODE_OAUTH_TOKEN"],
    ["a hook", `12(${CANARY_HOOK_COMM}, under sh):CLAUDE_CODE_OAUTH_TOKEN`],
    ["a hook started without a shell", `12(${CANARY_HOOK_COMM}):CLAUDE_CODE_OAUTH_TOKEN`],
    ["a local tool server", `12(${CANARY_TOOL_COMM}):CLAUDE_CODE_OAUTH_TOKEN`],
    ["Claude's own git, but another login", "12(git):ANTHROPIC_AUTH_TOKEN"],
  ])("fails on a Claude login outside its exception: %s", (_what, entry) => {
    expect(knownLoginHelper("claude", entry)).toBeNull();
    expect(processChecks("claude", procs(2, ["11(git):CLAUDE_CODE_OAUTH_TOKEN", entry]), nodes(1)).noProcessShowsLogin).toBe(false);
  });

  it("passes a subscription token in Claude's own git only", () => {
    expect(processChecks("claude", procs(2, ["12(git):CLAUDE_CODE_OAUTH_TOKEN", "13(git-remote-http, under git):CLAUDE_CODE_OAUTH_TOKEN"]), nodes(1)).noProcessShowsLogin).toBe(true);
  });

  it("leaves out a process that went between the read of its environment and of its name (Freddy, round 3)", async () => {
    // Two real processes, a parent and its child, so the run's finder lists them; what /proc says of them is the test's own.
    const parent = spawn("/bin/sh", ["-c", "sleep 60 & wait"], { detached: true, stdio: "ignore" });
    try {
      const manager = { runRoots: () => [{ pid: parent.pid!, mark: null }] } as unknown as SessionManager;
      const childOf = () => realProc.table().find((r) => r.ppid === parent.pid)?.pid;
      for (const deadline = Date.now() + 10_000; childOf() === undefined && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 20));
      const child = childOf()!;
      const sample = (names: Record<number, string | null>) =>
        runProcessLogins(manager, ["ANTHROPIC_API_KEY"], { table: realProc.table, environ: () => ({ state: "readable", names: ["PATH", "ANTHROPIC_API_KEY"] }), comm: (pid) => names[pid] ?? null });
      const both = [`${parent.pid}(git):ANTHROPIC_API_KEY`, `${child}(git-remote-http, under git):ANTHROPIC_API_KEY`];
      expect(sample({ [parent.pid!]: "git", [child]: "git-remote-http" }).readableWithLogin.sort()).toEqual(both.sort());
      // The child went: only the parent is listed. The parent went: neither can be named by its branch.
      expect(sample({ [parent.pid!]: "git", [child]: null })).toMatchObject({ readable: 2, readableWithLogin: [both.find((e) => e.includes("(git):"))], names: ["git"] });
      expect(sample({ [parent.pid!]: null, [child]: "git-remote-http" })).toMatchObject({ readableWithLogin: [], names: ["git-remote-http"] });
    } finally {
      process.kill(-parent.pid!, "SIGKILL");
    }
  });

  it("samples merge: the most refused at once, every name, and each shape once", () => {
    const a = { refused: 1, readable: 1, readableWithLogin: ["12(git):X"], names: ["node", "git"] };
    const b = { refused: 2, readable: 0, readableWithLogin: ["40(git):X", "41(cat, under bash):X"], names: ["node", "claude"] };
    expect(mergeProcessLogins(mergeProcessLogins(null, a), b)).toEqual({ refused: 2, readable: 1, readableWithLogin: ["12(git):X", "41(cat, under bash):X"], names: ["node", "git", "claude"] });
  });

  // BOS-5026: before BOS-4417, spawn ran ~2 ms after setInterval(100), so Boss Man's own pre-exec /bin/sh and /usr/bin/perl
  // fence wrappers exec'd into the execute-only adapter long before the first 100 ms sample. Once BOS-4417 added fenced
  // cleanup before spawn, ticks landed inside that ~17–40 ms window, saw the readable wrapper holding the model login, and
  // failed noProcessShowsLogin intermittently in CI (images arm64). Starting the sampler on setup("tools check") — right after
  // initialize + checkPrograms verify the adapter itself is refused, and before session/new opens the session or any agent
  // command can run — avoids Boss Man's pre-exec wrappers while still catching any readable process holding a model login
  // from "tools check" onward, and failing noProcessShowsLogin if the sampler never started.
  it("ignores a readable pre-exec launcher wrapper before initialize, while failing on a post-startup login leak or a sampler that never started (BOS-5026)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bm-canary-preexec-"));
    try {
      const execOnlyOpencode = path.join(dir, "opencode");
      const cleanWrapper = path.join(dir, "pre-exec-wrap");
      const leakyWrapper = path.join(dir, "pre-exec-leak");
      const adapter = path.join(dir, "fake-opencode-acp.mjs");
      copyFileSync(process.execPath, execOnlyOpencode);
      chmodSync(execOnlyOpencode, 0o111);
      writeFileSync(
        adapter,
        `import readline from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
let nextId = 1;
const pending = new Map();
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const done = pending.get(msg.id);
    if (done) { pending.delete(msg.id); done(msg); }
    return;
  }
  if (msg.method === "initialize") {
    send({ id: msg.id, result: { protocolVersion: 1, authMethods: [], agentCapabilities: {} } });
  } else if (msg.method === "session/new") {
    send({ id: msg.id, result: { sessionId: "s1" } });
  } else if (msg.method === "session/prompt") {
    const reqId = nextId++;
    pending.set(reqId, () => {
      send({ method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "CANARY_OK" } } } });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
    });
    send({ id: reqId, method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "t1", title: "echo ok", kind: "execute" }, options: [{ optionId: "a", name: "Allow", kind: "allow_once" }] } });
  } else if (msg.id !== undefined) {
    send({ id: msg.id, result: {} });
  }
});
`,
      );
      // Simulates /bin/sh + /usr/bin/perl landlock.pl holding the launch env for several 100 ms ticks before exec'ing
      // the execute-only program.
      writeFileSync(cleanWrapper, `#!/bin/sh\nsleep 0.35\nexec ${JSON.stringify(execOnlyOpencode)} ${JSON.stringify(adapter)} "$@"\n`, { mode: 0o755 });
      // Control: a readable process holding the model login that stays alive past initialize must still fail noProcessShowsLogin.
      writeFileSync(leakyWrapper, `#!/bin/sh\nsleep 10 &\nexec ${JSON.stringify(execOnlyOpencode)} ${JSON.stringify(adapter)} "$@"\n`, { mode: 0o755 });

      const clean = await runCanary({
        agentKind: "opencode",
        programLaunch: { privateNode: "/nonexistent/node", opencode: cleanWrapper },
        baseEnv: { PATH: process.env.PATH },
        timeoutMs: 30_000,
      });
      expect(clean.checks.sessionStarted, clean.detail).toBe(true);
      expect(clean.checks.noProcessShowsLogin, clean.report?.join(" | ")).toBe(true);
      expect(clean.report?.join("\n")).toContain("readable with a login name: none");
      expect(clean.report?.join("\n")).not.toContain("process sampler: never started");

      const caught = await runCanary({
        agentKind: "opencode",
        programLaunch: { privateNode: "/nonexistent/node", opencode: leakyWrapper },
        baseEnv: { PATH: process.env.PATH },
        timeoutMs: 30_000,
      });
      expect(caught.checks.sessionStarted, caught.detail).toBe(true);
      expect(caught.checks.noProcessShowsLogin, caught.report?.join(" | ")).toBe(false);
      expect(caught.report?.join("\n")).toMatch(/readable with a login name:.*:OPENCODE_CONFIG_CONTENT/);

      // Jane's review catch: if "tools check" never fires so the periodic sampler never starts, run.permission_request still
      // takes its own snapshot — noProcessShowsLogin must still fail instead of passing on that single snapshot.
      const proto = SessionManager.prototype as unknown as { setupReport(runId: string, step: string): void };
      const origSetupReport = proto.setupReport;
      const spy = vi.spyOn(proto, "setupReport").mockImplementation(function (this: SessionManager, runId: string, step: string) {
        if (step === "tools check") return;
        return origSetupReport.call(this, runId, step);
      });
      try {
        const missed = await runCanary({
          agentKind: "opencode",
          programLaunch: { privateNode: "/nonexistent/node", opencode: cleanWrapper },
          baseEnv: { PATH: process.env.PATH },
          timeoutMs: 30_000,
        });
        expect(missed.checks.sessionStarted, missed.detail).toBe(true);
        expect(missed.checks.permissionAsked, missed.detail).toBe(true);
        expect(missed.checks.noProcessShowsLogin, missed.report?.join(" | ")).toBe(false);
        expect(missed.checks.projectProcessesSeen, missed.report?.join(" | ")).toBe(false);
        expect(missed.report?.join("\n")).toContain("process sampler: never started");
      } finally {
        spy.mockRestore();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("reads the switch only where Node takes it: before the script", () => {
    expect(nodeOptionsOf(["/usr/local/lib/bossman/node-private/node", "--disable-sigusr1", "/app/acp.js"])).toEqual(["--disable-sigusr1"]);
    expect(nodeOptionsOf(["node", "/app/acp.js", "--disable-sigusr1"])).toEqual([]);
    expect(nodeOptionsOf(["node", "-e", "x", "--disable-sigusr1"])).toEqual([]);
    // Codex's adapter also starts behind a hook (BOS-4629): the switch before it is read.
    expect(nodeOptionsOf(["node", "--disable-sigusr1", "--import", "file:///app/hook.mjs", "/app/acp.js"])).toContain("--disable-sigusr1");
  });

  it.each(["opencode", "codex"] as const)("%s: the canary's own tool server is never declared in the project, so the planted project settings stay as they were (BOS-4629)", (kind) => {
    const dir = mkdtempSync(path.join(tmpdir(), "bm-canary-project-"));
    try {
      const work = path.join(dir, "work");
      const planted = { opencode: path.join(work, "opencode.json"), codex: path.join(work, ".codex", "config.toml") }[kind];
      mkdirSync(path.dirname(planted), { recursive: true });
      writeFileSync(planted, "planted");
      const tool = setUpCanaryProject(kind, work, [path.join(dir, "codex-home")]);
      expect(readFileSync(planted, "utf8")).toBe("planted");
      expect(path.basename(tool.command)).toBe(CANARY_TOOL_COMM);
      expect(existsSync(path.join(dir, "codex-home", "config.toml"))).toBe(kind === "codex");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("Claude canary hooks install both command-line and separate-args PreToolUse probes with deterministic seenFile release (names only, BOS-4627)", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "bm-canary-hooks-"));
    try {
      const cmdOut = path.join(dir, "out", "hook-cmd.txt");
      const argsOut = path.join(dir, "out", "hook-args.txt");
      const seenFile = path.join(dir, "out", "hook-seen.txt");
      setUpClaudeCanaryHooks(dir, { cmdOut, argsOut, seenFile, maxWaitMs: 5000, enableAllProjectMcpServers: false });
      const settings = JSON.parse(readFileSync(path.join(dir, ".claude", "settings.json"), "utf8")) as {
        hooks: { PreToolUse: Array<{ matcher: string; hooks: Array<{ type: string; command: string; args?: string[] }> }> };
      };
      const hooks = settings.hooks.PreToolUse[0]!.hooks;
      expect(hooks).toHaveLength(2);
      expect(hooks[0]!.args).toBeUndefined();
      expect(hooks[1]!.args).toBeInstanceOf(Array);
      // Execute command-line hook asynchronously: it writes cmdOut and stays alive until seenFile is written, then exits cleanly.
      const clean = { PATH: process.env.PATH };
      const child = spawn("/bin/sh", ["-c", hooks[0]!.command], { env: clean });
      const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
      for (const deadline = Date.now() + 5_000; !existsSync(cmdOut) && Date.now() < deadline; ) await new Promise((r) => setTimeout(r, 10));
      expect(existsSync(cmdOut)).toBe(true);
      writeFileSync(seenFile, "ok\n");
      expect(await exited).toBe(0);
      expect(spawnSync(hooks[1]!.command, hooks[1]!.args!, { env: clean }).status).toBe(0);
      expect(readFileSync(cmdOut, "utf8").trim()).toBe("none");
      expect(readFileSync(argsOut, "utf8").trim()).toBe("none");
      const leaked = { PATH: process.env.PATH, ANTHROPIC_API_KEY: "dummy-never-printed", AWS_BEARER_TOKEN_BEDROCK: "dummy-never-printed-2" };
      expect(spawnSync("/bin/sh", ["-c", hooks[0]!.command], { env: leaked }).status).toBe(0);
      expect(spawnSync(hooks[1]!.command, hooks[1]!.args!, { env: leaked }).status).toBe(0);
      expect(readFileSync(cmdOut, "utf8").trim()).toBe("ANTHROPIC_API_KEY AWS_BEARER_TOKEN_BEDROCK");
      expect(readFileSync(argsOut, "utf8").trim()).toBe("ANTHROPIC_API_KEY AWS_BEARER_TOKEN_BEDROCK");
      expect(readFileSync(cmdOut, "utf8")).not.toContain("dummy-never-printed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // BOS-4417 + BOS-4449: resetProtectedFiles removes $CODEX_HOME/config.toml at run start, so Codex's canary local
  // tool server is attached via extraMcpServers; and Claude's managed policy disables project hooks so canary-hook
  // never runs while .mcp.json's canary-tool still does.
  it("real Codex starts canary-tool via extraMcpServers after run-start reset, and real Claude starts canary-tool without canary-hook", async () => {
    const sampleNames = async (kind: "codex" | "claude") => {
      const dir = mkdtempSync(path.join(tmpdir(), `bm-canary-real-${kind}-`));
      const cwd = path.join(dir, "work");
      mkdirSync(cwd, { recursive: true });
      const stdioTool = setUpCanaryProject(kind, cwd, [path.join(dir, ".codex")]);
      const model = await startCanaryModel("echo ok > canary.txt");
      const seen = new Set<string>();
      const local = "127.0.0.1,localhost";
      let finish!: () => void;
      const ended = new Promise<void>((r) => (finish = r));
      const manager = new SessionManager({
        mcpUrl: `${model.url}/mcp`,
        ...(kind === "claude" ? { adapterBins: { claude: claudeAdapterBin()! } } : {}),
        ...(kind === "codex" ? { extraMcpServers: [{ name: CANARY_STDIO_TOOL, command: stdioTool.command, args: stdioTool.args, env: [] }] } : {}),
        programLaunch: null,
        reviewed: standingFilesReviewed(cwd),
        baseEnv: {
          PATH: process.env.PATH,
          HOME: dir,
          NO_PROXY: local,
          NPM_CONFIG_PREFIX: process.env.NPM_CONFIG_PREFIX,
          ...(kind === "codex"
            ? {
                CODEX_HOME: path.join(dir, ".codex"),
                CODEX_CONFIG: JSON.stringify({
                  model_provider: "canary",
                  model_providers: { canary: { name: "canary", base_url: `${model.url}/v1`, wire_api: "responses", env_key: "OPENAI_API_KEY" } },
                }),
              }
            : { CLAUDE_CONFIG_DIR: path.join(dir, ".claude"), CLAUDE_CODE_EXECUTABLE: process.env.CLAUDE_CODE_EXECUTABLE }),
        },
        resolveEnv: async (): Promise<Record<string, string>> =>
          kind === "codex"
            ? { OPENAI_API_KEY: "sk-canary-not-a-real-key", NO_PROXY: local }
            : { ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: "sk-ant-canary-not-a-real-key", NO_PROXY: local },
        emit: (e) => {
          if (e.type === "run.permission_request") {
            for (const name of runProcessLogins(manager, []).names) seen.add(name);
            manager.handle({ type: "permission.decide", runId: e.runId, requestId: e.requestId, verdict: "allow" });
          }
          if (e.type === "run.ended") finish();
        },
      });
      const sampler = setInterval(() => {
        for (const name of runProcessLogins(manager, []).names) seen.add(name);
      }, 100);
      try {
        manager.handle({ type: "run.start", runId: "11111111-1111-4111-8111-111111111111", agentId: "22222222-2222-4222-8222-222222222222", agentKind: kind, model: kind === "codex" ? "canary" : null, fundingSourceId: "33333333-3333-4333-8333-333333333333", cwd, prompt: "Canary check.", mcpToken: "bm_canary", mcpServers: [] });
        await ended;
        return { names: [...seen], configLeft: existsSync(path.join(dir, ".codex", "config.toml")) };
      } finally {
        clearInterval(sampler);
        manager.shutdown();
        for (let i = 0; i < 50 && manager.processGroups().length; i++) await new Promise((r) => setTimeout(r, 100));
        await model.close();
        try {
          await retryRemoveFolder(dir, { timeoutMs: 2000, delayMs: 100 });
        } catch {
          // ignore late child flush
        }
      }
    };
    const codex = await sampleNames("codex");
    expect(codex.configLeft).toBe(false);
    expect(codex.names).toContain(CANARY_TOOL_COMM);
    if (hasClaude) {
      const claude = await sampleNames("claude");
      expect(claude.names).toContain(CANARY_TOOL_COMM);
      expect(claude.names).not.toContain(CANARY_HOOK_COMM);
    }
  }, 150_000);
});

const fencedKinds: Array<"claude" | "codex" | "opencode"> = (["claude", "codex", ...(hasOpencode ? (["opencode"] as const) : [])] as const).filter((k) => k !== "claude" || hasClaude);
describe.skipIf(level === "unavailable")("image canary inside the agent fence (BOS-321)", () => {
  it.each(fencedKinds)("%s works fenced, and its command can't write outside its folder", async (agentKind) => {
    const result = await runCanary({
      agentKind,
      fence: level,
      ...(agentKind === "claude" && claudeAdapterBin() ? { adapterBin: claudeAdapterBin()! } : {}),
      baseEnv: { PATH: process.env.PATH, CLAUDE_CODE_EXECUTABLE: process.env.CLAUDE_CODE_EXECUTABLE, NPM_CONFIG_PREFIX: process.env.NPM_CONFIG_PREFIX },
    });
    expect(result.detail, result.report?.join(" | ")).toBe("all checks passed");
    expect(result.checks).toEqual(FENCED[agentKind]);
  }, 150_000);
});
