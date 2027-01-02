// BOS-5053: workspace.landed answers whether the ticket's branch head is already in the fetched default branch, with
// the commit that brought it in and its files, without reopening, syncing or diffing the ticket's copy.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Workspaces } from "../src/workspace.js";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();

const dirs: string[] = [];
const tmp = (prefix: string) => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const project = "11111111-1111-4111-8111-111111111111";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const clearFetchCache = (ws: Workspaces) => {
  const internals = ws as unknown as { lastFetchOkAt: Map<string, number>; landedFetchFailed: Map<string, unknown> };
  internals.lastFetchOkAt.clear();
  internals.landedFetchFailed.clear();
};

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

/** Merges the ticket copy's branch into origin/main with a merge commit and returns that commit. */
function mergeIntoMain(bare: string, copy: string): string {
  const seed = tmp("bm-merge-");
  git(seed, "clone", "-q", bare, ".");
  const head = git(copy, "rev-parse", "HEAD");
  git(seed, "fetch", "-q", copy, "HEAD");
  git(seed, "merge", "--no-ff", "--no-edit", "-m", "Merge ticket", head);
  const mergeCommit = git(seed, "rev-parse", "HEAD");
  git(seed, "push", "-q", "origin", "HEAD:main");
  return mergeCommit;
}

describe("workspace.landed (BOS-5053)", () => {
  it("reports the merge commit and its files for a clean released copy without rebuilding it", async () => {
    const bare = origin();
    const ws = new Workspaces(tmp("bm-ws-root-"));
    const spec = { projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" };
    const info = await ws.ensure(spec);
    writeFileSync(path.join(info.path, "b.txt"), "2\n");
    git(info.path, "add", ".");
    git(info.path, "commit", "-qm", "work");
    const committed = git(info.path, "rev-parse", "HEAD");
    const mergeCommit = mergeIntoMain(bare, info.path);
    expect(await ws.release({ projectId: project, ticketId: A })).toEqual({ savedPatch: false });
    expect(existsSync(info.path)).toBe(false);
    expect(ws.savedPatch(A)).toBeNull();
    // The push happened after the set-up fetch, so the next lookup must fetch main again.
    clearFetchCache(ws);

    expect(await ws.landed({ projectId: project, ticketId: A }, "main")).toEqual({
      head: committed,
      inDefaultBranch: true,
      mergedInto: { commit: mergeCommit, files: ["b.txt"] },
      clean: true,
    });
    // Read-only: the released copy stays released.
    expect(existsSync(info.path)).toBe(false);
  });

  // BOS-5053 review: a released copy with a saved patch still holds unfinished work, so recording is deferred.
  it("does not report clean when a released copy has a saved patch, and leaves the patch alone", async () => {
    const bare = origin();
    const ws = new Workspaces(tmp("bm-ws-root-"));
    const spec = { projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" };
    const info = await ws.ensure(spec);
    writeFileSync(path.join(info.path, "b.txt"), "2\n");
    git(info.path, "add", ".");
    git(info.path, "commit", "-qm", "work");
    const committed = git(info.path, "rev-parse", "HEAD");
    const mergeCommit = mergeIntoMain(bare, info.path);
    // Uncommitted work so release saves a patch beside the released copy.
    writeFileSync(path.join(info.path, "b.txt"), "2\nmore\n");
    expect(await ws.release({ projectId: project, ticketId: A })).toEqual({ savedPatch: true });
    const patch = ws.savedPatch(A);
    expect(patch).not.toBeNull();
    clearFetchCache(ws);

    const out = await ws.landed({ projectId: project, ticketId: A }, "main");
    expect(out.head).toBe(committed);
    expect(out.inDefaultBranch).toBe(true);
    expect(out.mergedInto).toEqual({ commit: mergeCommit, files: ["b.txt"] });
    expect(out.clean).toBe(false);
    expect(out.outstanding).toMatch(/saved patch/);
    expect(existsSync(info.path)).toBe(false);
    expect(ws.savedPatch(A)).toBe(patch);
  });

  // BOS-5053 review: uncommitted edits in a live copy are unfinished work, so recording is deferred.
  it("does not report clean when the live copy has uncommitted work", async () => {
    const bare = origin();
    const ws = new Workspaces(tmp("bm-ws-root-"));
    const spec = { projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" };
    const info = await ws.ensure(spec);
    writeFileSync(path.join(info.path, "b.txt"), "2\n");
    git(info.path, "add", ".");
    git(info.path, "commit", "-qm", "work");
    const committed = git(info.path, "rev-parse", "HEAD");
    const mergeCommit = mergeIntoMain(bare, info.path);
    writeFileSync(path.join(info.path, "b.txt"), "2\nmore\n");
    clearFetchCache(ws);

    const out = await ws.landed({ projectId: project, ticketId: A }, "main");
    expect(out.head).toBe(committed);
    expect(out.inDefaultBranch).toBe(true);
    expect(out.mergedInto).toEqual({ commit: mergeCommit, files: ["b.txt"] });
    expect(out.clean).toBe(false);
    expect(out.outstanding).toMatch(/uncommitted|work not on its branch/);
    // Read-only: the edit is still there.
    expect(git(info.path, "status", "--porcelain")).toContain("b.txt");
  });

  // BOS-5053 review: a commit made while the fetch ran must not let the lookup close the ticket at the older head.
  it("does not report clean when a commit lands during the fetch", async () => {
    const bare = origin();
    const ws = new Workspaces(tmp("bm-ws-root-"));
    const spec = { projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" };
    const info = await ws.ensure(spec);
    writeFileSync(path.join(info.path, "b.txt"), "2\n");
    git(info.path, "add", ".");
    git(info.path, "commit", "-qm", "work");
    mergeIntoMain(bare, info.path);
    clearFetchCache(ws);
    const internals = ws as unknown as { fetchOrigin: (...args: unknown[]) => Promise<unknown> };
    const original = internals.fetchOrigin.bind(ws);
    vi.spyOn(internals, "fetchOrigin").mockImplementation(async (...args: unknown[]) => {
      writeFileSync(path.join(info.path, "c.txt"), "newer\n");
      git(info.path, "add", ".");
      git(info.path, "commit", "-qm", "newer unmerged work");
      return original(...args);
    });

    const out = await ws.landed({ projectId: project, ticketId: A }, "main");
    expect(out.inDefaultBranch).toBe(false);
    expect(out.clean).toBeUndefined();
  });

  // BOS-5053 review: a commit made during the clean check must defer rather than close at the stale head.
  it("defers when a commit lands while the clean check runs", async () => {
    const bare = origin();
    const ws = new Workspaces(tmp("bm-ws-root-"));
    const spec = { projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" };
    const info = await ws.ensure(spec);
    writeFileSync(path.join(info.path, "b.txt"), "2\n");
    git(info.path, "add", ".");
    git(info.path, "commit", "-qm", "work");
    mergeIntoMain(bare, info.path);
    clearFetchCache(ws);
    const internals = ws as unknown as { uncommittedReadOnly: (repo: string, dir: string) => Promise<unknown> };
    const original = internals.uncommittedReadOnly.bind(ws);
    vi.spyOn(internals, "uncommittedReadOnly").mockImplementation(async (repo: string, dir: string) => {
      writeFileSync(path.join(info.path, "c.txt"), "newer\n");
      git(info.path, "add", ".");
      git(info.path, "commit", "-qm", "newer unmerged work");
      return original(repo, dir);
    });

    const out = await ws.landed({ projectId: project, ticketId: A }, "main");
    expect(out.inDefaultBranch).toBe(false);
    expect(out.clean).toBeUndefined();
    expect(out.staleBase).toMatch(/branch moved/);
    expect(out.staleScope).toBe("ticket");
  });

  // BOS-5053 review: a branch still at its recorded start is not this ticket's merge, even after main advances.
  it("does not report clean for an untouched branch at the tip and after main advances", async () => {
    const bare = origin();
    const root = tmp("bm-ws-root-");
    const ws = new Workspaces(root);
    const spec = { projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" };
    const info = await ws.ensure(spec);
    const head = git(info.path, "rev-parse", "HEAD");

    const atTip = await ws.landed({ projectId: project, ticketId: A }, "main");
    expect(atTip.head).toBe(head);
    expect(atTip.inDefaultBranch).toBe(true);
    expect(atTip.clean).toBe(false);
    expect(atTip.outstanding).toMatch(/starting commit/);

    // Advance main with unrelated work, then look again with a fresh runner instance (no cached fetch).
    const advance = tmp("bm-advance-");
    git(advance, "clone", "-q", bare, ".");
    writeFileSync(path.join(advance, "other.txt"), "other\n");
    git(advance, "add", ".");
    git(advance, "commit", "-qm", "unrelated main work");
    git(advance, "push", "-q", "origin", "HEAD:main");
    const ws2 = new Workspaces(root);
    const after = await ws2.landed({ projectId: project, ticketId: A }, "main");
    expect(after.head).toBe(head);
    expect(after.inDefaultBranch).toBe(true);
    expect(after.clean).toBe(false);
    expect(after.outstanding).toMatch(/starting commit/);
  });

  // BOS-5053 review: an unreadable recorded start defers rather than recording unrelated main history.
  it("defers with a ticket-local stale base when the recorded start cannot be read", async () => {
    const bare = origin();
    const ws = new Workspaces(tmp("bm-ws-root-"));
    const spec = { projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" };
    const info = await ws.ensure(spec);
    writeFileSync(path.join(info.path, "b.txt"), "2\n");
    git(info.path, "add", ".");
    git(info.path, "commit", "-qm", "work");
    mergeIntoMain(bare, info.path);
    git(ws.repoDir(project), "config", "--unset", `bossman.ticket-${A}.base`);
    clearFetchCache(ws);

    const out = await ws.landed({ projectId: project, ticketId: A }, "main");
    expect(out.inDefaultBranch).toBe(false);
    expect(out.staleBase).toMatch(/recorded start/);
    expect(out.staleScope).toBe("ticket");
  });

  it("reports a fast-forward as the head itself, and an unlanded branch as not in the default branch", async () => {
    const bare = origin();
    const root = tmp("bm-ws-root-");
    const ws = new Workspaces(root);
    const spec = { projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" };
    const info = await ws.ensure(spec);
    writeFileSync(path.join(info.path, "b.txt"), "2\n");
    git(info.path, "add", ".");
    git(info.path, "commit", "-qm", "work");
    const committed = git(info.path, "rev-parse", "HEAD");

    expect(await ws.landed({ projectId: project, ticketId: A }, "main")).toEqual({ head: committed, inDefaultBranch: false });

    git(bare, "fetch", "-q", info.path, "+HEAD:refs/heads/main");
    // A fresh runner instance has no cached fetch, so it sees the updated main at once.
    const ws2 = new Workspaces(root);
    expect(await ws2.landed({ projectId: project, ticketId: A }, "main")).toEqual({
      head: committed,
      inDefaultBranch: true,
      mergedInto: { commit: committed },
      clean: true,
    });
  });

  it("reports a stale base instead of claiming the branch is not landed when the fetch or base fails", async () => {
    const bare = origin();
    const ws = new Workspaces(tmp("bm-ws-root-"));
    const spec = { projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" };
    const info = await ws.ensure(spec);
    git(info.path, "commit", "-q", "--allow-empty", "-m", "work");
    clearFetchCache(ws);
    const out = await ws.landed({ projectId: project, ticketId: A }, "no-such-branch");
    expect(out.inDefaultBranch).toBe(false);
    expect(out.staleBase).toMatch(/no-such-branch|fetching origin/);
    expect(out.staleScope).toBe("project");
  });

  // BOS-5053 review: a ticket with no branch/copy on the runner is ticket-local, not a project-wide stale base.
  it("tags a missing branch or workspace as a ticket-local failure", async () => {
    const bare = origin();
    const ws = new Workspaces(tmp("bm-ws-root-"));
    const out = await ws.landed({ projectId: project, ticketId: A }, "main");
    expect(out.inDefaultBranch).toBe(false);
    expect(out.staleBase).toMatch(/reading the branch head/);
    expect(out.staleScope).toBe("ticket");
  });

  // BOS-5053 review: a failed fetch is cached briefly, so the next ticket in the pass doesn't take the repo lock again.
  it("caches a failed fetch so the next ticket in the pass doesn't fetch again", async () => {
    const bare = origin();
    const ws = new Workspaces(tmp("bm-ws-root-"));
    const specA = { projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" };
    const info = await ws.ensure(specA);
    git(info.path, "commit", "-q", "--allow-empty", "-m", "work");
    await ws.ensure({ projectId: project, ticketId: B, repoUrl: bare, baseRef: "main" });
    clearFetchCache(ws);
    renameSync(bare, `${bare}-gone`);
    dirs.push(`${bare}-gone`);
    const internals = ws as unknown as { fetchOrigin: unknown };
    const fetches = vi.spyOn(internals as never, "fetchOrigin" as never);
    const first = await ws.landed({ projectId: project, ticketId: A }, "main");
    const second = await ws.landed({ projectId: project, ticketId: B }, "main");
    for (const out of [first, second]) {
      expect(out.inDefaultBranch).toBe(false);
      expect(out.staleBase).toMatch(/fetching origin/);
      expect(out.staleScope).toBe("project");
    }
    expect(fetches).toHaveBeenCalledTimes(1);
  });

  // BOS-5053 review: a recent successful fetch (a merge's or run start's) is reused, so a pass during active merges doesn't queue on the lock.
  it("reuses a recent successful fetch from another operation", async () => {
    const bare = origin();
    const ws = new Workspaces(tmp("bm-ws-root-"));
    const spec = { projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" };
    const info = await ws.ensure(spec);
    git(info.path, "commit", "-q", "--allow-empty", "-m", "work");
    const internals = ws as unknown as { fetchOrigin: unknown };
    const fetches = vi.spyOn(internals as never, "fetchOrigin" as never);
    const out = await ws.landed({ projectId: project, ticketId: A }, "main");
    expect(out.inDefaultBranch).toBe(false);
    expect(fetches).not.toHaveBeenCalled();
  });

  // BOS-5053 review: an unexpected git exit (e.g. 128) is a stale base, never cached as "not landed".
  it("reports a stale base when merge-base exits with something other than 0 or 1", async () => {
    const bare = origin();
    const ws = new Workspaces(tmp("bm-ws-root-"));
    const spec = { projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" };
    const info = await ws.ensure(spec);
    git(info.path, "commit", "-q", "--allow-empty", "-m", "work");
    const internals = ws as unknown as { gitCode: (...args: unknown[]) => Promise<{ code: number; stdout: string; stderr: string }> };
    const original = internals.gitCode.bind(ws);
    vi.spyOn(internals, "gitCode").mockImplementation(async (...args: unknown[]) => {
      if (Array.isArray(args[0]) && (args[0] as string[])[0] === "merge-base") return { code: 128, stdout: "", stderr: "fatal: bad object" };
      return original(...args);
    });
    const out = await ws.landed({ projectId: project, ticketId: A }, "main");
    expect(out.inDefaultBranch).toBe(false);
    expect(out.staleBase).toMatch(/merge-base failed \(exit 128\)/);
    expect(out.staleScope).toBe("ticket");
  });
});
