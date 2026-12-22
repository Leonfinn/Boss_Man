// BOS-3681: workspace.branchState reads the ticket's branch head against the fetched default branch without reopening,
// syncing or diffing the ticket's copy. In particular, reading a released ticket must leave its copy released and its
// saved patch file in place (workspace.diff would rebuild the copy, apply and delete the patch).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { branchFor, Workspaces } from "../src/workspace.js";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();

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

function origin() {
  const bare = tmp("bm-origin-");
  git(bare, "init", "-q", "--bare", "-b", "main");
  const seed = tmp("bm-seed-");
  git(seed, "clone", "-q", bare, ".");
  writeFileSync(path.join(seed, "a.txt"), "1\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "init");
  git(seed, "push", "-q", "origin", "HEAD:main");
  return bare;
}

describe("workspace.branchState on a released copy (BOS-3681)", () => {
  it("reads later unmerged commits, then merged, without rebuilding the copy or touching its saved patch", async () => {
    const bare = origin();
    const ws = new Workspaces(tmp("bm-ws-root-"));
    const spec = { projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" };
    const info = await ws.ensure(spec);
    writeFileSync(path.join(info.path, "b.txt"), "2\n");
    git(info.path, "add", ".");
    git(info.path, "commit", "-qm", "later work");
    const committed = git(info.path, "rev-parse", "HEAD");
    // Uncommitted work so release saves a patch beside the released copy.
    writeFileSync(path.join(info.path, "b.txt"), "2\nmore\n");
    expect(await ws.release({ projectId: project, ticketId: A })).toEqual({ savedPatch: true });
    expect(existsSync(info.path)).toBe(false);
    const patch = ws.savedPatch(A);
    expect(patch).toContain("b.txt");

    // The branch has a commit main doesn't have: later unmerged work.
    expect(await ws.branchState({ projectId: project, ticketId: A }, "main")).toEqual({
      head: committed,
      inDefaultBranch: false,
      commits: [{ sha: committed, subject: "later work" }],
    });
    // Read-only: the released copy stays released and its patch file stays where it was.
    expect(existsSync(info.path)).toBe(false);
    expect(ws.savedPatch(A)).toBe(patch);

    // Once main contains the branch head, there is no later unmerged work.
    git(bare, "fetch", ws.repoDir(project), `+refs/heads/${branchFor(A)}:refs/heads/main`);
    expect(await ws.branchState({ projectId: project, ticketId: A }, "main")).toEqual({ head: committed, inDefaultBranch: true, commits: [] });
    expect(existsSync(info.path)).toBe(false);
    expect(ws.savedPatch(A)).toBe(patch);
  });

  it("reads a live copy's own unsynced commit without syncing or removing the copy", async () => {
    const bare = origin();
    const seed = tmp("bm-seed2-");
    git(seed, "clone", "-q", bare, ".");
    const ws = new Workspaces(tmp("bm-ws-root-"));
    const spec = { projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" };
    const info = await ws.ensure(spec);
    writeFileSync(path.join(info.path, "b.txt"), "2\n");
    git(info.path, "add", ".");
    git(info.path, "commit", "-qm", "later work");
    const committed = git(info.path, "rev-parse", "HEAD");
    // Main moves on separately, and the ticket's live copy has not synced its commit to the shared repo.
    writeFileSync(path.join(seed, "m.txt"), "main\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "main moved on");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const sharedBefore = git(ws.repoDir(project), "rev-parse", `refs/heads/${branchFor(A)}`);

    expect(await ws.branchState({ projectId: project, ticketId: A }, "main")).toEqual({
      head: committed,
      inDefaultBranch: false,
      commits: [{ sha: committed, subject: "later work" }],
    });
    // Read-only: the live copy stays where it is and the shared branch ref was not synced to the copy's commit.
    expect(existsSync(path.join(info.path, ".git"))).toBe(true);
    expect(git(ws.repoDir(project), "rev-parse", `refs/heads/${branchFor(A)}`)).toBe(sharedBefore);
  });

  it("reports a stale base instead of claiming no later commits when the fetch or base fails", async () => {
    const bare = origin();
    const ws = new Workspaces(tmp("bm-ws-root-"));
    const spec = { projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" };
    const info = await ws.ensure(spec);
    git(info.path, "commit", "-q", "--allow-empty", "-m", "work");
    const out = await ws.branchState({ projectId: project, ticketId: A }, "no-such-branch");
    expect(out.inDefaultBranch).toBe(false);
    expect(out.commits).toEqual([]);
    expect(out.staleBase).toMatch(/no-such-branch|fetching origin/);
  });
});
