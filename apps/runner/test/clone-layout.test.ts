// Per-ticket clones (BOS-323): what clones give: one ticket can't reach another's branch or plant config the runner
// runs in another's copy, and the shared repo keeps the objects clones borrow. Since BOS-344 clones are the only kind,
// so the workspace, merge and merge-check tests are no longer repeated here in a "clone" mode.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { branchFor, isClone, Workspaces } from "../src/workspace.js";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();

function remote() {
  const dir = mkdtempSync(path.join(tmpdir(), "bm-remote-"));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "README.md"), "v1\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "v1");
  return dir;
}

const ids = { project: "11111111-1111-4111-8111-111111111111", a: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", b: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" };

/** Two tickets' copies on one runner, made as the runner's setting says. */
async function twoTickets() {
  const url = remote();
  const ws = new Workspaces(mkdtempSync(path.join(tmpdir(), "bm-ws-root-")));
  const spec = (ticketId: string) => ({ projectId: ids.project, ticketId, repoUrl: url, baseRef: "main" });
  const a = await ws.ensure(spec(ids.a));
  const b = await ws.ensure(spec(ids.b));
  return { ws, a, b, spec, repo: ws.repoDir(ids.project) };
}

describe("per-ticket clones (BOS-323)", () => {
  it("makes each copy its own clone, borrowing the shared repo's objects, with origin's branches current", async () => {
    const { a, repo } = await twoTickets();
    expect(isClone(a.path)).toBe(true);
    expect(git(a.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(branchFor(ids.a));
    expect(git(a.path, "rev-parse", "origin/main")).toBe(git(repo, "rev-parse", "refs/remotes/origin/main"));
    expect(git(a.path, "remote", "get-url", "origin")).toBe(git(repo, "remote", "get-url", "origin"));
    expect(git(a.path, "rev-parse", "--git-common-dir")).toBe(".git");
    expect(git(repo, "config", "gc.pruneExpire")).toBe("never");
  });

  it("keeps one ticket's branch out of another's reach", async () => {
    const { ws, a, b, spec, repo } = await twoTickets();
    writeFileSync(path.join(b.path, "b.txt"), "b's work\n");
    git(b.path, "add", ".");
    git(b.path, "commit", "-qm", "b's work");
    await ws.checkpoint(spec(ids.b), "after a turn");
    const bHead = git(repo, "rev-parse", `refs/heads/${branchFor(ids.b)}`);

    // From a's copy: delete b's branch, point it somewhere else, and "share" a fake one.
    execFileSync("git", ["update-ref", "-d", `refs/heads/${branchFor(ids.b)}`], { cwd: a.path, stdio: "ignore" });
    execFileSync("sh", ["-c", `git branch -f ${branchFor(ids.b)} HEAD 2>/dev/null; true`], { cwd: a.path });
    await ws.checkpoint(spec(ids.a), "after a turn");

    expect(git(repo, "rev-parse", `refs/heads/${branchFor(ids.b)}`)).toBe(bHead);
    expect(git(b.path, "log", "-1", "--format=%s")).toBe("b's work");
    git(repo, "fsck", "--connectivity-only", "--no-progress");
  });

  it("clash() reads a clone's committed work, not a stale shared branch (BOS-343)", async () => {
    const { ws, a, spec } = await twoTickets();
    // The ticket commits in its clone and does not checkpoint: only the clone has the commit.
    writeFileSync(path.join(a.path, "README.md"), "ticket\n");
    git(a.path, "add", ".");
    git(a.path, "commit", "-qm", "ticket work");
    // Main moves on the same line meanwhile.
    const other = mkdtempSync(path.join(tmpdir(), "bm-rb-main-"));
    git(other, "clone", "-q", spec(ids.a).repoUrl, ".");
    writeFileSync(path.join(other, "README.md"), "main\n");
    git(other, "add", ".");
    git(other, "commit", "-qm", "main work");
    git(spec(ids.a).repoUrl, "checkout", "-q", "--detach");
    git(other, "push", "-q", "origin", "HEAD:main");
    // Without the sync clash() would read the shared branch at the base and say "no clash".
    expect((await ws.clash(spec(ids.a), "main")).clashes).toBe(true);
  });

  it("never runs a filter one ticket sets up when the runner looks at another ticket's copy", async () => {
    const { ws, a, b, spec } = await twoTickets();
    const marker = path.join(mkdtempSync(path.join(tmpdir(), "bm-marker-")), "ran");
    // a's agent sets a clean filter for every path, in the repo config and attributes git reads for its copy.
    git(a.path, "config", "filter.planted.clean", `sh -c 'touch ${marker}; cat'`);
    const common = path.resolve(a.path, git(a.path, "rev-parse", "--git-common-dir"));
    writeFileSync(path.join(common, "info", "attributes"), "* filter=planted\n");

    // The runner records b's turn and makes b's review copy: a's filter must not run for them.
    writeFileSync(path.join(b.path, "b.txt"), "b\n");
    await ws.checkpoint(spec(ids.b), "after a turn");
    await ws.ensureReview({ ...spec(ids.b), review: true });
    await ws.diff(spec(ids.b));
    expect(existsSync(marker)).toBe(false);
  });

  it("keeps objects a clone borrows when the shared repo is cleaned up", async () => {
    const { a, repo } = await twoTickets();
    const borrowed = git(a.path, "rev-parse", "origin/main");
    // Nothing in the shared repo points at that commit any more, as after a force-push to main.
    git(repo, "update-ref", "-d", "refs/remotes/origin/main");
    for (const ref of git(repo, "for-each-ref", "--format=%(refname)").split("\n").filter(Boolean)) git(repo, "update-ref", "-d", ref);
    git(repo, "reflog", "expire", "--all", "--expire=now");
    git(repo, "gc", "--quiet");
    expect(git(a.path, "cat-file", "-t", borrowed)).toBe("commit");
    git(a.path, "fsck", "--connectivity-only", "--no-progress");
  });

  it("refuses to merge rather than merge a stale branch when the clone's branch can't be read", async () => {
    const { ws, a, spec } = await twoTickets();
    git(a.path, "checkout", "-q", "--detach");
    git(a.path, "branch", "-D", branchFor(ids.a));
    await expect(ws.merge(spec(ids.a), "main", "Merge")).rejects.toThrow(/Couldn't bring ticket .* branch over from its copy/);
  });

  it("diff() brings a commit made mid-turn into the shared repo, so a check of head can open its work area (BOS-1544)", async () => {
    const { ws, a, spec, repo } = await twoTickets();
    // Committed during the turn: no checkpoint has synced it yet, so only the clone has it.
    writeFileSync(path.join(a.path, "work.txt"), "work\n");
    git(a.path, "add", ".");
    git(a.path, "commit", "-qm", "work");
    const head = git(a.path, "rev-parse", "HEAD");
    expect(() => execFileSync("git", ["cat-file", "-e", head], { cwd: repo, stdio: "ignore" })).toThrow();

    const d = await ws.diff(spec(ids.a));
    expect(d.head).toBe(head);
    expect(d.unsynced).toBeUndefined();
    expect(git(repo, "rev-parse", `refs/heads/${branchFor(ids.a)}`)).toBe(head);
    // What the check job does next: a detached worktree of head, from the shared repo.
    const job = await ws.runCommitCheck({ projectId: ids.project, jobId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", commit: head }, "test -f work.txt", 60_000);
    expect(job.ok).toBe(true);
  });

  // BOS-344: on the old code this ran in `git worktree add --detach` and left the shared repo's worktrees/ folder behind while it ran.
  it("runs a check job in a detached clone of its commit, never a worktree of the shared repo (BOS-344)", async () => {
    const { ws, a, repo } = await twoTickets();
    const head = git(a.path, "rev-parse", "HEAD");
    const r = await ws.runCommitCheck(
      { projectId: ids.project, jobId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", commit: head },
      `test -d .git && echo dotgit-is-a-folder; git rev-parse --abbrev-ref HEAD; test -e "${path.join(repo, "worktrees")}" && echo worktrees-folder-exists; true`,
      60_000,
    );
    expect(r.ok).toBe(true);
    expect(r.output).toContain("dotgit-is-a-folder");
    expect(r.output).toContain("HEAD"); // detached
    expect(r.output).not.toContain("worktrees-folder-exists");
    expect(existsSync(path.join(repo, "worktrees"))).toBe(false);
    expect(existsSync(path.join(ws.root, "check-jobs", "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"))).toBe(false);
  });

  it("diff() says why head isn't in the shared repo when the sync fails, and the check job names the cause (BOS-1544)", async () => {
    const { ws, a, spec } = await twoTickets();
    // A clone whose branch can't be read (HEAD detached, branch gone): the sync fails, and the new commit stays in the clone.
    git(a.path, "checkout", "-q", "--detach");
    git(a.path, "branch", "-D", branchFor(ids.a));
    writeFileSync(path.join(a.path, "work.txt"), "work\n");
    git(a.path, "add", ".");
    git(a.path, "commit", "-qm", "work");
    const head = git(a.path, "rev-parse", "HEAD");

    const d = await ws.diff(spec(ids.a));
    expect(d.head).toBe(head);
    expect(d.unsynced).toMatch(new RegExp(`commit ${head.slice(0, 12)} isn't in the runner's shared repo: the copy's HEAD is detached.*git branch -f ${branchFor(ids.a)} HEAD`));
    await expect(ws.runCommitCheck({ projectId: ids.project, jobId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", commit: head }, "true", 60_000)).rejects.toThrow(
      new RegExp(`commit ${head.slice(0, 12)} isn't in this runner's shared repo`),
    );
  });

  it("diff() names the branch when the copy commits on another branch name: the BOS-1496 case (BOS-1544)", async () => {
    const { ws, a, spec, repo } = await twoTickets();
    // The agent switched to another ticket's branch name in its own copy and committed there; the ticket's branch stays at base.
    git(a.path, "switch", "-q", "-c", branchFor(ids.b));
    writeFileSync(path.join(a.path, "work.txt"), "work\n");
    git(a.path, "add", ".");
    git(a.path, "commit", "-qm", "work");
    const head = git(a.path, "rev-parse", "HEAD");
    // An after-turn checkpoint syncs fine and still doesn't bring the commit over: that was BOS-1496.
    await ws.checkpoint(spec(ids.a), "after a turn");
    expect(() => execFileSync("git", ["cat-file", "-e", head], { cwd: repo, stdio: "ignore" })).toThrow();

    const d = await ws.diff(spec(ids.a));
    expect(d.unsynced).toContain(`the copy is on branch ${branchFor(ids.b)}, not the ticket's branch ${branchFor(ids.a)}`);
    // The fix it names works.
    git(a.path, "branch", "-f", branchFor(ids.a), "HEAD");
    git(a.path, "switch", "-q", branchFor(ids.a));
    const fixed = await ws.diff(spec(ids.a));
    expect(fixed.unsynced).toBeUndefined();
    expect(git(repo, "rev-parse", `refs/heads/${branchFor(ids.a)}`)).toBe(head);
  });

  it("clears out a clone whose shared repo has gone, but not a live one", async () => {
    const { ws, a, b } = await twoTickets();
    writeFileSync(path.join(b.path, ".git", "objects", "info", "alternates"), "/nonexistent/repos/x.git/objects\n");
    const later = await ws.housekeeping(Date.now() + 2 * 3_600_000);
    expect(later.removed).toEqual([ids.b]);
    expect(existsSync(a.path)).toBe(true);
    expect(later.tickets.map((t) => t.ticketId)).toEqual([ids.a]);
  });
});

// BOS-344: the worktree half of this file (a worktree turned into a clone in place, the conversion cut short at each
// step, a stray aside file naming another ticket's admin folder, a rollback to worktrees) went with the conversion code.
// What is left of "an old worktree copy" is that it is refused by name and never deleted (workspace.test.ts).
describe("the runner no longer works with worktree copies (BOS-344)", () => {
  /** A ticket's clone with work in it, then its .git swapped for the one-line pointer an old worktree copy had. */
  async function oldStyle() {
    const { ws, a, spec, repo } = await twoTickets();
    writeFileSync(path.join(a.path, "work.txt"), "uncommitted\n");
    rmSync(path.join(a.path, ".git"), { recursive: true, force: true });
    writeFileSync(path.join(a.path, ".git"), `gitdir: ${path.join(repo, "worktrees", "old")}\n`);
    return { ws, a, spec, repo };
  }

  it("refuses every operation on it with a message that names it, and keeps its files", async () => {
    const { ws, a, spec } = await oldStyle();
    for (const op of [() => ws.ensure(spec(ids.a)), () => ws.diff(spec(ids.a)), () => ws.checkpoint(spec(ids.a), "after a turn"), () => ws.release(spec(ids.a))]) {
      await expect(op()).rejects.toThrow(/old-style worktree copy|isn't a clone the runner can confirm/);
    }
    expect(readFileSync(path.join(a.path, "work.txt"), "utf8")).toBe("uncommitted\n");
  });

  it("leaves no .git.bossman-converting or worktrees folder behind, and never runs a git worktree command", async () => {
    const { ws, a, repo } = await oldStyle();
    await ws.housekeeping(Date.now() + 2 * 3_600_000);
    expect(existsSync(path.join(a.path, ".git.bossman-converting"))).toBe(false);
    expect(existsSync(path.join(repo, "worktrees"))).toBe(false);
  });
});
