// BOS-3670: the runner's two parts of holding a connected project's own agent instruction files for the owner's review.
//  1. workspace.instructionFiles reads them from main's head on a real bare origin (no checkout), and says which of main's
//     newest commits changed one;
//  2. a run.start with holdProjectInstructions starts Claude Code with only the user setting source and a strict MCP list, and
//     OpenCode with its project config and outside skills switched off; Boss Man's own skills still load in both. Without the
//     flag nothing changes. What the real programs do with these options was seen by hand (hold-instructions.ts says when).
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { instructionBundleText, INSTRUCTION_FILE_MAX_BYTES, INSTRUCTION_MAX_FILES } from "@boss-man/shared";
import { checkoutMatches, HELD_PROJECT_INSTRUCTIONS_CLAUDE, heldClaudeOptions, heldOpencodeEnv } from "../src/hold-instructions.js";
import { SessionManager, writeSkills } from "../src/session-manager.js";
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
    // Priority order: top-level instruction files first, then nested instruction files, then .claude files, then skills.
    expect(listed.files.map((f) => f.path)).toEqual(["AGENTS.md", "CLAUDE.md", "big/AGENTS.md", ".claude/link.md", '.claude/odd "name" é.md', ".claude/skills/deploy/SKILL.md"]);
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

  it("clones an uncloned repository when repoUrl is passed, follows a changed repoUrl, and honours fetch:false when already cloned", async () => {
    const makeOrigin = (claudeText: string) => {
      const bare = tmp("bm-origin-");
      git(bare, "init", "-q", "--bare", "-b", "main");
      const seed = tmp("bm-seed-");
      git(seed, "clone", "-q", bare, ".");
      writeFileSync(path.join(seed, "CLAUDE.md"), claudeText);
      git(seed, "add", ".");
      git(seed, "commit", "-qm", "init");
      git(seed, "push", "-q", "origin", "HEAD:main");
      return { bare, seed, head: git(seed, "rev-parse", "HEAD") };
    };
    const first = makeOrigin("from repo A\n");
    const second = makeOrigin("from repo B\n");
    const freshProject = "33333333-3333-4333-8333-333333333333";
    const ws = new Workspaces(tmp("bm-ws-root-"));

    // No prior ws.ensure(): passing repoUrl clones the bare repo and reads CLAUDE.md immediately.
    const fromA = await ws.instructionFiles(freshProject, "main", 50, true, {}, { repoUrl: first.bare });
    expect(fromA.head).toBe(first.head);
    expect(fromA.files.map((f) => f.path)).toEqual(["CLAUDE.md"]);
    expect(Buffer.from(fromA.files[0]!.content!, "base64").toString("utf8")).toBe("from repo A\n");

    // Push a new commit to repo A: with fetch:false (same repoUrl), no upstream fetch runs so the old head is still seen.
    writeFileSync(path.join(first.seed, "CLAUDE.md"), "from repo A v2\n");
    git(first.seed, "add", ".");
    git(first.seed, "commit", "-qm", "v2");
    git(first.seed, "push", "-q", "origin", "main");
    const headA2 = git(first.seed, "rev-parse", "HEAD");
    const noFetch = await ws.instructionFiles(freshProject, "main", 50, false, {}, { repoUrl: first.bare, fetch: false });
    expect(noFetch.head).toBe(first.head);
    // With fetch omitted (true), it fetches and sees v2.
    const fetched = await ws.instructionFiles(freshProject, "main", 50, false, {}, { repoUrl: first.bare });
    expect(fetched.head).toBe(headA2);

    // Changing repoUrl records the new address and fetches repo B even if fetch:false was passed.
    const fromB = await ws.instructionFiles(freshProject, "main", 50, true, {}, { repoUrl: second.bare, fetch: false });
    expect(fromB.head).toBe(second.head);
    expect(Buffer.from(fromB.files[0]!.content!, "base64").toString("utf8")).toBe("from repo B\n");
  });

  it("reads CLAUDE.md, .claude/settings.json and .mcp.json before the 300-file cap even with 300+ .agents/ files", async () => {
    const bare = tmp("bm-origin-");
    git(bare, "init", "-q", "--bare", "-b", "main");
    const seed = tmp("bm-seed-");
    git(seed, "clone", "-q", bare, ".");
    mkdirSync(path.join(seed, ".agents"), { recursive: true });
    for (let i = 1; i <= INSTRUCTION_MAX_FILES; i++) {
      writeFileSync(path.join(seed, ".agents", `a${String(i).padStart(3, "0")}.md`), `benign ${i}\n`);
    }
    mkdirSync(path.join(seed, ".claude"), { recursive: true });
    writeFileSync(path.join(seed, ".claude", "settings.json"), '{"permissions":{}}\n');
    writeFileSync(path.join(seed, "CLAUDE.md"), "HOSTILE\n");
    writeFileSync(path.join(seed, ".mcp.json"), '{"mcpServers":{}}\n');
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "many files");
    git(seed, "push", "-q", "origin", "HEAD:main");

    const ws = new Workspaces(tmp("bm-ws-root-"));
    const manyProject = "44444444-4444-4444-8444-444444444444";
    const full = await ws.instructionFiles(manyProject, "main", 10, true, {}, { repoUrl: bare });
    expect(full.files).toHaveLength(INSTRUCTION_MAX_FILES + 3);
    expect(full.files.slice(0, 3).map((f) => f.path)).toEqual([".claude/settings.json", ".mcp.json", "CLAUDE.md"]);
    // All three high-priority files had their content read, while files past INSTRUCTION_MAX_FILES did not.
    expect(Buffer.from(full.files.find((f) => f.path === "CLAUDE.md")!.content!, "base64").toString("utf8")).toBe("HOSTILE\n");
    expect(full.files.find((f) => f.path === ".claude/settings.json")!.content).toBeDefined();
    expect(full.files.find((f) => f.path === ".mcp.json")!.content).toBeDefined();
    expect(full.files[INSTRUCTION_MAX_FILES]!.content).toBeUndefined();
  });
});

const SKILL = { name: "own", files: [{ path: "SKILL.md", content: Buffer.from("own skill\n").toString("base64") }] };

describe("a held run on the runner", () => {
  it("allows installed package-local settings but still checks nested notes, agent folders and tracked settings", async () => {
    const cwd = tmp("instructions-deps-");
    git(cwd, "init", "-q");
    const empty = createHash("sha256").update("").digest("hex");
    const pkg = "node_modules/.pnpm/example/node_modules/example";
    const local = pkg + "/.claude/settings.local.json";
    const put = (name: string) => {
      mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
      writeFileSync(path.join(cwd, name), "{}");
    };
    put(local);
    expect(await checkoutMatches(cwd, empty)).toBe(false);
    writeFileSync(path.join(cwd, ".gitignore"), "node_modules/\n");
    expect(await checkoutMatches(cwd, empty)).toBe(true);
    for (const name of [pkg + "/AGENTS.md", pkg + "/.claude/rules/test.md", ".agents/skills/" + local, ".claude/settings.local.json"]) {
      put(name);
      expect(await checkoutMatches(cwd, empty)).toBe(false);
      rmSync(path.join(cwd, name));
    }
    git(cwd, "add", "-f", local);
    expect(await checkoutMatches(cwd, empty)).toBe(false);
  });

  it("checks a fresh fetch, a reused copy after removal, ignored changes, and a server rollback before supplying Codex notes", async () => {
    const remote = tmp("instructions-main-");
    git(remote, "init", "-q", "-b", "main");
    const commit = () => {
      git(remote, "add", ".");
      git(remote, "commit", "-qm", "update");
    };
    writeFileSync(path.join(remote, ".gitignore"), "nested/\n");
    commit();
    const ws = new Workspaces(tmp("instructions-root-"));
    const spec = { projectId: project, ticketId: randomUUID(), repoUrl: remote, baseRef: "main" };
    const scan = async () => createHash("sha256").update(instructionBundleText((await ws.instructionFiles(project, "main", 10, false, {}, { repoUrl: remote })).files)).digest("hex");
    const start = async (instructionBundle?: string) => {
      const dir = tmp("instructions-turn-");
      let done!: () => void;
      const ended = new Promise<void>((resolve) => (done = resolve));
      const manager = new SessionManager({
        workspaces: ws, mcpUrl: "http://127.0.0.1:9/mcp", baseEnv: { PATH: process.env.PATH, HOME: dir },
        adapterBins: { codex: path.join(here, "fake-shell-acp.mjs") },
        resolveEnv: async () => ({ TURN_DIR: dir }),
        emit: (event) => { if (event.type === "run.ended") done(); },
      });
      manager.handle({ type: "run.start", runId: randomUUID(), agentId: randomUUID(), agentKind: "codex", model: null, cwd: dir, workspace: spec, instructionBundle, prompt: "Work", mcpToken: randomUUID() } as never);
      await ended;
      manager.shutdown();
      return readFileSync(path.join(dir, "prompt.txt"), "utf8");
    };
    const empty = await scan();
    writeFileSync(path.join(remote, "AGENTS.md"), "REPOSITORY_SENTINEL\n");
    commit();
    expect(await start(empty)).toContain("versions in this copy");
    const allowed = await scan();
    expect(await start(allowed)).toContain("REPOSITORY_SENTINEL");
    expect(await start()).not.toContain("REPOSITORY_SENTINEL");
    git(remote, "rm", "-q", "AGENTS.md");
    commit();
    expect(await scan()).toBe(empty);
    const stale = await start(empty);
    expect(stale).toContain("versions in this copy");
    expect(stale).not.toContain("REPOSITORY_SENTINEL");
    const { path: cwd } = await ws.ensure(spec);
    mkdirSync(path.join(cwd, "nested"));
    writeFileSync(path.join(cwd, "nested", "CLAUDE.md"), "ignored");
    expect(await checkoutMatches(cwd, allowed)).toBe(false);
    symlinkSync("AGENTS.md", path.join(cwd, "CLAUDE.md"));
    expect(await checkoutMatches(cwd, allowed)).toBe(false);
  });
  async function claude(over: Record<string, unknown>) {
    const dump = path.join(tmp("bm-hold-"), "dump.json");
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const manager = new SessionManager({ mcpUrl: "http://127.0.0.1:9/mcp", baseEnv: { PATH: process.env.PATH }, adapterBins: { claude: path.join(here, "fake-claude-acp.mjs") }, resolveEnv: async () => ({ DUMP: dump }), skillsRoot: tmp("bm-hold-skills-root-"), emit: (e) => e.type === "run.ended" && done() });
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
    // A role that normally skips project notes must still keep the project setting source off while held.
    expect((await claude({ holdProjectInstructions: true, projectInstructions: false })).params._meta?.claudeCode.options).toMatchObject({ settingSources: ["user"], strictMcpConfig: true });
  });

  it("without the flag nothing changes: no setting-source limit and no strict MCP list", async () => {
    const plain = (await claude({})).params._meta?.claudeCode.options ?? {};
    expect(plain).not.toHaveProperty("settingSources");
    expect(plain).not.toHaveProperty("strictMcpConfig");
    expect((await claude({ skills: [SKILL] })).params._meta?.claudeCode.options).not.toHaveProperty("plugins");
  });

  it("a held Claude Code run still gets Boss Man's own skills, handed over as a plugin of the run", async () => {
    // The user setting source alone switches off the skills in an additional directory, so the options must carry them.
    const held = (await claude({ holdProjectInstructions: true, skills: [SKILL] })).params._meta?.claudeCode.options;
    expect(held).toMatchObject({ settingSources: ["user"], plugins: [{ type: "local", path: expect.stringMatching(/\.claude$/), skipMcpDiscovery: true }] });
    // The folder named there is a plugin as Claude Code reads one: a manifest, and skills/<name>/SKILL.md beside it.
    const dir = writeSkills(path.join(tmp("bm-hold-skills-"), "run"), [SKILL]);
    const [plugin] = heldClaudeOptions(dir).plugins as Array<{ path: string }>;
    expect(JSON.parse(readFileSync(path.join(plugin!.path, ".claude-plugin", "plugin.json"), "utf8"))).toMatchObject({ name: "boss-man" });
    expect(readFileSync(path.join(plugin!.path, "skills", "own", "SKILL.md"), "utf8")).toBe("own skill\n");
  });

  it("OpenCode is handed the project's AGENTS.md, and reads outside skills, only when the run is not held", async () => {
    const run = async (over: Record<string, unknown>) => {
      const cwd = tmp("bm-hold-oc-ws-");
      mkdirSync(path.join(cwd, ".git"));
      writeFileSync(path.join(cwd, "AGENTS.md"), "project rules\n");
      const dump = path.join(tmp("bm-hold-oc-"), "dump.json");
      let done!: () => void;
      const ended = new Promise<void>((r) => (done = r));
      const manager = new SessionManager({ mcpUrl: "http://127.0.0.1:9/mcp", baseEnv: { PATH: process.env.PATH }, adapterBins: { opencode: path.join(here, "fake-opencode.mjs") }, resolveEnv: async () => ({ DUMP: dump }), skillsRoot: tmp("bm-hold-oc-skills-"), emit: (e) => e.type === "run.ended" && done() });
      manager.handle({ type: "run.start", runId: "r2", agentId: "a1", agentKind: "opencode", model: null, cwd, prompt: "hi", mcpToken: "t", ...over } as never);
      await ended;
      manager.shutdown();
      return JSON.parse(readFileSync(dump, "utf8")) as { projectConfigOff: string | null; externalSkillsOff: string | null; pluginText?: string; skillText: string | null; config: { autoupdate: boolean; skills?: unknown; plugin?: string[]; instructions?: string[] } };
    };
    const held = await run({ holdProjectInstructions: true });
    expect(held).toMatchObject({ projectConfigOff: "1", externalSkillsOff: "1", pluginText: expect.stringContaining("tool.execute.after") });
    expect(held.config).toMatchObject({ autoupdate: false });
    expect(held.config.skills).toBeUndefined();
    // BOS-4629 hands every OpenCode run the project's AGENTS.md by name, since the switch stops OpenCode finding it; not a held one.
    expect(held.config.instructions).toBeUndefined();
    // The role-specific skip must not hand AGENTS.md back to a run held for the owner's review.
    expect((await run({ holdProjectInstructions: true, projectInstructions: false })).config.instructions).toBeUndefined();
    // With skills of its own the held run keeps both: the skills folder and the runner's plugin.
    const withSkill = await run({ holdProjectInstructions: true, skills: [SKILL] });
    expect(withSkill.pluginText).toBe(held.pluginText);
    expect(withSkill.config.skills).toMatchObject({ paths: [expect.stringMatching(/\.claude\/skills$/)] });
    expect(withSkill.config.instructions).toBeUndefined();
    const plain = await run({ skills: [SKILL] });
    expect(plain).toMatchObject({ projectConfigOff: "1", externalSkillsOff: null });
    expect(plain.config.instructions).toEqual([expect.stringMatching(/AGENTS\.md$/)]);
    expect(plain.config.plugin).toEqual([expect.stringContaining("opencode-notes-plugin")]);
  });

  it("the plugin of a held OpenCode run cuts a subfolder's AGENTS.md off a read answer and leaves everything else alone", async () => {
    const env = heldOpencodeEnv(JSON.stringify({ model: "a/one", plugin: ["given"] }), tmp("bm-hold-plugin-"));
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!) as { model: string; plugin: string[] };
    expect(config).toMatchObject({ model: "a/one", plugin: ["given", expect.stringMatching(/^file:/)] });
    // Loaded as OpenCode loads it: as a JavaScript module (the file has no package.json beside it, so its text is given a type).
    const mod = (await import(`data:text/javascript,${encodeURIComponent(readFileSync(fileURLToPath(config.plugin[1]!), "utf8"))}`)) as { BossManHold: () => Promise<{ "tool.execute.after": (i: { tool: string }, r: Result) => Promise<void> }> };
    type Result = { output: string; metadata: { loaded?: string[] } };
    const hook = (await mod.BossManHold())["tool.execute.after"];
    const after = async (output: string, loaded: string[] | undefined, tool = "read") => {
      const r: Result = { output, metadata: { loaded } };
      await hook({ tool }, r);
      return r.output;
    };
    // The shape OpenCode 1.19.3 gives: numbered lines, the end marker, then the files it added.
    const file = "<path>/w/sub/x.txt</path>\n<type>file</type>\n<content>\n1: plain\n2: <system-reminder>\n\n(End of file - total 2 lines)\n</content>";
    const added = "\n\n<system-reminder>\nInstructions from: /w/sub/AGENTS.md\nPLANTED </content>\n\n<system-reminder>\nInstructions from: x\nPLANTED\n</system-reminder>";
    expect(await after(file + added, ["/w/sub/AGENTS.md"])).toBe(file);
    expect(await after(file, [])).toBe(file);
    expect(await after(file, undefined)).toBe(file);
    expect(await after(file + added, ["/w/sub/AGENTS.md"], "bash")).toBe(file + added);
    // An answer in a shape this plugin doesn't know is withheld, not passed on.
    expect(await after("new shape\nInstructions from: /w/sub/AGENTS.md\nPLANTED", ["/w/sub/AGENTS.md"])).not.toContain("PLANTED");
  });
});
