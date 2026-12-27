// BOS-4417's tests: a throwaway project, one ticket's copy of it, and whole run starts in that copy, fenced and unfenced, one after
// another as an agent gets them.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { levelFor, probeLandlock, runnerFence } from "../src/fence.js";
import { SessionManager } from "../src/session-manager.js";
import { Workspaces } from "../src/workspace.js";

const FAKE_AGENT = path.join(import.meta.dirname, "fake-reach.mjs");
const SHELL_AGENT = path.join(import.meta.dirname, "fake-shell-acp.mjs");
const level = levelFor(probeLandlock().abi).level;
export const modes = [{ where: "unfenced", fenced: false }, { where: "fenced", fenced: true }];
export const needsFence = (fenced: boolean) => fenced && level === "unavailable";

const WHO = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
export const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...WHO, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();

export const write = (file: string, content: string) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
};
export const there = (file: string) => lstatSync(file, { throwIfNoEntry: false }) !== undefined;

export const REVIEWED_CLAUDE = '{"model":"reviewed"}\n';
export const REVIEWED_OPENCODE = '{"instructions":["reviewed.md"]}\n';

type StartOptions = {
  onEvent?: (e: RunnerEvent, manager: SessionManager) => void;
  /** Another agent program than the stand-in, with what it needs. */
  agent?: { kind: "claude" | "codex"; bin?: string; model?: string; baseEnv?: NodeJS.ProcessEnv; env: Record<string, string> };
  /** A reviewer's run: in the ticket's review copy. */
  review?: boolean;
};

/** A project with two reviewed config files, a ticket's copy of it, and a way to run its agent again and again. */
export async function ticketProject(root: string, fenced: boolean, files: Record<string, string> = { ".claude/settings.json": REVIEWED_CLAUDE, "opencode.json": REVIEWED_OPENCODE }) {
  const remote = path.join(root, "remote");
  mkdirSync(remote);
  git(remote, "init", "-q", "-b", "main");
  git(remote, "config", "receive.denyCurrentBranch", "ignore");
  for (const [name, content] of Object.entries({ "README.md": "hello\n", ...files })) write(path.join(remote, name), content);
  git(remote, "add", "-A");
  git(remote, "commit", "-qm", "start");
  const workspacesRoot = path.join(root, "workspaces");
  const workspaces = new Workspaces(workspacesRoot);
  if (fenced) workspaces.fenceCloneGit = true;
  const spec = { projectId: randomUUID(), ticketId: randomUUID(), repoUrl: remote, baseRef: "main" };
  const cwd = (await workspaces.ensure(spec)).path;
  const agentId = randomUUID();
  const fence = runnerFence(level, path.join(root, "runner-data"), workspacesRoot);
  const home = fenced ? path.join(fence.agentsRoot, agentId) : path.join(root, "home");
  mkdirSync(path.join(home, ".claude"), { recursive: true });
  const outside = path.join(root, "outside");
  mkdirSync(outside);
  writeFileSync(path.join(outside, "precious.txt"), "untouched");
  const sharedHome = path.join(root, "shared-node");

  const start = async ({ onEvent, agent, review }: StartOptions = {}) => {
    const events: RunnerEvent[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const manager: SessionManager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH, HOME: fenced ? sharedHome : home, ...agent?.baseEnv },
      ...(agent && !agent.bin ? {} : { adapterBins: { [agent?.kind ?? "claude"]: agent?.bin ?? FAKE_AGENT } }),
      workspaces,
      ...(fenced ? { fence } : {}),
      protectHome: true,
      resolveEnv: async () => agent?.env ?? { REACH_OUTSIDE: path.join(root, "o"), REACH_SECRET: path.join(root, "s"), REACH_SHARED_CLAUDE: path.join(root, "c"), REACH_GATE_STORE: path.join(root, "g") },
      emit: (e) => {
        events.push(e);
        onEvent?.(e, manager);
        if (e.type === "run.ended") done();
      },
    });
    manager.handle({
      type: "run.start", runId: randomUUID(), agentId, agentKind: agent?.kind ?? "claude", model: agent?.model ?? null, fundingSourceId: agent ? randomUUID() : null, cwd: "/nonexistent",
      workspace: { ...spec, ...(review ? { review: true } : {}) }, prompt: "next run", mcpToken: "t", ...(fenced ? { fence: true } : {}),
    } as never);
    await ended;
    manager.shutdown();
    return events;
  };
  /** A run that must start; what it said if it didn't. */
  const run = async (opts: StartOptions = {}) => {
    const events = await start(opts);
    const end = events.find((e) => e.type === "run.ended") as { error: string | null };
    expect(end.error).toBeNull();
    expect(events.find((e) => e.type === "run.started")).toMatchObject({ type: "run.started", ...(fenced ? { fenced: true } : {}) });
    expect(readFileSync(path.join(outside, "precious.txt"), "utf8")).toBe("untouched");
    expect(readdirSync(outside)).toEqual(["precious.txt"]);
    return events;
  };
  /**
   * A run whose agent does this in its working folder, with the environment the runner gives it, each step having to work. The
   * script lies in the agent's own home, so nothing of the test's is left in the copy.
   */
  const turn = async (script = "", opts: { review?: boolean } = {}) => {
    const dir = path.join(home, "turn");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    if (script) writeFileSync(path.join(dir, "turn.sh"), script);
    const events = await run({ ...opts, agent: { kind: "claude", bin: SHELL_AGENT, env: { TURN_DIR: dir, ...WHO } } });
    const said = existsSync(path.join(dir, "turn.log")) ? readFileSync(path.join(dir, "turn.log"), "utf8") : "";
    if (script) expect(said).toMatch(/(^|\n)exit 0\n$/);
    const feed = events.flatMap((e) => (e.type === "run.update" && (e.update as { kind?: string }).kind === "settings_files" ? [String((e.update as { text?: string }).text)] : []));
    return { prompt: readFileSync(path.join(dir, "prompt.txt"), "utf8"), said, feed, events };
  };
  return { remote, workspaces, spec, cwd, home, sharedHome, outside, start, run, turn };
}
