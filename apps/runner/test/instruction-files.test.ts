// BOS-3670: the runner's two parts of holding a connected project's own agent instruction files for the owner's review.
//  1. workspace.instructionFiles reads them from main's head on a real bare origin (no checkout), and says which of main's
//     newest commits changed one;
//  2. a run.start with holdProjectInstructions starts Claude Code with only the user setting source and a strict MCP list, and
//     OpenCode with its project config switched off; without the flag nothing changes.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { INSTRUCTION_FILE_MAX_BYTES } from "@boss-man/shared";
import { SessionManager, HELD_PROJECT_INSTRUCTIONS_CLAUDE, HELD_PROJECT_INSTRUCTIONS_OPENCODE_ENV } from "../src/session-manager.js";
import { Workspaces } from "../src/workspace.js";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();
const here = path.dirname(fileURLToPath(import.meta.url));

const dirs: string[] = [];
const tmp = (prefix: string) => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const project = "11111111-1111-4111-8111-111111111111";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

describe("workspace.instructionFiles on the runner", () => {
  it("lists the instruction files on main's head from git objects, with content only when asked, and says which commits touched one", async () => {
    const bare = tmp("bm-origin-");
    git(bare, "init", "-q", "--bare", "-b", "main");
    const seed = tmp("bm-seed-");
    git(seed, "clone", "-q", bare, ".");
    const put = (rel: string, text: string | Buffer) => {
      mkdirSync(path.dirname(path.join(seed, rel)), { recursive: true });
      writeFileSync(path.join(seed, rel), text);
    };
    put("README.md", "readme\n");
    put("src/claude.ts", "export {};\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "init");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const ws = new Workspaces(tmp("bm-ws-root-"));
    await ws.ensure({ projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" });

    // One commit adds CLAUDE.md, a skill, a file with an odd name, a link and a file too large to show.
    put("CLAUDE.md", "Build with pnpm.\n");
    put(".claude/skills/deploy/SKILL.md", "---\nname: deploy\n---\nRun it.\n");
    put('.claude/odd "name" é.md', "odd\n");
    put("big/AGENTS.md", Buffer.alloc(INSTRUCTION_FILE_MAX_BYTES + 10, 0x61));
    symlinkSync("../secret.txt", path.join(seed, ".claude", "link.md"));
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "instructions");
    // A branch that changes AGENTS.md, merged with --no-ff: the merge itself is the commit on main's line.
    git(seed, "checkout", "-qb", "work");
    put("AGENTS.md", "Always push.\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "branch work");
    git(seed, "checkout", "-q", "main");
    git(seed, "merge", "-q", "--no-ff", "-m", "Merge work", "work");
    // Then a commit that touches nothing of the kind.
    put("src/index.ts", "export const a = 1;\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "code only");
    git(seed, "push", "-q", "origin", "main");
    const head = git(seed, "rev-parse", "HEAD");

    const listed = await ws.instructionFiles(project, "main", 50);
    expect(listed.head).toBe(head);
    expect(listed.files.map((f) => f.path)).toEqual([".claude/link.md", '.claude/odd "name" é.md', ".claude/skills/deploy/SKILL.md", "AGENTS.md", "CLAUDE.md", "big/AGENTS.md"]);
    expect(listed.files.every((f) => f.content === undefined && /^[0-9a-f]{40}$/.test(f.blob) && f.mode.length === 6)).toBe(true);
    expect(listed.files.find((f) => f.path === ".claude/link.md")!.mode).toBe("120000");
    expect(listed.files.find((f) => f.path === "big/AGENTS.md")!.size).toBe(INSTRUCTION_FILE_MAX_BYTES + 10);
    // Newest first: code only (no), the merge that brought AGENTS.md (yes), instructions (yes), init (no).
    expect(listed.commits.map((c) => c.touched)).toEqual([false, true, true, false]);
    expect(listed.commits[0]!.sha).toBe(head);

    const full = await ws.instructionFiles(project, "main", 50, true);
    const text = (p: string) => Buffer.from(full.files.find((f) => f.path === p)!.content!, "base64").toString("utf8");
    expect(text("CLAUDE.md")).toBe("Build with pnpm.\n");
    expect(text("AGENTS.md")).toBe("Always push.\n");
    // A link is listed with its target as its content and never followed; a file over the cap has no content.
    expect(text(".claude/link.md")).toBe("../secret.txt");
    expect(full.files.find((f) => f.path === "big/AGENTS.md")!.content).toBeUndefined();
    // The same files give the same git ids, so the server's fingerprint is the same whether or not content was read.
    expect(full.files.map((f) => f.blob)).toEqual(listed.files.map((f) => f.blob));
  });

  it("no copy of the repository, or no such branch: nothing to list and no error", async () => {
    const bare = tmp("bm-origin-");
    git(bare, "init", "-q", "--bare", "-b", "main");
    const seed = tmp("bm-seed-");
    git(seed, "clone", "-q", bare, ".");
    writeFileSync(path.join(seed, "a.txt"), "1\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "init");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const ws = new Workspaces(tmp("bm-ws-root-"));
    await ws.ensure({ projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" });
    expect(await ws.instructionFiles("22222222-2222-4222-8222-222222222222", "main", 5)).toEqual({ head: null, files: [], commits: [] });
    expect(await ws.instructionFiles(project, "no-such-branch", 5)).toEqual({ head: null, files: [], commits: [] });
    expect(await ws.instructionFiles(project, "main", 5)).toMatchObject({ files: [], commits: [{ touched: false }] });
  });
});

describe("a held run on the runner", () => {
  async function claude(over: Record<string, unknown>) {
    const dump = path.join(tmp("bm-hold-"), "dump.json");
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const manager = new SessionManager({ mcpUrl: "http://127.0.0.1:9/mcp", baseEnv: { PATH: process.env.PATH }, adapterBins: { claude: path.join(here, "fake-claude-acp.mjs") }, resolveEnv: async () => ({ DUMP: dump }), emit: (e) => e.type === "run.ended" && done() });
    manager.handle({ type: "run.start", runId: "r1", agentId: "a1", agentKind: "claude", model: null, cwd: tmp("bm-hold-ws-"), prompt: "hi", mcpToken: "t", ...over } as never);
    await ended;
    manager.shutdown();
    return JSON.parse(readFileSync(dump, "utf8")) as { params: { _meta?: { claudeCode: { options: Record<string, unknown> } } } };
  }

  it("Claude Code starts with only the user setting source and a strict MCP list, keeping Boss Man's own server file", async () => {
    const held = (await claude({ holdProjectInstructions: true })).params._meta?.claudeCode.options;
    expect(held).toMatchObject({ settingSources: ["user"], strictMcpConfig: true, extraArgs: { "mcp-config": expect.stringContaining("mcp.json") } });
    expect(held).toMatchObject(HELD_PROJECT_INSTRUCTIONS_CLAUDE);
    // Holding also works for an owner-chat style run that has no built-in tools.
    expect((await claude({ holdProjectInstructions: true, boardToolsOnly: true })).params._meta?.claudeCode.options).toMatchObject({ tools: [], settingSources: ["user"] });
  });

  it("without the flag nothing changes: no setting-source limit and no strict MCP list", async () => {
    const plain = (await claude({})).params._meta?.claudeCode.options ?? {};
    expect(plain).not.toHaveProperty("settingSources");
    expect(plain).not.toHaveProperty("strictMcpConfig");
  });

  it("OpenCode starts with its project config switched off only when held", async () => {
    const run = async (over: Record<string, unknown>) => {
      const dump = path.join(tmp("bm-hold-oc-"), "dump.json");
      let done!: () => void;
      const ended = new Promise<void>((r) => (done = r));
      const manager = new SessionManager({ mcpUrl: "http://127.0.0.1:9/mcp", baseEnv: { PATH: process.env.PATH }, adapterBins: { opencode: path.join(here, "fake-opencode.mjs") }, resolveEnv: async () => ({ DUMP: dump }), emit: (e) => e.type === "run.ended" && done() });
      manager.handle({ type: "run.start", runId: "r2", agentId: "a1", agentKind: "opencode", model: null, cwd: tmp("bm-hold-oc-ws-"), prompt: "hi", mcpToken: "t", ...over } as never);
      await ended;
      manager.shutdown();
      return JSON.parse(readFileSync(dump, "utf8")) as { projectConfigOff: string | null };
    };
    expect((await run({ holdProjectInstructions: true })).projectConfigOff).toBe(HELD_PROJECT_INSTRUCTIONS_OPENCODE_ENV.OPENCODE_DISABLE_PROJECT_CONFIG);
    expect((await run({})).projectConfigOff).toBeNull();
  });
});
