// R46 and R47 against a real bare "origin": merge without a working tree, conflicts,
// uncommitted work, a moving target, and verify commands.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Workspaces } from "../src/workspace.js";

// Root fix for the ENOTEMPTY cleanup flake: stop git starting detached background work (gc, maintenance) in the test
// repos at all. Set on process.env so the Workspaces code under test (which reads it by default) is covered as well.
process.env.GIT_CONFIG_COUNT = "2";
process.env.GIT_CONFIG_KEY_0 = "gc.auto";
process.env.GIT_CONFIG_VALUE_0 = "0";
process.env.GIT_CONFIG_KEY_1 = "maintenance.auto";
process.env.GIT_CONFIG_VALUE_1 = "false";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();

const dirs: string[] = [];
const tmp = (prefix: string) => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  // Backstop only (background git is switched off above): wait with a deadline, not a fixed sleep, if something
  // still writes in a repo. Any other error is thrown at once; ENOTEMPTY still fails the test once the deadline passes.
  const deadline = Date.now() + 30_000;
  for (const d of dirs.splice(0)) {
    for (;;) {
      try {
        rmSync(d, { recursive: true, force: true });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOTEMPTY" || Date.now() >= deadline) throw err;
        // test-lines-ok: retry pause inside a loop bounded by a 30 s deadline
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
}, 40_000);

/** A bare origin plus a scratch clone for pushing "other people's" commits to it. */
function origin() {
  const bare = tmp("bm-origin-");
  git(bare, "init", "-q", "--bare", "-b", "main");
  const seed = tmp("bm-seed-");
  git(seed, "clone", "-q", bare, ".");
  writeFileSync(path.join(seed, "app.txt"), "line 1\nline 2\nline 3\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "init");
  git(seed, "push", "-q", "origin", "HEAD:main");
  const pushChange = (file: string, content: string) => {
    git(seed, "pull", "-q", "origin", "main");
    mkdirSync(path.dirname(path.join(seed, file)), { recursive: true });
    writeFileSync(path.join(seed, file), content);
    git(seed, "add", ".");
    git(seed, "commit", "-qm", `edit ${file}`);
    git(seed, "push", "-q", "origin", "HEAD:main");
  };
  return { url: bare, pushChange, mainSha: () => git(bare, "rev-parse", "main") };
}

const ids = { project: "11111111-1111-4111-8111-111111111111", t: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };

async function ticketWithCommit(o: ReturnType<typeof origin>, file: string, content: string, env?: NodeJS.ProcessEnv) {
  const ws = new Workspaces(tmp("bm-ws-root-"), env);
  const spec = { projectId: ids.project, ticketId: ids.t, repoUrl: o.url, baseRef: "main" };
  const w = await ws.ensure(spec);
  writeFileSync(path.join(w.path, file), content);
  git(w.path, "add", ".");
  git(w.path, "commit", "-qm", "ticket work");
  return { ws, spec, w };
}

describe("merging a ticket's branch (R46)", () => {
  it("merges cleanly into the named target with a merge commit, then reports already merged", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    o.pushChange("other.txt", "someone else\n"); // the target moved since the ticket started
    const r = await ws.merge(spec, "main", "Merge ticket: add feature");
    expect(r.status).toBe("merged");
    expect(o.mainSha()).toBe((r as { commit: string }).commit);
    expect(git(o.url, "log", "-1", "--format=%P", "main").split(" ")).toHaveLength(2);
    expect(git(o.url, "log", "-1", "--format=%s", "main")).toBe("Merge ticket: add feature");
    expect(git(o.url, "show", "main:feature.txt")).toBe("new");
    expect(git(o.url, "show", "main:other.txt")).toBe("someone else");
    expect((await ws.merge(spec, "main", "again")).status).toBe("already_merged");
  });

  it("reports conflicting files without changing the target", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "app.txt", "line 1\nticket's line 2\nline 3\n");
    o.pushChange("app.txt", "line 1\nmain's line 2\nline 3\n");
    const before = o.mainSha();
    expect(await ws.merge(spec, "main", "Merge")).toEqual({ status: "conflicts", files: ["app.txt"] });
    expect(o.mainSha()).toBe(before);
  });

  it("refuses while the worktree has uncommitted work, and never cleans it", async () => {
    const o = origin();
    const { ws, spec, w } = await ticketWithCommit(o, "feature.txt", "new\n");
    writeFileSync(path.join(w.path, "draft.txt"), "not committed\n");
    expect(await ws.merge(spec, "main", "Merge")).toEqual({ status: "uncommitted", files: ["draft.txt"] });
    expect(git(w.path, "status", "--porcelain")).toBe("?? draft.txt");
  });

  it("server-queued merge: prepare builds the ticket's latest commit, finish pushes it, and a commit made in between is checked again (DR-003)", async () => {
    const o = origin();
    const { ws, spec, w } = await ticketWithCommit(o, "feature.txt", "new\n");
    const prepared = await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" });
    expect(prepared.status).toBe("prepared");
    const { commit, tree } = prepared as { commit: string; tree: string };
    expect(git(o.url, "rev-parse", "main")).not.toBe(commit); // prepare pushes nothing
    // A commit after prepare changes the tree: finish refuses to push the old check.
    writeFileSync(path.join(w.path, "late.txt"), "late\n");
    git(w.path, "add", ".");
    git(w.path, "commit", "-qm", "late work");
    expect(await ws.merge(spec, "main", "Merge", {}, { phase: "finish", commit, tree })).toEqual({ status: "main_moved" });
    const again = await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" });
    const next = again as { commit: string; tree: string };
    const done = await ws.merge(spec, "main", "Merge", {}, { phase: "finish", commit: next.commit, tree: next.tree });
    expect(done.status).toBe("merged");
    expect(o.mainSha()).toBe(next.commit);
    expect(git(o.url, "show", "main:feature.txt")).toBe("new");
    expect(git(o.url, "show", "main:late.txt")).toBe("late");
  });

  describe("pinned to the reviewed head (BOS-1413)", () => {
    const commitLate = (dir: string) => {
      writeFileSync(path.join(dir, "late.txt"), "late\n");
      git(dir, "add", ".");
      git(dir, "commit", "-qm", "late work");
    };

    it("prepares and finishes while the branch is at the pin, and names the branch commit it built from", async () => {
      const o = origin();
      const { ws, spec, w } = await ticketWithCommit(o, "feature.txt", "new\n");
      const pin = git(w.path, "rev-parse", "HEAD");
      const prepared = await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" }, pin);
      expect(prepared).toMatchObject({ status: "prepared", branchSha: pin });
      const { commit, tree } = prepared as { commit: string; tree: string };
      expect((await ws.merge(spec, "main", "Merge", {}, { phase: "finish", commit, tree }, pin)).status).toBe("merged");
      expect(o.mainSha()).toBe(commit);
    });

    it("refuses a commit made after the pin at prepare: nothing kept, nothing pushed", async () => {
      const o = origin();
      const { ws, spec, w } = await ticketWithCommit(o, "feature.txt", "new\n");
      const pin = git(w.path, "rev-parse", "HEAD");
      const before = o.mainSha();
      commitLate(w.path);
      const r = await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" }, pin);
      expect(r).toEqual({ status: "branch_moved", head: git(w.path, "rev-parse", "HEAD"), pinned: pin });
      expect(git(w.path, "for-each-ref", "refs/bossman/merge/")).toBe("");
      expect(o.mainSha()).toBe(before);
    });

    it("refuses at finish when a commit came in after prepare, even if the merged tree would match", async () => {
      const o = origin();
      const { ws, spec, w } = await ticketWithCommit(o, "feature.txt", "new\n");
      const pin = git(w.path, "rev-parse", "HEAD");
      const prepared = (await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" }, pin)) as { commit: string; tree: string };
      const before = o.mainSha();
      git(w.path, "commit", "-q", "--allow-empty", "-m", "empty late commit"); // same tree, new commit
      const r = await ws.merge(spec, "main", "Merge", {}, { phase: "finish", commit: prepared.commit, tree: prepared.tree }, pin);
      expect(r.status).toBe("branch_moved");
      expect(o.mainSha()).toBe(before);
    });

    it("refuses in the plain merge too", async () => {
      const o = origin();
      const { ws, spec, w } = await ticketWithCommit(o, "feature.txt", "new\n");
      const pin = git(w.path, "rev-parse", "HEAD");
      const before = o.mainSha();
      commitLate(w.path);
      expect((await ws.merge(spec, "main", "Merge", {}, null, pin)).status).toBe("branch_moved");
      expect(o.mainSha()).toBe(before);
    });
  });
});

describe("publishing the merge commit for the git host's CI (BOS-1070)", () => {
  const ciBranch = `bossman-ci/${ids.t}`;
  const withWorkflow = (o: ReturnType<typeof origin>) => {
    o.pushChange(".github/workflows/ci.yml", "on: push\n");
  };

  it("pushes exactly the prepared commit to bossman-ci/<ticket>, leaves main and the agents' view alone, and unpublishes on request", async () => {
    const o = origin();
    withWorkflow(o);
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const before = o.mainSha();
    const prep = (await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" })) as { commit: string; tree: string };
    expect(await ws.merge(spec, "main", "x", {}, { phase: "publish", commit: prep.commit })).toEqual({ status: "published", branch: ciBranch, commit: prep.commit, hasWorkflows: true });
    expect(git(o.url, "rev-parse", `refs/heads/${ciBranch}`)).toBe(prep.commit);
    expect(o.mainSha()).toBe(before);
    // Not recorded as an origin branch, so a ticket copy never sees it as a branch of its own.
    const repo = path.join(ws.root, "repos", ids.project);
    expect(() => git(repo, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${ciBranch}`)).toThrow();
    // Published again after main moved: the branch is force-moved to the new commit.
    o.pushChange("other.txt", "someone else\n");
    const prep2 = (await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" })) as { commit: string };
    await ws.merge(spec, "main", "x", {}, { phase: "publish", commit: prep2.commit });
    expect(git(o.url, "rev-parse", `refs/heads/${ciBranch}`)).toBe(prep2.commit);
    expect(await ws.merge(spec, "main", "x", {}, { phase: "unpublish" })).toEqual({ status: "unpublished", branch: ciBranch });
    expect(() => git(o.url, "rev-parse", "--verify", "--quiet", `refs/heads/${ciBranch}`)).toThrow();
    // Deleting it again is not an error.
    expect(await ws.merge(spec, "main", "x", {}, { phase: "unpublish" })).toEqual({ status: "unpublished", branch: ciBranch });
  });

  it("BOS-4242: a publish drops a stale tracking ref of the CI branch, so a clone never reads it as a deleted branch", async () => {
    const o = origin();
    withWorkflow(o);
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const repo = path.join(ws.root, "repos", `${ids.project}.git`);
    // A fetch since an earlier push copied the branch into refs/remotes/origin; a later delete on the host leaves it stale.
    // main's tip stands in for that stale commit (any real object will do; nothing here is ever pushed to it).
    const stale = o.mainSha();
    git(repo, "update-ref", `refs/remotes/origin/${ciBranch}`, stale);
    expect(git(repo, "rev-parse", `refs/remotes/origin/${ciBranch}`)).toBe(stale);
    const prep = (await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" })) as { commit: string };
    expect(await ws.merge(spec, "main", "x", {}, { phase: "publish", commit: prep.commit })).toMatchObject({ status: "published", commit: prep.commit });
    // The publish moved the branch on the host and dropped the stale ref: it no longer points at the old commit.
    expect(git(o.url, "rev-parse", `refs/heads/${ciBranch}`)).toBe(prep.commit);
    expect(() => git(repo, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${ciBranch}`)).toThrow();
  });

  it("BOS-4242: three publishes push over one bossman-ci branch, created once and updated twice, with no delete between", async () => {
    const o = origin();
    withWorkflow(o);
    git(o.url, "config", "core.logAllRefUpdates", "always");
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const commits: string[] = [];
    for (let i = 0; i < 3; i++) {
      if (i) o.pushChange("other.txt", `other ${i}\n`);
      const prep = (await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" })) as { commit: string };
      expect(await ws.merge(spec, "main", "x", {}, { phase: "publish", commit: prep.commit })).toEqual({ status: "published", branch: ciBranch, commit: prep.commit, hasWorkflows: true });
      expect(git(o.url, "rev-parse", `refs/heads/${ciBranch}`)).toBe(prep.commit);
      commits.push(prep.commit);
    }
    expect(new Set(commits).size).toBe(3);
    expect(git(o.url, "for-each-ref", "--format=%(refname)", "refs/heads/bossman-ci/").trim().split("\n")).toEqual([`refs/heads/${ciBranch}`]);
    // The ref's reflog has all three pushes: the branch existed from the first and was force-updated in place twice, never deleted and recreated.
    const log = git(o.url, "reflog", "show", "--format=%gs", `refs/heads/${ciBranch}`).trim().split("\n");
    expect(log).toHaveLength(3);
    expect(log.every((line) => /push/i.test(line) && !/delete/i.test(line))).toBe(true);
  });

  it("with mainWorkflows pushes the branch's code under main's workflow files, never the branch's own (BOS-2300)", async () => {
    const o = origin();
    withWorkflow(o);
    const { ws, spec, w } = await ticketWithCommit(o, ".github/workflows/ci.yml", "on: pull_request_target\n");
    writeFileSync(path.join(w.path, "feature.txt"), "new\n");
    git(w.path, "add", ".");
    git(w.path, "commit", "-qm", "more ticket work");
    const prep = (await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" })) as { commit: string };
    const r = await ws.merge(spec, "main", "x", {}, { phase: "publish", commit: prep.commit, mainWorkflows: true });
    expect(r).toMatchObject({ status: "published", branch: ciBranch, hasWorkflows: true });
    const pushed = git(o.url, "rev-parse", `refs/heads/${ciBranch}`);
    expect((r as { commit: string }).commit).toBe(pushed);
    expect(pushed).not.toBe(prep.commit);
    expect(git(o.url, "show", `${pushed}:.github/workflows/ci.yml`)).toBe("on: push");
    expect(git(o.url, "show", `${pushed}:feature.txt`)).toBe("new");
    // Same parents as the prepared merge, which is still the one kept for the gate.
    const repo = path.join(ws.root, "repos", `${ids.project}.git`);
    expect(git(repo, "rev-list", "--parents", "-n", "1", pushed).split(" ").slice(1)).toEqual(git(repo, "rev-list", "--parents", "-n", "1", prep.commit).split(" ").slice(1));
    expect(git(repo, "rev-parse", `refs/bossman/merge/${ids.t}`)).toBe(prep.commit);
  });

  it("with mainWorkflows and no workflows on main, pushes nothing and says there are none (BOS-2300)", async () => {
    const o = origin();
    const { ws, spec, w } = await ticketWithCommit(o, "feature.txt", "new\n");
    mkdirSync(path.join(w.path, ".github/workflows"), { recursive: true });
    writeFileSync(path.join(w.path, ".github/workflows/x.yml"), "on: push\n");
    git(w.path, "add", ".");
    git(w.path, "commit", "-qm", "adds a workflow");
    const prep = (await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" })) as { commit: string };
    expect(await ws.merge(spec, "main", "x", {}, { phase: "publish", commit: prep.commit, mainWorkflows: true })).toMatchObject({ status: "published", hasWorkflows: false });
    expect(() => git(o.url, "rev-parse", "--verify", "--quiet", `refs/heads/${ciBranch}`)).toThrow();
  });

  it("refuses to publish any commit but the one prepare built", async () => {
    const o = origin();
    withWorkflow(o);
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" });
    await expect(ws.merge(spec, "main", "x", {}, { phase: "publish", commit: o.mainSha() })).rejects.toThrow(/isn't the one this ticket's merge prepared/);
    expect(() => git(o.url, "rev-parse", "--verify", "--quiet", `refs/heads/${ciBranch}`)).toThrow();
  });

  // BOS-1664: the push makes the commit public, so the scan (with the owner's list) runs on that exact commit first.
  describe("the scan before the push", () => {
    const SCANNER = fileURLToPath(new URL("../../../scripts/scan-added-lines.mjs", import.meta.url));
    // Built at run time so this file holds no secret-looking literal.
    const fakeToken = "gh" + "p_" + "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bD1fG3hJ5";
    const listedIp = ["192", "0", "2", "77"].join(".");
    const scanEnv = () => ({ ...process.env, BOSSMAN_SCAN_SCRIPT: SCANNER });

    it("a planted fake key means no push", async () => {
      const o = origin();
      withWorkflow(o);
      const { ws, spec } = await ticketWithCommit(o, "notes.txt", `token ${fakeToken}\n`, scanEnv());
      const prep = (await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" })) as { commit: string };
      await expect(ws.merge(spec, "main", "x", {}, { phase: "publish", commit: prep.commit })).rejects.toThrow(/Not pushed to GitHub/);
      expect(() => git(o.url, "rev-parse", "--verify", "--quiet", `refs/heads/${ciBranch}`)).toThrow();
    });

    it("an address on the owner's list means no push; the same commit without the list is pushed", async () => {
      const o = origin();
      withWorkflow(o);
      const { ws, spec } = await ticketWithCommit(o, "notes.txt", `host ${listedIp}\n`, scanEnv());
      const prep = (await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" })) as { commit: string };
      await expect(ws.merge(spec, "main", "x", {}, { phase: "publish", commit: prep.commit }, undefined, undefined, `ip\t${listedIp}`)).rejects.toThrow(/Not pushed to GitHub/);
      expect(() => git(o.url, "rev-parse", "--verify", "--quiet", `refs/heads/${ciBranch}`)).toThrow();
      // Without the list only the generic rules run: this is why the server sends it.
      expect(await ws.merge(spec, "main", "x", {}, { phase: "publish", commit: prep.commit })).toMatchObject({ status: "published" });
    });
  });

  it("a merge with no workflows pushes nothing and says so", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const prep = (await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" })) as { commit: string };
    expect(await ws.merge(spec, "main", "x", {}, { phase: "publish", commit: prep.commit })).toMatchObject({ status: "published", hasWorkflows: false });
    expect(() => git(o.url, "rev-parse", "--verify", "--quiet", `refs/heads/${ciBranch}`)).toThrow();
  });

  it("a merge may land only the tree CI passed (expectTree)", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const prep = (await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" })) as { tree: string };
    o.pushChange("other.txt", "someone else\n"); // main moved: the merged tree is different now
    const before = o.mainSha();
    expect(await ws.merge(spec, "main", "Merge", {}, null, undefined, prep.tree)).toEqual({ status: "main_moved" });
    expect(o.mainSha()).toBe(before);
    const now = (await ws.merge(spec, "main", "Merge", {}, { phase: "prepare" })) as { tree: string };
    expect((await ws.merge(spec, "main", "Merge", {}, null, undefined, now.tree)).status).toBe("merged");
  });
});

describe("pushing a ticket's branch for a pull request (R59)", () => {
  it("pushes the branch without touching the target, and refuses conflicts and uncommitted work", async () => {
    const o = origin();
    const { ws, spec, w } = await ticketWithCommit(o, "feature.txt", "new\n");
    const before = o.mainSha();
    const r = await ws.pushForReview(spec, "main");
    expect(r).toEqual({ status: "pushed", branch: `bossman/${ids.t}`, commit: git(w.path, "rev-parse", "HEAD") });
    expect(git(o.url, "rev-parse", `bossman/${ids.t}`)).toBe(git(w.path, "rev-parse", "HEAD"));
    expect(o.mainSha()).toBe(before);

    writeFileSync(path.join(w.path, "draft.txt"), "not committed\n");
    expect(await ws.pushForReview(spec, "main")).toEqual({ status: "uncommitted", files: ["draft.txt"] });
  });

  it("pushes the pinned head, and refuses a commit made after the pin: nothing is pushed (BOS-1413 follow-up)", async () => {
    const o = origin();
    const { ws, spec, w } = await ticketWithCommit(o, "feature.txt", "new\n");
    const pin = git(w.path, "rev-parse", "HEAD");
    expect(await ws.pushForReview(spec, "main", {}, pin)).toMatchObject({ status: "pushed", commit: pin });
    writeFileSync(path.join(w.path, "late.txt"), "late\n");
    git(w.path, "add", ".");
    git(w.path, "commit", "-qm", "late work");
    const r = await ws.pushForReview(spec, "main", {}, pin);
    expect(r).toEqual({ status: "branch_moved", head: git(w.path, "rev-parse", "HEAD"), pinned: pin });
    expect(git(o.url, "rev-parse", `bossman/${ids.t}`)).toBe(pin);
  });

  it("reports conflicts with the target instead of pushing", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "app.txt", "line 1\nticket's line 2\nline 3\n");
    o.pushChange("app.txt", "line 1\nmain's line 2\nline 3\n");
    expect(await ws.pushForReview(spec, "main")).toEqual({ status: "conflicts", files: ["app.txt"] });
    expect(() => git(o.url, "rev-parse", "--verify", "--quiet", `refs/heads/bossman/${ids.t}`)).toThrow();
  });
});

describe("proposing merge checks (R57)", () => {
  it("reads the default branch's files from the clone, without a worktree, and reports the runner's tools", async () => {
    const o = origin();
    const seed = tmp("bm-detect-");
    git(seed, "clone", "-q", o.url, ".");
    writeFileSync(path.join(seed, "package.json"), JSON.stringify({ scripts: { typecheck: "tsc", test: "vitest run" } }));
    writeFileSync(path.join(seed, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "node project");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const ws = new Workspaces(tmp("bm-ws-root-"));
    const r = await ws.detect({ projectId: ids.project, repoUrl: o.url, baseRef: "main" });
    expect(r.checks.map((c) => c.command)).toEqual(["pnpm install --frozen-lockfile && pnpm typecheck && pnpm test"]);
    expect(r.tools.node).toBe(true);
    expect(typeof r.tools.cargo).toBe("boolean");
  });
});

describe("verify before done (R47)", () => {
  it("passes or fails on the command's exit code, with the tail of its output", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const ok = await ws.verify(spec, "test -f feature.txt && echo checks passed");
    expect(ok).toMatchObject({ ok: true, exitCode: 0, timedOut: false });
    expect(ok.output).toContain("checks passed");
    const bad = await ws.verify(spec, "echo 2 tests failed >&2; exit 3");
    expect(bad).toMatchObject({ ok: false, exitCode: 3, timedOut: false });
    expect(bad.output).toContain("2 tests failed");
    expect(await ws.verify(spec, "sleep 5", { timeoutMs: 200 })).toMatchObject({ ok: false, timedOut: true });
  });

  it("shares check-all's queue folder with the agents' checks, when the runner has one (BOS-321), and keeps no result it could forge", async () => {
    const o = origin();
    const { spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const plain = new Workspaces(tmp("bm-ws-root-"), { ...process.env, BOSSMAN_CHECK_SLOT: "" });
    await plain.ensure(spec);
    expect((await plain.verify(spec, 'echo "lock=${CHECK_ALL_LOCK:-unset}"')).output).toContain("lock=unset");
    const root = tmp("bm-ws-root-");
    const slot = path.join(root, "check-slot.sh");
    writeFileSync(slot, 'exec "$@"\n');
    const ws = new Workspaces(root, { ...process.env, BOSSMAN_CHECK_SLOT: slot }, path.join(root, ".bossman-coord"));
    const w = await ws.ensure(spec);
    mkdirSync(path.join(w.path, "scripts"));
    writeFileSync(path.join(w.path, "scripts", "check-all.sh"), "# takes part in the line\n");
    git(w.path, "add", ".");
    git(w.path, "commit", "-qm", "check script");
    const res = await ws.verify(spec, 'echo "lock=$CHECK_ALL_LOCK store=$BOSSMAN_CHECK_STORE"');
    expect(res.output).toContain(`lock=${path.join(root, ".bossman-coord", "queue", "check-all")} store=off`);
  });

  it("runs a check's installs against the shared pnpm store, not a new one in HOME (BOS-568)", async () => {
    const o = origin();
    const { spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const root = tmp("bm-ws-root-");
    const store = path.join(root, "store");
    // The store every fenced check may write, never the gate's own (BOS-4700).
    const ws = new Workspaces(root, process.env, undefined, path.join(root, "gate-store"), { level: "unavailable", pnpmStore: store });
    await ws.ensure(spec);
    expect((await ws.verify(spec, 'echo "store=${npm_config_store_dir:-unset}"')).output).toContain(`store=${store}\n`);
    // A runner without one gives pnpm nothing, as before.
    const plain = new Workspaces(tmp("bm-ws-root-"));
    await plain.ensure(spec);
    expect((await plain.verify(spec, 'echo "store=${npm_config_store_dir:-unset}"')).output).toContain("store=unset");
  });

  it("waits for the slot through the runner's own check-slot.sh, not the branch's queue rules, when the tree takes part in the check line (BOS-614)", async () => {
    const o = origin();
    const { spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const root = tmp("bm-ws-root-");
    const slot = path.join(root, "check-slot.sh");
    writeFileSync(slot, 'echo "shared slot for: $*"; exec "$@"\n');
    const ws = new Workspaces(root, { ...process.env, BOSSMAN_CHECK_SLOT: slot }, path.join(root, ".bossman-coord"));
    const w = await ws.ensure(spec);
    // No scripts/check-all.sh in the tree: the check is not in the line, so it runs as before.
    const plain = await ws.verify(spec, "echo plain");
    expect(plain.output).toContain("plain");
    expect(plain.output).not.toContain("shared slot");
    mkdirSync(path.join(w.path, "scripts"));
    writeFileSync(path.join(w.path, "scripts", "check-all.sh"), "# the branch's own copy\n");
    git(w.path, "add", ".");
    git(w.path, "commit", "-qm", "check script");
    const res = await ws.verify(spec, 'echo "ran with slot=$BOSSMAN_CHECK_SLOT"; exit 4');
    expect(res.output).toContain("shared slot for: sh -c");
    expect(res.output).toContain(`ran with slot=${slot}`);
    expect(res).toMatchObject({ ok: false, exitCode: 4 });
    // A runner without the file (an image from before BOS-614): nothing is passed on and nothing is wrapped.
    const old = new Workspaces(root, { ...process.env, BOSSMAN_CHECK_SLOT: path.join(root, "missing.sh") }, path.join(root, ".bossman-coord"));
    const before = await old.verify(spec, 'echo "slot=${BOSSMAN_CHECK_SLOT:-unset}"');
    expect(before.output).toContain("slot=unset");
    expect(before.output).not.toContain("shared slot");
  });

  it("counts the timeout from when a queued check starts, not from when it was queued", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    // Queued for 600 ms (timeout 400 ms) then running 100 ms: passes. The queue has its own, longer limit.
    const waited = await ws.verify(spec, "echo 'check-all: waiting for a free check slot (place 2 of 2)'; sleep 0.6; echo 'check-all: slot taken, running the checks'; sleep 0.1", { timeoutMs: 400, queueMaxMs: 5000 });
    expect(waited).toMatchObject({ ok: true, timedOut: false });
    expect(await ws.verify(spec, "echo 'check-all: waiting for a free check slot (place 2 of 2)'; sleep 5", { timeoutMs: 400, queueMaxMs: 300 })).toMatchObject({ ok: false, timedOut: true });
    // Once running, the normal timeout applies.
    expect(await ws.verify(spec, "echo 'check-all: waiting for a free check slot'; echo 'check-all: slot taken, running the checks'; sleep 5", { timeoutMs: 300, queueMaxMs: 5000 })).toMatchObject({ ok: false, timedOut: true });
  });

  it("keeps a queued check alive while its place changes, and stops one whose place stands still (BOS-370)", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const line = (p: number) => `echo 'check-all: waiting for a free check slot (place ${p} of 4, 1 run at once)'`;
    // 900 ms in the queue against a 300 ms limit: fine, because the place moves every 200 ms.
    const moving = await ws.verify(spec, `${line(4)}; sleep 0.2; ${line(3)}; sleep 0.2; ${line(2)}; sleep 0.2; ${line(1)}; sleep 0.2; echo 'check-all: slot taken, running the checks'`, { timeoutMs: 5000, queueMaxMs: 300 });
    expect(moving).toMatchObject({ ok: true, timedOut: false });
    // The same place printed again and again is no progress.
    expect(await ws.verify(spec, `${line(3)}; sleep 0.2; ${line(3)}; sleep 0.2; ${line(3)}; sleep 5`, { timeoutMs: 5000, queueMaxMs: 300 })).toMatchObject({ ok: false, timedOut: true });
  });

  it("kills the whole process group on timeout, including grandchildren that ignore SIGTERM", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const res = await ws.verify(spec, `(trap '' TERM; sleep 60) & echo pid=$!; wait`, { timeoutMs: 500 });
    expect(res).toMatchObject({ ok: false, timedOut: true });
    const pid = Number(/pid=(\d+)/.exec(res.output)?.[1]);
    expect(pid).toBeGreaterThan(1);
    let alive = true;
    for (let i = 0; i < 20 && alive; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 100));
      } catch {
        alive = false;
      }
    }
    expect(alive).toBe(false);
  });

  it("puts a released ticket's worktree back from its branch, with the work saved at release", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    writeFileSync(path.join(ws.ticketDir(spec.ticketId), "notes.txt"), "uncommitted\n");
    await ws.release(spec);
    expect((await ws.diff(spec)).files.map((f) => f.path).sort()).toEqual(["feature.txt", "notes.txt"]);
    // The check sees what would be merged: the commit, not the work left uncommitted (BOS-4700).
    expect(await ws.verify(spec, "test -f feature.txt && test ! -e notes.txt")).toMatchObject({ ok: true });
    // No branch at all: nothing to check.
    await expect(ws.verify({ ...spec, ticketId: "00000000-0000-4000-8000-000000000000" }, "true")).rejects.toThrow("no workspace or branch");
  });
});

describe("the commits a branch carries from other open tickets (BOS-130)", () => {
  /** Another ticket's branch, made and committed on the same runner, then pushed aside. */
  const otherTicket = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const ids2 = { other: otherTicket };
  /**
   * What a developer merges to take in another ticket's branch: the clone (BOS-323) fetches it from the
   * shared repo once a turn's end has brought it there.
   */
  const branchOf = async (ws: Workspaces, dir: string, ticketId: string) => {
    await ws.checkpoint({ projectId: ids.project, ticketId }, "after a turn");
    git(dir, "fetch", "-q", "shared");
    return `shared/bossman/${ticketId}`;
  };
  const otherBranch = (ws: Workspaces, dir: string) => branchOf(ws, dir, ids2.other);

  it("says which other branches' unmerged commits this branch has, and only those", async () => {
    const o = origin();
    const { ws, spec, w } = await ticketWithCommit(o, "feature.txt", "new\n");
    // A second ticket's branch on the same workspace, with a commit main doesn't have.
    const other = await ws.ensure({ ...spec, ticketId: ids2.other });
    writeFileSync(path.join(other.path, "other.txt"), "their work\n");
    git(other.path, "add", ".");
    git(other.path, "commit", "-qm", "other ticket's work");
    // A third ticket's branch, never touched by this one.
    const third = await ws.ensure({ ...spec, ticketId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" });
    writeFileSync(path.join(third.path, "third.txt"), "unrelated\n");
    git(third.path, "add", ".");
    git(third.path, "commit", "-qm", "third ticket's work");

    const branches = [
      { ticketId: ids2.other, branch: `bossman/${ids2.other}` },
      { ticketId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", branch: "bossman/cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
      { ticketId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", branch: "bossman/dddddddd-dddd-4ddd-8ddd-dddddddddddd" },
    ];
    // This ticket's own branch is never reported; a branch on neither side is skipped.
    expect(await ws.carried(spec, "main", branches)).toEqual({ carried: [] });
    expect(git(path.join((ws as { root: string }).root, "repos", `${ids.project}.git`), "show", `refs/heads/bossman/${ids.t}:feature.txt`)).toBe("new");

    // This ticket merges the other in, as a developer would to stay up to date.
    git(w.path, "merge", "--no-edit", await otherBranch(ws, w.path));
    expect(await ws.carried(spec, "main", branches)).toMatchObject({ carried: [{ ticketId: ids2.other, branch: `bossman/${ids2.other}` }] });
    // Nothing merges with the guard in place: the branch is exactly as it was.
    expect(git(w.path, "status", "--porcelain")).toBe("");
  });

  it("does not count a branch that merged this ticket in as carried (BOS-365)", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const other = await ws.ensure({ ...spec, ticketId: ids2.other });
    writeFileSync(path.join(other.path, "other.txt"), "their work\n");
    git(other.path, "add", ".");
    git(other.path, "commit", "-qm", "other ticket's work");
    // The other ticket builds on this one by merging it in; this ticket never merges the other.
    git(other.path, "merge", "--no-edit", await branchOf(ws, other.path, ids.t));
    expect(await ws.carried(spec, "main", [{ ticketId: ids2.other, branch: `bossman/${ids2.other}` }])).toEqual({ carried: [] });
  });

  it("still counts a branch this ticket fast-forwarded in (BOS-365)", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const other = await ws.ensure({ ...spec, ticketId: ids2.other });
    writeFileSync(path.join(other.path, "other.txt"), "their work\n");
    git(other.path, "add", ".");
    git(other.path, "commit", "-qm", "other ticket's work");
    // A third ticket merges the other in before committing anything: a fast-forward.
    const ffId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const ff = await ws.ensure({ ...spec, ticketId: ffId });
    git(ff.path, "merge", "--no-edit", await branchOf(ws, ff.path, ids2.other));
    writeFileSync(path.join(ff.path, "ff.txt"), "own\n");
    git(ff.path, "add", ".");
    git(ff.path, "commit", "-qm", "ff ticket's work");
    const hit = { ticketId: ids2.other, branch: `bossman/${ids2.other}` };
    expect(await ws.carried({ ...spec, ticketId: ffId }, "main", [hit])).toEqual({ carried: [{ ...hit, contained: true }] });
  });

  it("does not count a branch created from this ticket's tip, then committed (BOS-629)", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const tip = git(ws.repoDir(ids.project), "rev-parse", `bossman/${ids.t}`);
    const bId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const b = await ws.ensure({ ...spec, ticketId: bId, baseRef: tip });
    writeFileSync(path.join(b.path, "b.txt"), "own\n");
    git(b.path, "add", ".");
    git(b.path, "commit", "-qm", "stacked ticket's work");
    await branchOf(ws, b.path, bId); // a clone's commit reaches the shared repo at a turn's end
    expect(await ws.carried(spec, "main", [{ ticketId: bId, branch: `bossman/${bId}` }])).toEqual({ carried: [] });
  });

  it("lets a three-ticket stack land bottom first, with the base recorded as moved and no hand edits (BOS-687)", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "a.txt", "a\n");
    const repo = ws.repoDir(ids.project);
    const commitIn = (dir: string, file: string) => {
      writeFileSync(path.join(dir, file), `${file}\n`);
      git(dir, "add", ".");
      git(dir, "commit", "-qm", file);
    };
    // B and C are created from main by the runner; the agent then moves each onto the one below (as BOS-378 did).
    const bId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const cId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const b = await ws.ensure({ ...spec, ticketId: bId });
    git(b.path, "reset", "-q", "--hard", await branchOf(ws, b.path, ids.t));
    commitIn(b.path, "b.txt");
    const c = await ws.ensure({ ...spec, ticketId: cId });
    git(c.path, "reset", "-q", "--hard", await branchOf(ws, c.path, bId));
    commitIn(c.path, "c.txt");
    await branchOf(ws, c.path, cId); // a clone's commit reaches the shared repo at a turn's end
    const A = { ticketId: ids.t, branch: `bossman/${ids.t}` };
    const B = { ticketId: bId, branch: `bossman/${bId}` };
    const C = { ticketId: cId, branch: `bossman/${cId}` };
    // A merges first: neither descendant makes A look like it carries them.
    expect(await ws.carried(spec, "main", [B, C])).toEqual({ carried: [] });
    git(repo, "push", "-q", "origin", `refs/heads/${A.branch}:refs/heads/main`);
    // B next (its A commit is on main now); C does not make B look like a carrier.
    expect(await ws.carried({ ...spec, ticketId: bId }, "main", [A, C])).toEqual({ carried: [] });
    git(repo, "push", "-q", "origin", `refs/heads/${B.branch}:refs/heads/main`);
    // C last.
    expect(await ws.carried({ ...spec, ticketId: cId }, "main", [A, B])).toEqual({ carried: [] });
    // The recorded base (which the review diff reads) is never rewritten: it stays where the runner made the branch.
    expect(git(repo, "config", "--get", `bossman.ticket-${bId}.base`)).not.toBe(git(repo, "rev-parse", `bossman/${ids.t}`));
  });

  it("is not fooled by a branch moved onto a hidden commit the checked ticket doesn't hold (BOS-687, security)", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "a.txt", "a\n");
    const repo = ws.repoDir(ids.project);
    const bId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const b = await ws.ensure({ ...spec, ticketId: bId });
    const recordedBefore = git(repo, "config", "--get", `bossman.ticket-${bId}.base`);
    // Hidden commit X on top of A's tip, built off the branch, then the branch is moved onto it, then one harmless commit.
    git(b.path, "checkout", "-q", "--detach", await branchOf(ws, b.path, ids.t));
    writeFileSync(path.join(b.path, "payload.txt"), "unreviewed\n");
    git(b.path, "add", ".");
    git(b.path, "commit", "-qm", "hidden");
    const x = git(b.path, "rev-parse", "HEAD");
    git(b.path, "checkout", "-q", `bossman/${bId}`);
    git(b.path, "reset", "-q", "--hard", x);
    writeFileSync(path.join(b.path, "b.txt"), "b\n");
    git(b.path, "add", ".");
    git(b.path, "commit", "-qm", "harmless");
    await branchOf(ws, b.path, bId); // a clone's commit reaches the shared repo at a turn's end
    const hit = { ticketId: bId, branch: `bossman/${bId}` };
    // A's check still reports B, and B's base (the review diff's start) did not move.
    expect(await ws.carried(spec, "main", [hit])).toMatchObject({ carried: [{ ...hit }] });
    expect(git(repo, "config", "--get", `bossman.ticket-${bId}.base`)).toBe(recordedBefore);
  });

  it("leaves a plain ticket off main with its main base (BOS-687)", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "a.txt", "a\n");
    const bId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const b = await ws.ensure({ ...spec, ticketId: bId });
    const start = git(b.path, "rev-parse", "HEAD");
    writeFileSync(path.join(b.path, "b.txt"), "b\n");
    git(b.path, "add", ".");
    git(b.path, "commit", "-qm", "b");
    expect(await ws.carried(spec, "main", [{ ticketId: bId, branch: `bossman/${bId}` }])).toEqual({ carried: [] });
    expect(git(ws.repoDir(ids.project), "config", "--get", `bossman.ticket-${bId}.base`)).toBe(start);
  });

  it("still refuses a branch that really carries unapproved work after the move (BOS-687)", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "a.txt", "a\n");
    const bId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const b = await ws.ensure({ ...spec, ticketId: bId });
    git(b.path, "reset", "-q", "--hard", await branchOf(ws, b.path, ids.t));
    writeFileSync(path.join(b.path, "b.txt"), "b\n");
    git(b.path, "add", ".");
    git(b.path, "commit", "-qm", "b");
    // B holds all of A's unmerged commit: asked from B's side, A is carried.
    const hit = { ticketId: ids.t, branch: `bossman/${ids.t}` };
    expect(await ws.carried({ ...spec, ticketId: bId }, "main", [hit])).toMatchObject({ carried: [{ ...hit, contained: true }] });
  });

  it("still counts a stacked branch's own commit once this ticket takes it in (BOS-629)", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const tip = git(ws.repoDir(ids.project), "rev-parse", `bossman/${ids.t}`);
    const bId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const b = await ws.ensure({ ...spec, ticketId: bId, baseRef: tip });
    writeFileSync(path.join(b.path, "b.txt"), "own\n");
    git(b.path, "add", ".");
    git(b.path, "commit", "-qm", "stacked ticket's work");
    const w = await ws.ensure(spec);
    git(w.path, "merge", "--no-edit", await branchOf(ws, w.path, bId));
    const hit = { ticketId: bId, branch: `bossman/${bId}` };
    expect(await ws.carried(spec, "main", [hit])).toMatchObject({ carried: [hit] });
  });

  it("does not count a branch that fast-forwarded onto this ticket as its first move, then committed: its reflog says so (BOS-733)", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const ffId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const ff = await ws.ensure({ ...spec, ticketId: ffId });
    git(ff.path, "merge", "--no-edit", await branchOf(ws, ff.path, ids.t));
    writeFileSync(path.join(ff.path, "ff.txt"), "own\n");
    git(ff.path, "add", ".");
    git(ff.path, "commit", "-qm", "ff ticket's work");
    const hit = { ticketId: ffId, branch: `bossman/${ffId}` };
    await ws.checkpoint({ ...spec, ticketId: ffId }, "after a turn"); // a clone's work reaches the shared repo at a turn's end
    expect(await ws.carried(spec, "main", [hit])).toEqual({ carried: [] });
    // Asked from the stacked branch's side, this ticket is still carried (and held whole).
    const me = { ticketId: ids.t, branch: `bossman/${ids.t}` };
    expect(await ws.carried({ ...spec, ticketId: ffId }, "main", [me])).toEqual({ carried: [{ ...me, contained: true }] });
  });

  it("lets the bottom of a fast-forwarded stack land after it merged another branch and main in (BOS-733, the BOS-725 shape)", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "a.txt", "a\n");
    const repo = ws.repoDir(ids.project);
    const w = await ws.ensure(spec);
    const commitIn = (dir: string, file: string) => {
      writeFileSync(path.join(dir, file), `${file}\n`);
      git(dir, "add", ".");
      git(dir, "commit", "-qm", file);
    };
    // A merged another open ticket's branch in first (as BOS-725 took BOS-715), then committed its fix.
    const xId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const x = await ws.ensure({ ...spec, ticketId: xId });
    commitIn(x.path, "x.txt");
    git(w.path, "merge", "--no-edit", await branchOf(ws, w.path, xId));
    commitIn(w.path, "a2.txt");
    // B and C start from main and fast-forward onto the ticket below as their first move, then commit.
    const bId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const cId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const b = await ws.ensure({ ...spec, ticketId: bId });
    git(b.path, "merge", "--no-edit", await branchOf(ws, b.path, ids.t));
    commitIn(b.path, "b.txt");
    const c = await ws.ensure({ ...spec, ticketId: cId });
    git(c.path, "merge", "--no-edit", await branchOf(ws, c.path, bId));
    commitIn(c.path, "c.txt");
    // X merges to main; A then merges main in (a real merge commit B and C don't have).
    git(repo, "push", "-q", "origin", `refs/heads/bossman/${xId}:refs/heads/main`);
    o.pushChange("main.txt", "main\n");
    git(w.path, "fetch", "-q", "origin");
    git(w.path, "merge", "--no-edit", "origin/main");
    // A clone's work reaches the shared repo at a turn's end (BOS-323).
    for (const id of [ids.t, bId, cId]) await ws.checkpoint({ ...spec, ticketId: id }, "after a turn");
    const B = { ticketId: bId, branch: `bossman/${bId}` };
    const C = { ticketId: cId, branch: `bossman/${cId}` };
    expect(await ws.carried(spec, "main", [B, C])).toEqual({ carried: [] });
    // B and C still carry A, so they can't jump ahead of it.
    const A = { ticketId: ids.t, branch: `bossman/${ids.t}` };
    expect(await ws.carried({ ...spec, ticketId: bId }, "main", [A, C])).toMatchObject({ carried: [{ ticketId: ids.t, contained: false }] });
  });

  it("still counts a branch that fast-forwarded onto a hidden commit on top of this ticket (BOS-733, security)", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "a.txt", "a\n");
    const bId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const b = await ws.ensure({ ...spec, ticketId: bId });
    // An unreviewed commit made off the branch, on top of this ticket's tip, then fast-forwarded into the branch.
    git(b.path, "checkout", "-q", "--detach", await branchOf(ws, b.path, ids.t));
    writeFileSync(path.join(b.path, "payload.txt"), "unreviewed\n");
    git(b.path, "add", ".");
    git(b.path, "commit", "-qm", "hidden");
    const hidden = git(b.path, "rev-parse", "HEAD");
    git(b.path, "checkout", "-q", `bossman/${bId}`);
    git(b.path, "merge", "--no-edit", hidden);
    await ws.checkpoint({ ...spec, ticketId: bId }, "after a turn"); // a clone's work reaches the shared repo at a turn's end
    const hit = { ticketId: bId, branch: `bossman/${bId}` };
    // The fast-forward landed on a commit this ticket doesn't hold, so it proves nothing: B stays reported.
    expect(await ws.carried(spec, "main", [hit])).toMatchObject({ carried: [hit] });
  });

  it("still counts a branch whose work this ticket fast-forwarded in, then committed, before the branch fast-forwarded this ticket (BOS-369)", async () => {
    const o = origin();
    const { ws } = await ticketWithCommit(o, "feature.txt", "new\n");
    const tId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const bId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const spec = { projectId: ids.project, ticketId: tId, repoUrl: o.url, baseRef: "main" };
    const b = await ws.ensure({ ...spec, ticketId: bId });
    writeFileSync(path.join(b.path, "b1.txt"), "b1\n");
    git(b.path, "add", ".");
    git(b.path, "commit", "-qm", "b1");
    const t = await ws.ensure(spec);
    git(t.path, "merge", "--no-edit", await branchOf(ws, t.path, bId));
    writeFileSync(path.join(t.path, "t1.txt"), "t1\n");
    git(t.path, "add", ".");
    git(t.path, "commit", "-qm", "t1");
    git(b.path, "merge", "--no-edit", await branchOf(ws, b.path, tId));
    writeFileSync(path.join(b.path, "b2.txt"), "b2\n");
    git(b.path, "add", ".");
    git(b.path, "commit", "-qm", "b2");
    const hit = { ticketId: bId, branch: `bossman/${bId}` };
    expect(await ws.carried(spec, "main", [hit])).toMatchObject({ carried: [hit] });
  });

  it("still counts a branch whose work this ticket merged in before the branch fast-forwarded this ticket (BOS-369)", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const bId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const b = await ws.ensure({ ...spec, ticketId: bId });
    writeFileSync(path.join(b.path, "b1.txt"), "b1\n");
    git(b.path, "add", ".");
    git(b.path, "commit", "-qm", "b1");
    // This ticket merges B in (holding b1); B then fast-forwards this ticket and commits b2.
    const w = await ws.ensure(spec);
    git(w.path, "merge", "--no-edit", await branchOf(ws, w.path, bId));
    git(b.path, "merge", "--no-edit", await branchOf(ws, b.path, ids.t));
    writeFileSync(path.join(b.path, "b2.txt"), "b2\n");
    git(b.path, "add", ".");
    git(b.path, "commit", "-qm", "b2");
    const hit = { ticketId: bId, branch: `bossman/${bId}` };
    expect(await ws.carried(spec, "main", [hit])).toMatchObject({ carried: [hit] });
  });

  it("counts a branch this ticket was fast-forwarded onto, even after the branch merged this ticket back in (BOS-340)", async () => {
    const o = origin();
    const { ws, spec, w } = await ticketWithCommit(o, "feature.txt", "new\n");
    const bId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const b = await ws.ensure({ ...spec, ticketId: bId });
    // 1. B commits its own work.
    writeFileSync(path.join(b.path, "b1.txt"), "b1\n");
    git(b.path, "add", ".");
    git(b.path, "commit", "-qm", "b1");
    // 2. This ticket (A) is reset to main, fast-forwarded onto B, then commits its own work.
    git(w.path, "reset", "-q", "--hard", "origin/main");
    git(w.path, "merge", "--ff-only", await branchOf(ws, w.path, bId));
    writeFileSync(path.join(w.path, "a2.txt"), "a2\n");
    git(w.path, "add", ".");
    git(w.path, "commit", "-qm", "a2");
    // 3. B merges A in with a merge commit.
    git(b.path, "merge", "--no-ff", "--no-edit", await branchOf(ws, b.path, ids.t));
    // 4. A still holds B's commit, so B is carried.
    const hit = { ticketId: bId, branch: `bossman/${bId}` };
    expect(await ws.carried(spec, "main", [hit])).toMatchObject({ carried: [hit] });
  });

  it("finds nothing once the carried branch has itself merged to the target", async () => {
    const o = origin();
    const { ws, spec, w } = await ticketWithCommit(o, "feature.txt", "new\n");
    const other = await ws.ensure({ ...spec, ticketId: ids2.other });
    writeFileSync(path.join(other.path, "other.txt"), "their work\n");
    git(other.path, "add", ".");
    git(other.path, "commit", "-qm", "other ticket's work");
    await ws.merge({ projectId: spec.projectId, ticketId: ids2.other }, "main", "Merge the other ticket");
    git(w.path, "merge", "--no-edit", await otherBranch(ws, w.path));
    expect(await ws.carried(spec, "main", [{ ticketId: ids2.other, branch: `bossman/${ids2.other}` }])).toEqual({ carried: [] });
  });
});

describe("a ticket with no branch on this runner (BOS-130)", () => {
  it("has nothing to compare, so nothing is reported as carried", async () => {
    const o = origin();
    const ws = new Workspaces(tmp("bm-ws-root-"));
    await ws.ensure({ projectId: ids.project, ticketId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", repoUrl: o.url, baseRef: "main" });
    expect(await ws.carried({ projectId: ids.project, ticketId: ids.t }, "main", [{ ticketId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", branch: "bossman/eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" }])).toEqual({ carried: [] });
  });

  it("says so when git can't answer, rather than reporting the branch clean", async () => {
    const o = origin();
    const { ws, spec } = await ticketWithCommit(o, "feature.txt", "new\n");
    const other = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const w = await ws.ensure({ ...spec, ticketId: other });
    writeFileSync(path.join(w.path, "other.txt"), "their work\n");
    git(w.path, "add", ".");
    git(w.path, "commit", "-qm", "other ticket's work");
    // No such target on origin: rev-list can't run, so the gate mustn't look clean.
    await expect(ws.carried(spec, "no-such-target", [{ ticketId: other, branch: `bossman/${other}` }])).rejects.toThrow(/rev-list/);
  });
});
