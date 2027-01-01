// BOS-4840: when a project's repo address changes, every remote-touching runner job takes up the new
// address without waiting for a run start, the shared bare repo's remote.origin.url stays in step,
// and existing ticket and review copies update their origin so `git fetch origin` uses the origin view.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addGitConfig, sandboxSelfTest } from "../src/fence.js";
import { retryRemoveFolder } from "../src/retry-remove-folder.js";
import { SessionManager } from "../src/session-manager.js";
import { NO_PUSH_URL, Workspaces } from "../src/workspace.js";
import type { RunnerCommand } from "@boss-man/shared";

const ID = { NAME: "t", EMAIL: "t@example.com" };
const ENV = { ...process.env, GIT_AUTHOR_NAME: ID.NAME, GIT_AUTHOR_EMAIL: ID.EMAIL, GIT_COMMITTER_NAME: ID.NAME, GIT_COMMITTER_EMAIL: ID.EMAIL };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();

const PROJECT_ID = "44444444-4444-4444-8444-444444444444";
const TICKET_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const TICKET_B_ID = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";

const temps: string[] = [];
function tempDir(prefix: string) {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (temps.length) {
    const d = temps.pop()!;
    if (existsSync(d)) await retryRemoveFolder(d);
    if (existsSync(`${d}.gone`)) await retryRemoveFolder(`${d}.gone`);
  }
});

/** Bare upstream repo initialised with one commit on main (plus an optional extra file). */
function makeBareUpstream(label: string, extraFiles: Record<string, string> = {}) {
  const work = tempDir(`bm-work-${label}-`);
  const bare = tempDir(`bm-bare-${label}-`);
  git(bare, "init", "--bare", "-q", "-b", "main");
  git(work, "init", "-q", "-b", "main");
  writeFileSync(path.join(work, "README.md"), `${label}\n`);
  for (const [rel, content] of Object.entries(extraFiles)) {
    writeFileSync(path.join(work, rel), content);
  }
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", `initial ${label}`);
  git(work, "push", "-q", bare, "main:refs/heads/main");
  return { bare, work };
}

/** Clones `fromBare` into a second bare upstream so both share history, then adds a distinct commit on `toBare`. */
function forkBareUpstream(fromBare: string, label: string, file = "NEW_UPSTREAM.txt", body = "from new upstream\n") {
  const bare = tempDir(`bm-bare-${label}-`);
  git(tmpdir(), "clone", "--bare", "-q", fromBare, bare);
  const work = tempDir(`bm-work-${label}-`);
  git(tmpdir(), "clone", "-q", bare, work);
  writeFileSync(path.join(work, file), body);
  git(work, "add", ".");
  git(work, "commit", "-q", "-m", `commit on ${label}`);
  git(work, "push", "-q", bare, "main:refs/heads/main");
  const tip = git(bare, "rev-parse", "refs/heads/main");
  return { bare, work, tip };
}

/** Runs git as an agent session would: no credentials, with copyGitConfig applied. */
function sessionGit(ws: Workspaces, cwd: string, ...args: string[]) {
  const home = tempDir("bm-home-");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: home,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: ID.NAME,
    GIT_AUTHOR_EMAIL: ID.EMAIL,
    GIT_COMMITTER_NAME: ID.NAME,
    GIT_COMMITTER_EMAIL: ID.EMAIL,
  };
  for (const [k, v] of ws.copyGitConfig(PROJECT_ID)) addGitConfig(env, k, v);
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("changed project repo address (BOS-4840)", () => {
  it("applies a changed repo address on the very next merge with no run started in between, and updates remote.origin.url", async () => {
    const oldUp = makeBareUpstream("old");
    const ws = new Workspaces(tempDir("bm-ws-"));
    const spec = { projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: oldUp.bare, baseRef: "main" };
    const copy = await ws.ensure(spec);

    // Commit work on the ticket branch.
    writeFileSync(path.join(copy.path, "feature.txt"), "ticket work\n");
    git(copy.path, "add", "feature.txt");
    git(copy.path, "commit", "-q", "-m", "ticket work");

    // Project moves to a new upstream repo; the old upstream stays untouched.
    const newUp = forkBareUpstream(oldUp.bare, "new");
    const oldTipBefore = git(oldUp.bare, "rev-parse", "refs/heads/main");

    // Next job is a merge (no run started in between).
    const res = await ws.merge({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: newUp.bare }, "main", "Merge ticket");
    expect(res.status).toBe("merged");

    // New upstream received the merge; old upstream was never pushed to.
    expect(git(oldUp.bare, "rev-parse", "refs/heads/main")).toBe(oldTipBefore);
    expect(git(newUp.bare, "rev-parse", "refs/heads/main")).toBe(res.status === "merged" ? res.commit : "");
    expect(git(newUp.bare, "show", "main:feature.txt")).toBe("ticket work");
    expect(git(newUp.bare, "show", "main:NEW_UPSTREAM.txt")).toBe("from new upstream");

    // Both the .url file and the shared bare repo's own remote.origin.url hold the new address.
    const repo = ws.repoDir(PROJECT_ID);
    expect(readFileSync(repo.replace(/\.git$/, ".url"), "utf8")).toBe(newUp.bare);
    expect(git(repo, "config", "--get-all", "remote.origin.url")).toBe(newUp.bare);
  });

  it("applies a changed repo address across every other remote-touching job kind without a run in between", async () => {
    const oldUp = makeBareUpstream("old");
    const setupJob = async () => {
      const ws = new Workspaces(tempDir("bm-ws-"));
      const copy = await ws.ensure({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: oldUp.bare, baseRef: "main" });
      writeFileSync(path.join(copy.path, "work.txt"), "branch work\n");
      git(copy.path, "add", "work.txt");
      git(copy.path, "commit", "-q", "-m", "branch work");
      const newUp = forkBareUpstream(oldUp.bare, "new");
      return { ws, copy, newUp, repo: ws.repoDir(PROJECT_ID) };
    };

    // 1. pushForReview pushes to the new upstream, not the old one.
    {
      const { ws, newUp, repo } = await setupJob();
      const pushed = await ws.pushForReview({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: newUp.bare }, "main");
      expect(pushed.status).toBe("pushed");
      expect(git(newUp.bare, "rev-parse", `refs/heads/bossman/${TICKET_ID}`)).toBe(pushed.status === "pushed" ? pushed.commit : "");
      expect(() => git(oldUp.bare, "rev-parse", "--verify", `refs/heads/bossman/${TICKET_ID}`)).toThrow();
      expect(git(repo, "config", "--get-all", "remote.origin.url")).toBe(newUp.bare);
    }

    // 2. merge phase prepare + finish + publish/unpublish use the new upstream.
    {
      const { ws, newUp, repo } = await setupJob();
      const prep = await ws.merge({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: newUp.bare }, "main", "Merge", {}, { phase: "prepare" });
      expect(prep.status).toBe("prepared");
      if (prep.status !== "prepared") throw new Error("expected prepared");
      expect(prep.targetSha).toBe(newUp.tip);
      expect(git(repo, "config", "--get-all", "remote.origin.url")).toBe(newUp.bare);

      // Switch again before finish and confirm finish picks up the third upstream.
      const thirdUp = forkBareUpstream(newUp.bare, "third", "THIRD.txt", "third\n");
      const fin = await ws.merge({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: thirdUp.bare }, "main", "Merge", {}, { phase: "finish", commit: prep.commit, tree: prep.tree });
      expect(fin.status).toBe("main_moved");
      expect(git(repo, "config", "--get-all", "remote.origin.url")).toBe(thirdUp.bare);
      expect(git(repo, "rev-parse", "refs/remotes/origin/main")).toBe(thirdUp.tip);
    }

    // 3. ciPublish (publish + unpublish) pushes to the new upstream when switched right before publish.
    {
      const ws = new Workspaces(tempDir("bm-ws-"));
      const oldWithWf = makeBareUpstream("old-wf");
      const copy = await ws.ensure({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: oldWithWf.bare, baseRef: "main" });
      mkdirSync(path.join(copy.path, ".github", "workflows"), { recursive: true });
      writeFileSync(path.join(copy.path, ".github", "workflows", "ci.yml"), "name: ci\n");
      git(copy.path, "add", ".");
      git(copy.path, "commit", "-q", "-m", "add workflow");
      const prep = await ws.merge({ projectId: PROJECT_ID, ticketId: TICKET_ID }, "main", "Merge", {}, { phase: "prepare" });
      expect(prep.status).toBe("prepared");
      if (prep.status !== "prepared") throw new Error("expected prepared");
      const newWithWf = forkBareUpstream(oldWithWf.bare, "new-wf");
      const pub = await ws.merge({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: newWithWf.bare }, "main", "Merge", {}, { phase: "publish", commit: prep.commit });
      expect(pub.status).toBe("published");
      if (pub.status !== "published") throw new Error("expected published");
      expect(git(newWithWf.bare, "rev-parse", `refs/heads/${pub.branch}`)).toBe(prep.commit);
      expect(() => git(oldWithWf.bare, "rev-parse", "--verify", `refs/heads/${pub.branch}`)).toThrow();
      expect(git(ws.repoDir(PROJECT_ID), "config", "--get-all", "remote.origin.url")).toBe(newWithWf.bare);

      const unpub = await ws.merge({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: newWithWf.bare }, "main", "Merge", {}, { phase: "unpublish" });
      expect(unpub.status).toBe("unpublished");
      expect(() => git(newWithWf.bare, "rev-parse", "--verify", `refs/heads/${pub.branch}`)).toThrow();
    }

    // 4. mainLog fetches from the new upstream.
    {
      const { ws, newUp, repo } = await setupJob();
      const log = await ws.mainLog(PROJECT_ID, "main", 5, [], {}, newUp.bare);
      expect(log.commits[0]?.sha).toBe(newUp.tip);
      expect(git(repo, "config", "--get-all", "remote.origin.url")).toBe(newUp.bare);
    }

    // 5. diff fetches origin/<baseRef> from the new upstream.
    {
      const { ws, newUp, repo } = await setupJob();
      const d = await ws.diff({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: newUp.bare }, undefined, "main");
      expect(d.staleBase).toBeUndefined();
      expect(git(repo, "rev-parse", "refs/remotes/origin/main")).toBe(newUp.tip);
      expect(git(repo, "config", "--get-all", "remote.origin.url")).toBe(newUp.bare);
    }

    // 6. branchState fetches from the new upstream.
    {
      const { ws, newUp, repo } = await setupJob();
      const st = await ws.branchState({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: newUp.bare }, "main");
      expect(st.staleBase).toBeUndefined();
      expect(git(repo, "rev-parse", "refs/remotes/origin/main")).toBe(newUp.tip);
      expect(git(repo, "config", "--get-all", "remote.origin.url")).toBe(newUp.bare);
    }

    // 7. clash detects a clash introduced only on the new upstream.
    {
      const { ws, copy, repo } = await setupJob();
      const clashingUp = forkBareUpstream(oldUp.bare, "clash", "work.txt", "upstream conflict\n");
      // Make sure work.txt is on the ticket copy (already committed in setupJob).
      expect(existsSync(path.join(copy.path, "work.txt"))).toBe(true);
      const clash = await ws.clash({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: clashingUp.bare }, "main");
      expect(clash.clashes).toBe(true);
      expect(clash.files).toContain("work.txt");
      expect(git(repo, "config", "--get-all", "remote.origin.url")).toBe(clashingUp.bare);
    }

    // 8. trialMerge invalidates the fresh-fetch cache when the address changes and fetches the new upstream.
    {
      const { ws, repo } = await setupJob();
      const clashingUp = forkBareUpstream(oldUp.bare, "trial", "work.txt", "trial conflict\n");
      const r = await ws.trialMerge(PROJECT_ID, "main", [{ ticketId: TICKET_ID, ahead: [] }], true, {}, clashingUp.bare);
      expect(r.fetched).toBe(true);
      expect(r.items[0]?.mainClash).toContain("work.txt");
      expect(git(repo, "config", "--get-all", "remote.origin.url")).toBe(clashingUp.bare);
    }

    // 9. mergeLineConflicts, carried, signoffCovers, migrations, adoptMerge all fetch from the new upstream.
    {
      // One new upstream serves all five read-only lookups, so each case doesn't fork its own (squeeze speed).
      const kindsUp = forkBareUpstream(oldUp.bare, "kinds");
      for (const kind of ["mergeLine", "carried", "covers", "migrations", "adoptMerge"] as const) {
        const ws = new Workspaces(tempDir("bm-ws-"));
        const copy = await ws.ensure({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: oldUp.bare, baseRef: "main" });
        writeFileSync(path.join(copy.path, "work.txt"), "branch work\n");
        git(copy.path, "add", "work.txt");
        git(copy.path, "commit", "-q", "-m", "branch work");
        const repo = ws.repoDir(PROJECT_ID);
        const head = git(copy.path, "rev-parse", "HEAD");
        if (kind === "mergeLine") {
          await ws.mergeLineConflicts({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: kindsUp.bare }, "main", [{ ticketId: TICKET_B_ID, branch: `bossman/${TICKET_B_ID}` }]);
        } else if (kind === "carried") {
          await ws.carried({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: kindsUp.bare }, "main", [{ ticketId: TICKET_B_ID, branch: `bossman/${TICKET_B_ID}` }]);
        } else if (kind === "covers") {
          await ws.signoffCovers({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: kindsUp.bare }, "main", head);
        } else if (kind === "migrations") {
          await ws.migrations({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: kindsUp.bare }, "main", []);
        } else if (kind === "adoptMerge") {
          await ws.adoptMerge({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: kindsUp.bare }, "main");
        }
        expect(git(repo, "rev-parse", "refs/remotes/origin/main")).toBe(kindsUp.tip);
        expect(git(repo, "config", "--get-all", "remote.origin.url")).toBe(kindsUp.bare);
      }
    }

    // 10. secretScan fetches from the new upstream before scanning.
    {
      const scannerDir = tempDir("bm-scanner-");
      const scanner = path.join(scannerDir, "scan.mjs");
      writeFileSync(
        scanner,
        'const sha = process.argv[process.argv.indexOf("--tree") + 1]; console.log(JSON.stringify({ commit: sha, files: 1, skipped: [], findings: [] }));\n',
      );
      const ws = new Workspaces(tempDir("bm-ws-"), { ...process.env, BOSSMAN_SCAN_SCRIPT: scanner });
      await ws.ensure({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: oldUp.bare, baseRef: "main" });
      const newUp = forkBareUpstream(oldUp.bare, "scan");
      const scan = await ws.secretScan(PROJECT_ID, "main", {}, newUp.bare);
      expect(scan.scanned).toBe(newUp.tip);
      expect(git(ws.repoDir(PROJECT_ID), "config", "--get-all", "remote.origin.url")).toBe(newUp.bare);
    }
  }, 120_000);

  // BOS-5053: kept out of the multi-job suite above so its own setup stays fast under the default test timeout.
  it("landed takes up a changed repo address even after a failed fetch cached for the old one", async () => {
    const oldUp = makeBareUpstream("old-landed");
    const ws = new Workspaces(tempDir("bm-ws-"));
    const copy = await ws.ensure({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: oldUp.bare, baseRef: "main" });
    writeFileSync(path.join(copy.path, "work.txt"), "branch work\n");
    git(copy.path, "add", "work.txt");
    git(copy.path, "commit", "-q", "-m", "branch work");
    const head = git(copy.path, "rev-parse", "HEAD");
    const newUp = forkBareUpstream(oldUp.bare, "landed");
    renameSync(oldUp.bare, `${oldUp.bare}.gone`);
    const internals = ws as unknown as { lastFetchOkAt: Map<string, number>; landedFetchFailed: Map<string, unknown> };
    internals.lastFetchOkAt.clear();
    internals.landedFetchFailed.clear();
    const failed = await ws.landed({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: oldUp.bare }, "main");
    expect(failed.inDefaultBranch).toBe(false);
    expect(failed.staleBase).toMatch(/fetching origin/);
    expect(failed.staleScope).toBe("project");

    const out = await ws.landed({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: newUp.bare }, "main");
    expect(out.head).toBe(head);
    expect(out.staleBase).toBeUndefined();
    expect(out.inDefaultBranch).toBe(false);
    expect(git(ws.repoDir(PROJECT_ID), "rev-parse", "refs/remotes/origin/main")).toBe(newUp.tip);
    expect(git(ws.repoDir(PROJECT_ID), "config", "--get-all", "remote.origin.url")).toBe(newUp.bare);
  });

  it("self-heals a pre-fix shared repo whose .url already matches but remote.origin.url still holds the old address", async () => {
    const oldUp = makeBareUpstream("old");
    const ws = new Workspaces(tempDir("bm-ws-"));
    await ws.ensure({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: oldUp.bare, baseRef: "main" });
    const newUp = forkBareUpstream(oldUp.bare, "new");
    const repo = ws.repoDir(PROJECT_ID);

    // Simulate pre-fix state: .url was updated to newUp.bare, but config remote.origin.url stayed on oldUp.bare.
    writeFileSync(repo.replace(/\.git$/, ".url"), newUp.bare);
    expect(git(repo, "config", "--get-all", "remote.origin.url")).toBe(oldUp.bare);

    // A fresh Workspaces instance (e.g. after runner update) runs a job carrying newUp.bare.
    const restarted = new Workspaces(ws.root);
    await restarted.mainLog(PROJECT_ID, "main", 5, [], {}, newUp.bare);
    expect(git(repo, "config", "--get-all", "remote.origin.url")).toBe(newUp.bare);
  });

  it("updates an existing ticket copy and review copy so git fetch origin goes through the origin view, not the old address", async () => {
    const oldUp = makeBareUpstream("old");
    const ws = new Workspaces(tempDir("bm-ws-"));
    const spec = { projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: oldUp.bare, baseRef: "main" };
    const copy = await ws.ensure(spec);
    writeFileSync(path.join(copy.path, "work.txt"), "v1\n");
    git(copy.path, "add", "work.txt");
    git(copy.path, "commit", "-q", "-m", "v1");
    const review = await ws.ensureReview({ ...spec, review: true });

    // Both copies start pointing at the old address.
    expect(git(copy.path, "config", "--get", "remote.origin.url")).toBe(oldUp.bare);
    expect(git(review.path, "config", "--get", "remote.origin.url")).toBe(oldUp.bare);

    // Project moves to a new address.
    const newUp = forkBareUpstream(oldUp.bare, "new");
    // Remove the old upstream completely so any fetch to it would fail loudly.
    renameSync(oldUp.bare, `${oldUp.bare}.gone`);

    // Next run on the existing ticket copy takes up the new address.
    const again = await ws.ensure({ ...spec, repoUrl: newUp.bare });
    expect(again.created).toBe(false);
    expect(git(copy.path, "config", "--get", "remote.origin.url")).toBe(newUp.bare);
    expect(git(ws.repoDir(PROJECT_ID), "config", "--get-all", "remote.origin.url")).toBe(newUp.bare);

    // Now move the new upstream out of reach too, and roll the copy's origin/main back:
    // ONLY the origin view (via copyGitConfig insteadOf) can satisfy `git fetch origin`.
    const oldMain = git(oldUp.work, "rev-parse", "HEAD");
    renameSync(newUp.bare, `${newUp.bare}.gone`);
    git(copy.path, "update-ref", "refs/remotes/origin/main", oldMain);

    const fetched = sessionGit(ws, copy.path, "fetch", "origin");
    expect(fetched.code).toBe(0);
    expect(git(copy.path, "rev-parse", "refs/remotes/origin/main")).toBe(newUp.tip);

    // Pushes from the copy still go to NO_PUSH_URL.
    const pushed = sessionGit(ws, copy.path, "push", "origin", "HEAD:refs/heads/main");
    expect(pushed.code).not.toBe(0);
    expect(pushed.out).toContain(NO_PUSH_URL);

    // Bring newUp back briefly for ensureReview, then move it away and verify the existing review copy too.
    renameSync(`${newUp.bare}.gone`, newUp.bare);
    await ws.ensureReview({ ...spec, repoUrl: newUp.bare, review: true });
    expect(git(review.path, "config", "--get", "remote.origin.url")).toBe(newUp.bare);
    renameSync(newUp.bare, `${newUp.bare}.gone`);
    git(review.path, "update-ref", "refs/remotes/origin/main", oldMain);
    const reviewFetched = sessionGit(ws, review.path, "fetch", "origin");
    expect(reviewFetched.code).toBe(0);
    expect(git(review.path, "rev-parse", "refs/remotes/origin/main")).toBe(newUp.tip);
  });

  it("never writes an address carrying a credential into a ticket copy's git config", async () => {
    const oldUp = makeBareUpstream("old");
    const ws = new Workspaces(tempDir("bm-ws-"));
    const spec = { projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: oldUp.bare, baseRef: "main" };
    const copy = await ws.ensure(spec);
    // Joined so the secrets scanner does not mistake the test fixture for a real embedded credential.
    const credUrl = ["http://user", "abc@127.0.0.1:1/org/repo.git"].join(":");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    ws.runStartFetchTimeoutMs = 500;
    await ws.ensure({ ...spec, repoUrl: credUrl });
    expect(readFileSync(path.join(copy.path, ".git", "config"), "utf8")).not.toContain("user:abc");
    expect(ws.copyGitConfig(PROJECT_ID)).toEqual([]);
  });

  it.skipIf(sandboxSelfTest().level === "unavailable")("updates an existing ticket copy's origin through fenced git too", async () => {
    const oldUp = makeBareUpstream("old");
    const ws = new Workspaces(tempDir("bm-ws-"));
    ws.fenceCloneGit = true;
    const spec = { projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: oldUp.bare, baseRef: "main" };
    const copy = await ws.ensure(spec);
    const newUp = forkBareUpstream(oldUp.bare, "new");
    renameSync(oldUp.bare, `${oldUp.bare}.gone`);
    await ws.ensure({ ...spec, repoUrl: newUp.bare });
    expect(git(copy.path, "config", "--get", "remote.origin.url")).toBe(newUp.bare);
    renameSync(newUp.bare, `${newUp.bare}.gone`);
    const oldMain = git(oldUp.work, "rev-parse", "HEAD");
    git(copy.path, "update-ref", "refs/remotes/origin/main", oldMain);
    const fetched = sessionGit(ws, copy.path, "fetch", "origin");
    expect(fetched.code).toBe(0);
    expect(git(copy.path, "rev-parse", "refs/remotes/origin/main")).toBe(newUp.tip);
  });

  it("routes workspace.merge repoUrl through SessionManager.handle without a run in between", async () => {
    const oldUp = makeBareUpstream("old");
    const ws = new Workspaces(tempDir("bm-ws-"));
    const copy = await ws.ensure({ projectId: PROJECT_ID, ticketId: TICKET_ID, repoUrl: oldUp.bare, baseRef: "main" });
    writeFileSync(path.join(copy.path, "via-sm.txt"), "hello\n");
    git(copy.path, "add", "via-sm.txt");
    git(copy.path, "commit", "-q", "-m", "via session manager");

    const newUp = forkBareUpstream(oldUp.bare, "new");
    const replies: Array<{ id: string; res: { ok: true; data: unknown } | { ok: false; error: string } }> = [];
    const sm = new SessionManager({
      mcpUrl: "http://127.0.0.1:1/mcp",
      emit: () => {},
      resolveEnv: async () => ({}),
      workspaces: ws,
      reply: (id, res) => replies.push({ id, res }),
    });
    const cmd: RunnerCommand = {
      type: "workspace.merge",
      requestId: "req-1",
      projectId: PROJECT_ID,
      ticketId: TICKET_ID,
      repoUrl: newUp.bare,
      target: "main",
      message: "Merge via SessionManager",
    };
    sm.handle(cmd);
    const deadline = Date.now() + 10_000;
    while (!replies.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(replies).toHaveLength(1);
    expect(replies[0]!.res.ok).toBe(true);
    expect(git(newUp.bare, "show", "main:via-sm.txt")).toBe("hello");
    expect(git(ws.repoDir(PROJECT_ID), "config", "--get-all", "remote.origin.url")).toBe(newUp.bare);
  });
});
