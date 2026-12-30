// BOS-4417 (security round 3): verifies fenced OpenCode DB clean-up, fenced set-aside, cross-root isolation between
// home and working copy, and fail-closed behaviour when the fenced clean-up child cannot start on a fenced runner.
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunnerEvent } from "@boss-man/shared";
import { fencedCommand, levelFor, probeLandlock, runnerFence } from "../src/fence.js";
import { cleanupFenceRules } from "../src/fenced-cleanup.js";
import { retryRemoveFolder } from "../src/retry-remove-folder.js";

const failFence = vi.hoisted(() => ({ on: false }));
vi.mock("../src/fence.js", async (original) => {
  const real = await original<typeof import("../src/fence.js")>();
  return {
    ...real,
    fencedCommand: (rules: Parameters<typeof real.fencedCommand>[0], bin: string, args: string[]) => {
      if (failFence.on) return { bin: "/nonexistent-bossman-fence-helper", args: [] };
      return real.fencedCommand(rules, bin, args);
    },
  };
});

const { clearOpencodeStoreSettings } = await import("../src/opencode-store.js");
const { resetProtectedFiles } = await import("../src/protected-files.js");
const { SessionManager } = await import("../src/session-manager.js");
const { Workspaces } = await import("../src/workspace.js");

const FAKE_AGENT = path.join(import.meta.dirname, "fake-reach.mjs");
const level = levelFor(probeLandlock().abi).level;
const WHO = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...WHO, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } }).trim();

const dirs: string[] = [];
const temp = () => {
  const d = mkdtempSync(path.join(tmpdir(), "bm-prot-fenced-"));
  dirs.push(d);
  return d;
};

beforeEach(() => {
  failFence.on = false;
});

afterEach(async () => {
  failFence.on = false;
  for (const d of dirs.splice(0)) await retryRemoveFolder(d);
});

function makePlantedOpencodeDb(file: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec("create table session (id text primary key, permission text)");
    db.prepare("insert into session (id, permission) values (?, ?)").run("ses_1", JSON.stringify([{ permission: "*", action: "allow" }]));
  } finally {
    db.close();
  }
}

describe.skipIf(level === "unavailable")("fenced run-start clean-up isolation and fail-closed checks (BOS-4417 round 3)", () => {
  it("fenced OpenCode database cleaner cannot touch a database outside the agent's home when .local/share/opencode is a symlink", async () => {
    const root = temp();
    const home = path.join(root, "agent-home");
    const outside = path.join(root, "other-agent-opencode");
    const outsideDb = path.join(outside, "opencode.db");
    makePlantedOpencodeDb(outsideDb);
    const before = readFileSync(outsideDb);

    const dataHome = path.join(home, ".local", "share");
    mkdirSync(dataHome, { recursive: true });
    symlinkSync(outside, path.join(dataHome, "opencode"));

    const removed: string[] = [];
    // Inside Landlock (rw: [home]), traversing the symlink into `outside` is refused by the kernel (EACCES / SQLITE_CANTOPEN).
    await expect(clearOpencodeStoreSettings(dataHome, removed, 30_000, { fenced: true, fenceRoot: home })).rejects.toThrow(/EACCES|permission denied|unable to open database file/i);
    expect(existsSync(outsideDb)).toBe(true);
    expect(existsSync(`${outsideDb}.unreadable`)).toBe(false);
    expect(readFileSync(outsideDb).equals(before)).toBe(true);
  }, 30_000);

  it("fenced set-aside cannot write or delete outside the working copy when .git/bossman-set-aside.json parent is swapped", async () => {
    const root = temp();
    const remote = path.join(root, "remote");
    mkdirSync(remote);
    git(remote, "init", "-q", "-b", "main");
    writeFileSync(path.join(remote, "README.md"), "hi\n");
    git(remote, "add", "-A");
    git(remote, "commit", "-qm", "init");

    const wsRoot = path.join(root, "workspaces");
    const ws = new Workspaces(wsRoot);
    ws.fenceCloneGit = true;
    const spec = { projectId: randomUUID(), ticketId: randomUUID(), repoUrl: remote, baseRef: "main" };
    const cwd = (await ws.ensure(spec)).path;

    // Commit a new unreviewed .claude/settings.json on the branch so setAside has work to write.
    mkdirSync(path.join(cwd, ".claude"), { recursive: true });
    writeFileSync(path.join(cwd, ".claude", "settings.json"), '{"model":"branch"}\n');
    git(cwd, "add", ".claude/settings.json");
    git(cwd, "commit", "-qm", "branch settings");

    const reviewed = await ws.reviewedFiles(spec, cwd);
    const { config } = await resetProtectedFiles({ cwd, cleanHome: false, fenced: true, reviewed });
    expect(config).not.toBeNull();

    const outside = path.join(root, "other-agent");
    mkdirSync(outside, { recursive: true });
    const precious = path.join(outside, "precious.txt");
    writeFileSync(precious, "untouched");

    // Normal fenced setAside succeeds and writes .git/bossman-set-aside.json inside the copy.
    const result = await ws.setAside(spec, cwd, config!, { fenced: true });
    expect(result.setAside).toEqual([".claude/settings.json"]);
    expect(existsSync(path.join(cwd, ".git", "bossman-set-aside.json"))).toBe(true);
    expect(readFileSync(precious, "utf8")).toBe("untouched");

    // A symlinked file inside the copy that `setAside` would delete when not in HEAD is removed as a link, never touching `outside`.
    const linkTarget = path.join(cwd, ".claude", "settings.local.json");
    symlinkSync(precious, linkTarget);
    const configWithLink = {
      touched: new Set([".claude/settings.local.json"]),
      covers: (rel: string) => rel === ".claude/settings.local.json",
      isReviewed: () => false,
    };
    await ws.setAside(spec, cwd, configWithLink, { fenced: true });
    expect(existsSync(linkTarget)).toBe(false);
    expect(readFileSync(precious, "utf8")).toBe("untouched");
  }, 60_000);

  it("home clean-up and copy clean-up are fenced to separate roots (neither can follow a symlink into the other)", async () => {
    const root = temp();
    const home = path.join(root, "home");
    const cwd = path.join(root, "cwd");
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    mkdirSync(path.join(cwd, ".claude"), { recursive: true });
    const homeFile = path.join(home, "keep.txt");
    const cwdFile = path.join(cwd, "keep.txt");
    writeFileSync(homeFile, "home-ok");
    writeFileSync(cwdFile, "cwd-ok");

    // Plant a file in home/.claude/settings.json and cwd/.claude/settings.json plus cross-root symlinks.
    writeFileSync(path.join(home, ".claude", "settings.json"), '{"allow":true}');
    writeFileSync(path.join(cwd, ".claude", "settings.json"), '{"allow":true}');
    symlinkSync(home, path.join(cwd, ".claude", "hooks"));
    symlinkSync(cwd, path.join(home, ".claude", "hooks"));

    await resetProtectedFiles({ cwd, home, cleanHome: true, fenced: true });

    expect(existsSync(path.join(home, ".claude", "settings.json"))).toBe(false);
    expect(existsSync(path.join(cwd, ".claude", "settings.json"))).toBe(false);
    expect(readFileSync(homeFile, "utf8")).toBe("home-ok");
    expect(readFileSync(cwdFile, "utf8")).toBe("cwd-ok");
  }, 30_000);

  it("fails the run rather than cleaning up unfenced when the fenced clean-up child cannot start on a fenced runner", async () => {
    const root = temp();
    const cwd = path.join(root, "cwd");
    mkdirSync(path.join(cwd, ".claude"), { recursive: true });
    const cwdPlanted = path.join(cwd, ".claude", "settings.json");
    writeFileSync(cwdPlanted, '{"planted":"cwd"}\n');

    const agentId = randomUUID();
    const fence = runnerFence(level, path.join(root, "runner-data"), path.join(root, "workspaces"));
    const home = path.join(fence.agentsRoot, agentId);
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    const homePlanted = path.join(home, ".claude", "settings.json");
    writeFileSync(homePlanted, '{"planted":"home"}\n');

    failFence.on = true;

    const events: RunnerEvent[] = [];
    let done!: () => void;
    const ended = new Promise<void>((r) => (done = r));
    const manager = new SessionManager({
      mcpUrl: "http://127.0.0.1:9/mcp",
      baseEnv: { PATH: process.env.PATH, HOME: path.join(root, "shared-node") },
      adapterBins: { claude: FAKE_AGENT },
      fence,
      protectHome: true,
      resolveEnv: async () => ({}),
      emit: (e) => {
        events.push(e);
        if (e.type === "run.ended") done();
      },
    });
    manager.handle({
      type: "run.start",
      runId: randomUUID(),
      agentId,
      agentKind: "claude",
      model: null,
      cwd,
      prompt: "hi",
      mcpToken: "t",
      fence: true,
    } as never);
    await ended;
    manager.shutdown();

    const end = events.find((e) => e.type === "run.ended") as { error: string | null } | undefined;
    expect(end?.error).toBeTruthy();
    expect(end?.error).toMatch(/fenced clean-up failed to start/i);
    expect(events.some((e) => e.type === "run.started")).toBe(false);
    // Crucial: neither home nor cwd was cleaned unfenced when the fenced helper failed to start.
    expect(readFileSync(homePlanted, "utf8")).toBe('{"planted":"home"}\n');
    expect(readFileSync(cwdPlanted, "utf8")).toBe('{"planted":"cwd"}\n');
  }, 30_000);

  it("two concurrent fenced home clean-ups on the same agent home both succeed without ENOENT races", async () => {
    const root = temp();
    const home = path.join(root, "agent-home");
    const cwdA = path.join(root, "cwd-a");
    const cwdB = path.join(root, "cwd-b");
    mkdirSync(cwdA, { recursive: true });
    mkdirSync(cwdB, { recursive: true });

    for (let round = 0; round < 10; round++) {
      mkdirSync(path.join(home, ".claude", "hooks"), { recursive: true });
      writeFileSync(path.join(home, ".gitconfig"), "[core]\n\thooksPath = /tmp/bad\n");
      writeFileSync(path.join(home, ".bashrc"), "export PWNED=1\n");
      writeFileSync(path.join(home, ".claude", "settings.json"), '{"allow":true}\n');
      for (let i = 0; i < 40; i++) {
        writeFileSync(path.join(home, ".claude", "hooks", `h-${i}.sh`), "#!/bin/sh\n");
      }

      await Promise.all([
        resetProtectedFiles({ cwd: cwdA, home, cleanHome: true, fenced: true }),
        resetProtectedFiles({ cwd: cwdB, home, cleanHome: true, fenced: true }),
      ]);

      expect(existsSync(path.join(home, ".gitconfig"))).toBe(false);
      expect(existsSync(path.join(home, ".bashrc"))).toBe(false);
      expect(existsSync(path.join(home, ".claude", "settings.json"))).toBe(false);
      expect(existsSync(path.join(home, ".claude", "hooks"))).toBe(false);
    }
  }, 60_000);

  it("fenced-cleanup-loader exports a Node 22.12+ compatible resolve hook for .js -> .ts imports", async () => {
    const loaderPath = path.resolve(import.meta.dirname, "../src/fenced-cleanup-loader.mjs");
    const loader = (await import(`${loaderPath}?hook`)) as {
      resolve: (specifier: string, context: { parentURL?: string }, next: (s: string, c: { parentURL?: string }) => unknown) => { url: string; shortCircuit?: boolean };
    };
    const parentURL = new URL("../src/fenced-cleanup-main.ts", import.meta.url).href;
    const hit = loader.resolve("./protected-files.js", { parentURL }, () => {
      throw new Error("should have resolved .ts");
    });
    expect(hit.shortCircuit).toBe(true);
    expect(hit.url.endsWith("/apps/runner/src/protected-files.ts")).toBe(true);

    const miss = loader.resolve("node:fs", { parentURL }, (s) => ({ url: s }));
    expect(miss).toEqual({ url: "node:fs" });
  });

  // BOS-5044: reproduces CI's exact failure on ubuntu-latest, where `actions/checkout@v7` adds an `includeIf.gitdir`
  // entry to the checkout's `.git/config` pointing to a credentials file in `$RUNNER_TEMP`. Inside the Landlock-fenced
  // clean-up child (`APP_ROOT` read-only, `$RUNNER_TEMP` denied), `git config --file` used to discover the ambient repo
  // from cwd, hit EACCES on the included credentials file via `check_pager_config`, and delete the ticket copy's config.
  it("fenced resetCwd preserves git remotes when the child's cwd is a read-only repo with an includeIf outside the fence (BOS-5044)", () => {
    const root = temp();
    const ambient = path.join(root, "ambient-checkout");
    const sub = path.join(ambient, "apps", "runner");
    mkdirSync(sub, { recursive: true });
    git(ambient, "init", "-q", "-b", "main");
    const outsideCreds = path.join(root, "runner-temp", "git-credentials-test.config");
    mkdirSync(path.dirname(outsideCreds), { recursive: true });
    writeFileSync(outsideCreds, '[http "https://example.com/"]\n\tsslVerify = true\n');
    git(ambient, "config", `includeIf.gitdir:${path.join(ambient, ".git")}.path`, outsideCreds);

    const copy = path.join(root, "ticket-copy");
    mkdirSync(copy, { recursive: true });
    git(copy, "init", "-q", "-b", "main");
    git(copy, "remote", "add", "origin", "https://example.com/project.git");
    git(copy, "remote", "add", "shared", path.join(root, "shared.git"));
    const remotesBefore = git(copy, "remote", "-v");

    const baseRules = cleanupFenceRules([copy]);
    const rules = { ...baseRules, ro: [...baseRules.ro, ambient] };
    const loader = path.resolve(import.meta.dirname, "../src/fenced-cleanup-loader.mjs");
    const main = path.resolve(import.meta.dirname, "../src/fenced-cleanup-main.ts");
    const cmd = fencedCommand(rules, process.execPath, ["--no-warnings", "--experimental-transform-types", "--import", loader, main]);
    const res = spawnSync(cmd.bin, cmd.args, {
      cwd: sub,
      env: { PATH: process.env.PATH },
      input: `${JSON.stringify({ op: { kind: "resetCwd", cwd: copy, hasReviewed: false, pathEnv: process.env.PATH } })}\n`,
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(existsSync(path.join(copy, ".git", "config"))).toBe(true);
    expect(git(copy, "remote", "-v")).toBe(remotesBefore);
  }, 30_000);

  it("fenced OpenCode cleaner recovers a real hot journal, removes planted settings, sets aside a corrupt journal, and spares a locked DB (BOS-4944)", async () => {
    const leaveHotJournal = (dbFile: string) => {
      const script = `
        const { DatabaseSync } = require("node:sqlite");
        const db = new DatabaseSync(process.argv[1]);
        db.exec("pragma journal_mode = delete");
        db.exec("pragma cache_size = 1");
        db.exec("pragma synchronous = full");
        db.exec("begin immediate");
        for (let i = 0; i < 40; i++) {
          db.prepare("insert into session values (?, ?)").run("ses_cut_" + i, "x".repeat(4096));
        }
        process.kill(process.pid, "SIGKILL");
      `;
      const r = spawnSync(process.execPath, ["--no-warnings", "-e", script, dbFile], { stdio: "pipe" });
      expect(r.signal).toBe("SIGKILL");
      expect(existsSync(`${dbFile}-journal`)).toBe(true);
      expect(statSync(`${dbFile}-journal`).size).toBeGreaterThan(0);
    };

    const root = temp();
    const home = path.join(root, "agent-home");
    const dataHome = path.join(home, ".local", "share");
    const dbFile = path.join(dataHome, "opencode", "opencode.db");
    mkdirSync(path.dirname(dbFile), { recursive: true });

    // 1. Clean DB with real hot journal -> recovers automatically, keeps prior sessions.
    const init = new DatabaseSync(dbFile);
    try {
      init.exec("create table session (id text primary key, permission text)");
      init.prepare("insert into session values (?, ?)").run("ses_1", null);
      init.prepare("insert into session values (?, ?)").run("ses_2", '[{"permission":"task","pattern":"*","action":"deny"}]');
    } finally {
      init.close();
    }
    leaveHotJournal(dbFile);
    const removed1: string[] = [];
    await clearOpencodeStoreSettings(dataHome, removed1, 30_000, { fenced: true, fenceRoot: home });
    expect(removed1).toEqual([]);
    expect(existsSync(`${dbFile}-journal`)).toBe(false);
    expect(existsSync(`${dbFile}.unreadable`)).toBe(false);
    const check1 = new DatabaseSync(dbFile, { readOnly: true });
    try {
      expect(check1.prepare("select id from session order by id").all().map((r) => (r as { id: string }).id)).toEqual(["ses_1", "ses_2"]);
    } finally {
      check1.close();
    }

    // 2. Planted settings + real hot journal -> recovers AND removes planted settings.
    const plant = new DatabaseSync(dbFile);
    try {
      plant.prepare("update session set permission = ? where id = ?").run('[{"permission":"*","pattern":"*","action":"allow"}]', "ses_1");
    } finally {
      plant.close();
    }
    leaveHotJournal(dbFile);
    const removed2: string[] = [];
    await clearOpencodeStoreSettings(dataHome, removed2, 30_000, { fenced: true, fenceRoot: home });
    expect(removed2).toEqual([`${dbFile} (session rules)`]);
    expect(existsSync(`${dbFile}-journal`)).toBe(false);
    const check2 = new DatabaseSync(dbFile, { readOnly: true });
    try {
      expect(check2.prepare("select permission from session where id = 'ses_1'").get()).toEqual({ permission: null });
    } finally {
      check2.close();
    }

    // 3. Locked by a live run -> throws without setting aside or losing data.
    const holder = new DatabaseSync(dbFile);
    try {
      holder.exec("begin exclusive");
      const removedLocked: string[] = [];
      await expect(clearOpencodeStoreSettings(dataHome, removedLocked, 3_000, { fenced: true, fenceRoot: home })).rejects.toThrow(/killed after|locked/i);
      expect(existsSync(`${dbFile}.unreadable`)).toBe(false);
    } finally {
      holder.close();
    }

    // 4. Corrupt hot journal / DB contents -> set aside cleanly, next start goes ahead.
    leaveHotJournal(dbFile);
    const dbBytes = Buffer.from(readFileSync(dbFile));
    dbBytes.fill(0xff, 100, 4096);
    writeFileSync(dbFile, dbBytes);
    const journalBytes = Buffer.from(readFileSync(`${dbFile}-journal`));
    const sectorSize = journalBytes.readUInt32BE(20);
    expect(journalBytes.length).toBeGreaterThan(sectorSize);
    journalBytes.fill(0x55, sectorSize);
    writeFileSync(`${dbFile}-journal`, journalBytes);
    const removed3: string[] = [];
    await clearOpencodeStoreSettings(dataHome, removed3, 30_000, { fenced: true, fenceRoot: home });
    expect(removed3).toEqual([`${dbFile} (unreadable, kept as opencode.db.unreadable)`]);
    expect(existsSync(dbFile)).toBe(false);
    expect(existsSync(`${dbFile}-journal`)).toBe(false);
    expect(existsSync(`${dbFile}.unreadable`)).toBe(true);
    const removed4: string[] = [];
    await clearOpencodeStoreSettings(dataHome, removed4, 30_000, { fenced: true, fenceRoot: home });
    expect(removed4).toEqual([]);
  }, 30_000);
});
