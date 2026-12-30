import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_HISTORY_DAYS, fencedRemover, historyDaysFrom, pruneAgentHistory, pruneSharedHistory } from "../src/agent-history.js";
import { measureFolder } from "../src/disk-folders.js";
import { levelFor, probeLandlock } from "../src/fence.js";
import { diskUsage } from "../src/workspace.js";

const fenceLive = levelFor(probeLandlock().abi).level !== "unavailable";

// BOS-3475. Made-up agent ids and transcripts in a temp folder; ages are set with utimes, so nothing here waits.
const DAY = 86_400_000;
// Worked out from the clock at run time (no fixed calendar date): every age below is relative to it.
const NOW = Date.now();
const A1 = "11111111-1111-4111-8111-111111111111";
const A2 = "22222222-2222-4222-8222-222222222222";
const A3 = "44444444-4444-4444-8444-444444444444";
const SESSION = "33333333-3333-4333-8333-333333333333";

function put(file: string, ageDays: number, bytes = 100) {
  mkdirSync(path.dirname(file), { recursive: true });
  // Random bytes: a compressing filesystem stores a repeated byte in almost no blocks, and these tests count bytes.
  writeFileSync(file, randomBytes(bytes));
  const t = new Date(NOW - ageDays * DAY);
  utimesSync(file, t, t);
}
const age = (dir: string, ageDays: number) => {
  const t = new Date(NOW - ageDays * DAY);
  utimesSync(dir, t, t);
};

describe("agent history clean-up (BOS-3475)", () => {
  it("removes old transcripts and session folders, keeps recent ones, the memory notes and everything else", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-history-"));
    const project = path.join(root, A1, ".claude", "projects", "-work-ticket");
    put(path.join(project, "old.jsonl"), 30, 4096);
    put(path.join(project, "recent.jsonl"), 2);
    put(path.join(project, "memory", "MEMORY.md"), 90); // the agent's notes: old, and must stay
    put(path.join(project, SESSION, "tool-results", "x.txt"), 40, 2048);
    age(path.join(project, SESSION, "tool-results"), 40);
    age(path.join(project, SESSION), 40);
    put(path.join(project, "notes.txt"), 60); // not a transcript
    put(path.join(root, A1, ".claude", "settings.json"), 90);
    put(path.join(root, A1, ".cache", "thing"), 90);
    const logs: string[] = [];

    const before = (await diskUsage(path.join(project, "old.jsonl"))) + (await diskUsage(path.join(project, SESSION)));
    const r = await pruneAgentHistory({ agentsRoot: root, keepDays: 14, now: NOW, log: (m) => logs.push(m) });

    expect(r).toMatchObject({ agents: 1, removed: 2 });
    // Allocated size, as the filesystem reports it (ZFS allocates late, so a freshly written file can show 1 block until the TXG syncs).
    expect(r.bytes).toBeGreaterThanOrEqual(before);
    expect(r.bytes).toBeGreaterThan(0);
    expect(existsSync(path.join(project, "old.jsonl"))).toBe(false);
    expect(existsSync(path.join(project, SESSION))).toBe(false);
    for (const kept of [path.join(project, "recent.jsonl"), path.join(project, "memory", "MEMORY.md"), path.join(project, "notes.txt"), path.join(root, A1, ".claude", "settings.json"), path.join(root, A1, ".cache", "thing")]) expect(existsSync(kept)).toBe(true);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/removed 2 Claude transcripts untouched for 14 days from 1 agent home/);
    rmSync(root, { recursive: true });
  });

  it("keeps a session whole while any file in it is fresh, however old its folder looks (round 1, must-fix 1)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-history-"));
    const project = path.join(root, A1, ".claude", "projects", "p");
    const S2 = "66666666-6666-4666-8666-666666666666";
    // Rod's probe: folder 30 days old by its own mtime, a tool result and the transcript written today.
    put(path.join(project, SESSION, "tool-results", "fresh.txt"), 0);
    age(path.join(project, SESSION, "tool-results"), 30);
    age(path.join(project, SESSION), 30);
    put(path.join(project, `${SESSION}.jsonl`), 0);
    // Old transcript, but a tool result in its folder written today: both stay.
    put(path.join(project, S2, "subagents", "agent-1.jsonl"), 0);
    age(path.join(project, S2, "subagents"), 30);
    age(path.join(project, S2), 30);
    put(path.join(project, `${S2}.jsonl`), 30);
    const r = await pruneAgentHistory({ agentsRoot: root, keepDays: 14, now: NOW });
    expect(r.removed).toBe(0);
    for (const kept of [path.join(project, SESSION, "tool-results", "fresh.txt"), path.join(project, `${SESSION}.jsonl`), path.join(project, S2, "subagents", "agent-1.jsonl"), path.join(project, `${S2}.jsonl`)]) expect(existsSync(kept)).toBe(true);
    rmSync(root, { recursive: true });
  });

  it("stops on an agent whose run starts partway through the pass (round 1, must-fix 2)", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-history-"));
    const first = path.join(root, A1, ".claude", "projects", "p1", "old.jsonl");
    const second = path.join(root, A1, ".claude", "projects", "p2", "old.jsonl");
    put(first, 30);
    put(second, 30);
    // The run starts as soon as one transcript is gone (between projects, where the walk lets other work run).
    const live = () => (existsSync(first) && existsSync(second) ? [] : [A1]);
    const r = await pruneAgentHistory({ agentsRoot: root, keepDays: 14, now: NOW, liveAgentIds: live });
    expect(r.removed).toBe(1);
    expect([existsSync(first), existsSync(second)].filter(Boolean)).toHaveLength(1);
    rmSync(root, { recursive: true });
  });

  it("never touches an agent with a run live, and only works on agent folders named by an id", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-history-"));
    put(path.join(root, A1, ".claude", "projects", "p", "old.jsonl"), 30);
    put(path.join(root, A2, ".claude", "projects", "p", "old.jsonl"), 30);
    put(path.join(root, "merge-check", ".claude", "projects", "p", "old.jsonl"), 30);
    const r = await pruneAgentHistory({ agentsRoot: root, keepDays: 14, now: NOW, liveAgentIds: () => [A1] });
    expect(r).toMatchObject({ agents: 1, removed: 1 });
    expect(existsSync(path.join(root, A1, ".claude", "projects", "p", "old.jsonl"))).toBe(true);
    expect(existsSync(path.join(root, A2, ".claude", "projects", "p", "old.jsonl"))).toBe(false);
    expect(existsSync(path.join(root, "merge-check", ".claude", "projects", "p", "old.jsonl"))).toBe(true);
    rmSync(root, { recursive: true });
  });

  it("follows no link out of an agent's home", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-history-"));
    const outside = mkdtempSync(path.join(tmpdir(), "bm-history-outside-"));
    put(path.join(outside, "p", "precious.jsonl"), 90);
    mkdirSync(path.join(root, A1, ".claude"), { recursive: true });
    symlinkSync(outside, path.join(root, A1, ".claude", "projects")); // the agent made `projects` a link
    mkdirSync(path.join(root, A2, ".claude", "projects"), { recursive: true });
    symlinkSync(path.join(outside, "p"), path.join(root, A2, ".claude", "projects", "linked-project")); // a project folder that is a link
    const r = await pruneAgentHistory({ agentsRoot: root, keepDays: 14, now: NOW });
    expect(r.removed).toBe(0);
    expect(existsSync(path.join(outside, "p", "precious.jsonl"))).toBe(true);
    rmSync(root, { recursive: true });
    rmSync(outside, { recursive: true });
  });

  // Security round 2, must-fix 1: a process an agent left behind swaps its project folder for a link to another agent's
  // project after the walk looked at it. The swap is made inside liveAgentIds, the last thing the clean-up calls before a
  // removal, so it lands at the worst moment every time, not by luck of timing.
  it.skipIf(!fenceLive)("can't be led by a swapped-in link to delete another agent's files: the removal is fenced to the home", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-history-"));
    const mine = path.join(root, A1, ".claude", "projects", "p");
    const theirs = path.join(root, A2, ".claude", "projects", "p");
    put(path.join(mine, "old.jsonl"), 30);
    put(path.join(theirs, "old.jsonl"), 30); // the other agent's: same name, and live, so the clean-up never means to touch it
    // Call 1 is the check as the pass reaches A1's home (it sorts first); call 2 is the re-check just before the removal.
    let calls = 0;
    let swapped = false;
    const live = () => {
      if (++calls === 2) {
        renameSync(mine, `${mine}-decoy`);
        symlinkSync(theirs, mine);
        swapped = true;
      }
      return [A2];
    };
    const logs: string[] = [];
    const r = await pruneAgentHistory({ agentsRoot: root, keepDays: 14, now: NOW, liveAgentIds: live, remove: fencedRemover(), log: (m) => logs.push(m) });
    expect(swapped).toBe(true);
    expect(existsSync(path.join(theirs, "old.jsonl"))).toBe(true);
    expect(r.removed).toBe(0);
    expect(logs.join("\n")).toMatch(/couldn't remove everything in agent 11111111-1111-4111-8111-111111111111's home/);
    rmSync(root, { recursive: true });
  });

  it.skipIf(!fenceLive)("the fenced removal still removes an old session inside the home", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-history-"));
    const project = path.join(root, A1, ".claude", "projects", "p");
    put(path.join(project, `${SESSION}.jsonl`), 30);
    put(path.join(project, SESSION, "tool-results", "x.txt"), 30);
    age(path.join(project, SESSION, "tool-results"), 30);
    age(path.join(project, SESSION), 30);
    put(path.join(project, "recent.jsonl"), 1);
    const r = await pruneAgentHistory({ agentsRoot: root, keepDays: 14, now: NOW, remove: fencedRemover() });
    expect(r).toMatchObject({ agents: 1, removed: 2 });
    expect(existsSync(path.join(project, `${SESSION}.jsonl`))).toBe(false);
    expect(existsSync(path.join(project, SESSION))).toBe(false);
    expect(existsSync(path.join(project, "recent.jsonl"))).toBe(true);
    rmSync(root, { recursive: true });
  });

  // Security round 2, must-fix 2: one home the runner can't search (an agent can chmod its own folders) used to throw out of
  // the whole pass, so every other home went uncleaned. Root ignores the mode bits, so this can't be set up as root.
  it.skipIf(process.getuid?.() === 0)("a home that can't be read is skipped and logged, and the other homes are still cleaned", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-history-"));
    // A1 sorts first, so the broken home comes before the good ones.
    const broken = path.join(root, A1, ".claude", "projects");
    put(path.join(broken, "p", "old.jsonl"), 30);
    put(path.join(root, A2, ".claude", "projects", "p", "old.jsonl"), 30);
    put(path.join(root, A3, ".claude", "projects", "p", "old.jsonl"), 30);
    chmodSync(broken, 0o600); // listable, but nothing in it can be looked at: lstat throws EACCES
    const logs: string[] = [];
    try {
      const r = await pruneAgentHistory({ agentsRoot: root, keepDays: 14, now: NOW, log: (m) => logs.push(m) });
      expect(r).toMatchObject({ agents: 2, removed: 2 });
      expect(existsSync(path.join(root, A2, ".claude", "projects", "p", "old.jsonl"))).toBe(false);
      expect(existsSync(path.join(root, A3, ".claude", "projects", "p", "old.jsonl"))).toBe(false);
      expect(logs.join("\n")).toMatch(/skipped agent 11111111-1111-4111-8111-111111111111: .*EACCES/);
    } finally {
      chmodSync(broken, 0o700);
      rmSync(root, { recursive: true });
    }
  });

  it("does nothing when turned off or when there is no agents folder", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "bm-history-"));
    put(path.join(root, A1, ".claude", "projects", "p", "old.jsonl"), 30);
    expect(await pruneAgentHistory({ agentsRoot: root, keepDays: 0, now: NOW })).toEqual({ agents: 0, removed: 0, bytes: 0 });
    expect(existsSync(path.join(root, A1, ".claude", "projects", "p", "old.jsonl"))).toBe(true);
    expect(await pruneAgentHistory({ agentsRoot: path.join(root, "missing"), keepDays: 14, now: NOW })).toEqual({ agents: 0, removed: 0, bytes: 0 });
    rmSync(root, { recursive: true });
  });

  // BOS-4102: the runner's own Claude folder, which every run with no fence writes to.
  describe("the shared Claude folder (BOS-4102)", () => {
    const S2 = "66666666-6666-4666-8666-666666666666";
    // Logical sizes: ZFS allocates a new file's blocks seconds later, so block counts of fresh files are not exact.
    const logical = (st: { size: number; isDirectory(): boolean }) => (st.isDirectory() ? 0 : st.size);
    const shared = () => {
      const configDir = mkdtempSync(path.join(tmpdir(), "bm-shared-claude-"));
      return { configDir, projects: path.join(configDir, "projects") };
    };

    it("the first sweep leaves only newer files, the memory notes and what isn't history, and the folder's counted size falls with it", async () => {
      const { configDir, projects } = shared();
      const oldFiles = [path.join(projects, "p1", `${SESSION}.jsonl`), path.join(projects, "p1", SESSION, "tool-results", "x.txt"), path.join(projects, "p2", "agent-1.jsonl")];
      const kept = [path.join(projects, "p1", `${S2}.jsonl`), path.join(projects, "p1", S2, "tool-results", "y.txt"), path.join(projects, "p2", "memory", "MEMORY.md"), path.join(configDir, "settings.json")];
      put(oldFiles[0]!, 15, 40_000);
      put(oldFiles[1]!, 40, 30_000);
      put(oldFiles[2]!, 200, 20_000);
      age(path.join(projects, "p1", SESSION, "tool-results"), 40);
      age(path.join(projects, "p1", SESSION), 40);
      put(kept[0]!, 20, 5_000); // an old transcript of a session with a tool result written 13 days ago: stays whole
      put(kept[1]!, 13, 4_000);
      put(kept[2]!, 200, 300);
      put(kept[3]!, 200, 200);
      const before = await measureFolder("claude", configDir, undefined, logical);
      expect(before.bytes).toBe(99_500);
      const logs: string[] = [];

      const r = await pruneSharedHistory({ configDir, keepDays: DEFAULT_HISTORY_DAYS, now: NOW, log: (m) => logs.push(m) });

      expect(r.removed).toBe(3); // two transcripts and one session folder
      expect(oldFiles.filter((f) => existsSync(f))).toEqual([]);
      expect(kept.filter((f) => !existsSync(f))).toEqual([]);
      expect((await measureFolder("claude", configDir, undefined, logical)).bytes).toBe(9_500);
      expect(logs).toEqual([expect.stringMatching(/^Shared Claude history clean-up: removed 3 Claude transcripts untouched for 14 days/)]);
      rmSync(configDir, { recursive: true });
    });

    it("never removes a session a run is using, even one that starts during the pass, and cleans the others", async () => {
      const { configDir, projects } = shared();
      const file = (id: string) => path.join(projects, `p-${id[0]}`, `${id}.jsonl`);
      const all = [A1, A2, A3];
      for (const id of all) put(file(id), 30);
      // A1 is in use all along (named in capitals: ids are compared whatever their case). The run that reopens the last one
      // standing starts once another is gone.
      const live = () => {
        const left = all.filter((id) => existsSync(file(id)));
        return left.length < all.length ? left.map((id) => id.toUpperCase()) : [A1.toUpperCase()];
      };
      const r = await pruneSharedHistory({ configDir, keepDays: 14, now: NOW, liveSessionIds: live });
      expect(r.removed).toBe(1);
      expect(existsSync(file(A1))).toBe(true);
      // With no run left, the next pass takes them.
      expect((await pruneSharedHistory({ configDir, keepDays: 14, now: NOW, liveSessionIds: () => [] })).removed).toBe(2);
      rmSync(configDir, { recursive: true });
    });

    it("follows no link, whether the projects folder, a project or a memory folder is one", async () => {
      const { configDir, projects } = shared();
      const outside = mkdtempSync(path.join(tmpdir(), "bm-shared-outside-"));
      const precious = path.join(outside, "p", `${SESSION}.jsonl`);
      put(precious, 90);
      mkdirSync(path.join(projects, "real"), { recursive: true });
      symlinkSync(path.join(outside, "p"), path.join(projects, "linked"));
      symlinkSync(path.join(outside, "p"), path.join(projects, "real", "memory"));
      expect((await pruneSharedHistory({ configDir, keepDays: 14, now: NOW })).removed).toBe(0);
      const other = shared();
      symlinkSync(outside, other.projects);
      expect((await pruneSharedHistory({ configDir: other.configDir, keepDays: 14, now: NOW })).removed).toBe(0);
      expect(existsSync(precious)).toBe(true);
      for (const d of [configDir, other.configDir, outside]) rmSync(d, { recursive: true });
    });

    // Root ignores the mode bits, so this can't be set up as root.
    it.skipIf(process.getuid?.() === 0)("a project that can't be read is logged and the others are still cleaned", async () => {
      const { configDir, projects } = shared();
      put(path.join(projects, "a", "old.jsonl"), 30);
      put(path.join(projects, "b", "old.jsonl"), 30);
      chmodSync(path.join(projects, "a"), 0o600); // listable, but nothing in it can be looked at
      const logs: string[] = [];
      try {
        expect((await pruneSharedHistory({ configDir, keepDays: 14, now: NOW, log: (m) => logs.push(m) })).removed).toBe(1);
        expect(existsSync(path.join(projects, "b", "old.jsonl"))).toBe(false);
        expect(logs.join("\n")).toMatch(/1 problem, the first: a: .*EACCES/);
      } finally {
        chmodSync(path.join(projects, "a"), 0o700);
        rmSync(configDir, { recursive: true });
      }
    });

    it("does nothing when turned off or when there is no history", async () => {
      const { configDir, projects } = shared();
      expect(await pruneSharedHistory({ configDir, keepDays: 14, now: NOW })).toEqual({ removed: 0, bytes: 0 });
      put(path.join(projects, "p", "old.jsonl"), 30);
      expect(await pruneSharedHistory({ configDir, keepDays: 0, now: NOW })).toEqual({ removed: 0, bytes: 0 });
      expect(existsSync(path.join(projects, "p", "old.jsonl"))).toBe(true);
      rmSync(configDir, { recursive: true });
    });

    // main.ts starts the daemon, so no test runs it; without this call nothing would ever be cleaned.
    it("runs in the runner's hourly clean-up, only on a folder named by CLAUDE_CONFIG_DIR, and spares live sessions", () => {
      const main = readFileSync(path.join(import.meta.dirname, "..", "src", "main.ts"), "utf8");
      expect(main).toMatch(/const pruneHistory = async \(\) => \{[\s\S]*?if \(!env\.CLAUDE_CONFIG_DIR\) return;[\s\S]*?pruneSharedHistory\(\{ configDir: env\.CLAUDE_CONFIG_DIR, keepDays: historyKeepDays, liveSessionIds: \(\) => sessions\.liveSessionIds\(\), log \}\)[\s\S]*?\n\};/);
      expect(main).toMatch(/const housekeeping = async \(\) => \{[\s\S]*?await pruneHistory\(\);\n\};/);
    });
  });

  it("reads the setting, falling back to 14 days and saying so for junk", () => {
    const warned: string[] = [];
    const warn = (m: string) => warned.push(m);
    expect([historyDaysFrom(undefined, warn), historyDaysFrom(" ", warn), historyDaysFrom("0", warn), historyDaysFrom("30", warn), historyDaysFrom("-1", warn), historyDaysFrom("soon", warn)]).toEqual([DEFAULT_HISTORY_DAYS, DEFAULT_HISTORY_DAYS, 0, 30, DEFAULT_HISTORY_DAYS, DEFAULT_HISTORY_DAYS]);
    expect(warned).toEqual(['BOSSMAN_AGENT_HISTORY_DAYS="-1" isn\'t a whole number of days: using 14', 'BOSSMAN_AGENT_HISTORY_DAYS="soon" isn\'t a whole number of days: using 14']);
  });
});
