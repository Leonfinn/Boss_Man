// BOS-4619: a staged undo of the copy's own commits looks in git's index exactly like a copy that fell behind its
// branch. Reading its diff must not move the copy (that silently drops the undo), must leave the index and files
// untouched, and must name the files as uncommitted so the move to review refuses them. The copy's own reflog tells an
// undo (commits made in this folder) from a stale copy (commits made elsewhere); when it can't, the files are listed as
// both and nothing is moved.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { retryRemoveFolder } from "../src/retry-remove-folder.js";
import { Workspaces } from "../src/workspace.js";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();

const dirs: string[] = [];
const tmp = (prefix: string) => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  for (const d of dirs.splice(0)) await retryRemoveFolder(d);
});

const ids = { project: "22222222-2222-4222-8222-222222222222", mine: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" };

/** A ticket copy with `n` commits made in it: each changes app.txt and adds bad<i>.txt. */
async function copyWithBadCommits(n: number) {
  const bare = tmp("bm-origin-");
  git(bare, "init", "-q", "--bare", "-b", "main");
  const seed = tmp("bm-seed-");
  git(seed, "clone", "-q", bare, ".");
  writeFileSync(path.join(seed, "app.txt"), "safe\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "init");
  git(seed, "push", "-q", "origin", "HEAD:main");

  const ws = new Workspaces(tmp("bm-ws-root-"));
  const spec = { projectId: ids.project, ticketId: ids.mine, repoUrl: bare, baseRef: "main" };
  const mine = await ws.ensure(spec);
  const files = ["app.txt"];
  for (let i = 1; i <= n; i++) {
    writeFileSync(path.join(mine.path, "app.txt"), `vulnerable ${i}\n`);
    writeFileSync(path.join(mine.path, `bad${i}.txt`), `bad ${i}\n`);
    git(mine.path, "add", ".");
    git(mine.path, "commit", "-qm", `bad change ${i}`);
    files.push(`bad${i}.txt`);
  }
  return { ws, spec, mine, files: files.sort(), bare, seed };
}

const copyState = (dir: string, files: string[]) => ({
  status: git(dir, "status", "--porcelain"),
  staged: git(dir, "ls-files", "--stage"),
  index: readFileSync(path.join(dir, ".git", "index")),
  app: readFileSync(path.join(dir, "app.txt"), "utf8"),
  bad: files.filter((f) => f.startsWith("bad")).map((f) => existsSync(path.join(dir, f))),
});

/** Refuses the move with `files` (and `foreign` when `both`), leaves main and the copy untouched. */
async function expectRefused(
  ws: Workspaces,
  spec: { projectId: string; ticketId: string; repoUrl: string; baseRef: string },
  bare: string,
  mine: { path: string },
  files: string[],
  both: boolean,
) {
  const before = copyState(mine.path, files);
  const mainBefore = git(bare, "rev-parse", "main");
  const d = await ws.diff(spec);
  expect(d.uncommitted?.files.slice().sort()).toEqual(files);
  if (both) expect((d.uncommitted?.foreign ?? []).slice().sort()).toEqual(files);
  else expect(d.uncommitted?.foreign).toBeUndefined();
  for (const r of [await ws.merge(spec, "main", "Merge mine"), await ws.pushForReview(spec, "main")]) {
    expect(r.status).toBe("uncommitted");
    expect((r as { files: string[] }).files.slice().sort()).toEqual(files);
    if (both) expect((r as { foreign?: string[] }).foreign?.slice().sort()).toEqual(files);
    else expect((r as { foreign?: string[] }).foreign).toBeUndefined();
  }
  expect(git(bare, "rev-parse", "main")).toBe(mainBefore);
  expect(copyState(mine.path, files)).toEqual(before);
}

/** Moves the copy's branch ahead from outside (plumbing update-ref), leaving its index and files at the old commit. */
function moveBranchExternally(dir: string, branch: string, file: string) {
  const scratch = tmp("bm-index-");
  const withIndex = (...args: string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...ENV, GIT_INDEX_FILE: path.join(scratch, "index") } }).trim();
  writeFileSync(path.join(scratch, file), "newer work\n");
  withIndex("read-tree", "HEAD");
  withIndex("update-index", "--add", "--cacheinfo", `100644,${git(dir, "hash-object", "-w", path.join(scratch, file))},${file}`);
  const commit = git(dir, "commit-tree", withIndex("write-tree"), "-p", "HEAD", "-m", "newer work");
  git(dir, "update-ref", `refs/heads/${branch}`, commit);
}

const undo = (dir: string, n: number, form: "revert" | "restore") => {
  if (form === "revert") git(dir, "revert", "--no-commit", `HEAD~${n}..HEAD`);
  else git(dir, "restore", `--source=HEAD~${n}`, "--staged", "--worktree", ".");
};

describe("diff() on a staged undo of the copy's own commits (BOS-4619)", () => {
  for (const n of [1, 2] as const) {
    for (const form of ["revert", "restore"] as const) {
      it(`undoing ${n} commit(s) with ${form}: leaves the files, status and index untouched and lists the files`, async () => {
        const { ws, spec, mine, files } = await copyWithBadCommits(n);
        undo(mine.path, n, form);

        const indexFile = path.join(mine.path, ".git", "index");
        const before = {
          status: git(mine.path, "status", "--porcelain"),
          staged: git(mine.path, "ls-files", "--stage"),
          index: readFileSync(indexFile),
          app: readFileSync(path.join(mine.path, "app.txt"), "utf8"),
          bad: files.filter((f) => f.startsWith("bad")).map((f) => existsSync(path.join(mine.path, f))),
        };
        expect(before.status).toContain("app.txt");
        expect(before.app).toBe("safe\n");
        expect(before.bad.every((x) => !x)).toBe(true);

        const d = await ws.diff(spec);
        expect(d.uncommitted?.files.slice().sort()).toEqual(files);
        expect(d.uncommitted?.foreign).toBeUndefined();

        expect(git(mine.path, "status", "--porcelain")).toBe(before.status);
        expect(git(mine.path, "ls-files", "--stage")).toBe(before.staged);
        expect(readFileSync(indexFile)).toEqual(before.index);
        expect(readFileSync(path.join(mine.path, "app.txt"), "utf8")).toBe(before.app);
        expect(files.filter((f) => f.startsWith("bad")).map((f) => existsSync(path.join(mine.path, f)))).toEqual(before.bad);
      });
    }
  }

  for (const n of [1, 2] as const) {
    it(`merge and push leave a staged undo of ${n} commit(s) untouched and refuse it instead of moving the copy up`, async () => {
      const { ws, spec, mine, files } = await copyWithBadCommits(n);
      undo(mine.path, n, "revert");
      const before = {
        status: git(mine.path, "status", "--porcelain"),
        staged: git(mine.path, "ls-files", "--stage"),
        app: readFileSync(path.join(mine.path, "app.txt"), "utf8"),
        bad: files.filter((f) => f.startsWith("bad")).map((f) => existsSync(path.join(mine.path, f))),
      };
      for (const r of [await ws.merge(spec, "main", "Merge mine"), await ws.pushForReview(spec, "main")]) {
        expect(r.status).toBe("uncommitted");
        expect((r as { files: string[] }).files.slice().sort()).toEqual(files);
        expect((r as { foreign?: string[] }).foreign).toBeUndefined();
      }
      expect(git(mine.path, "status", "--porcelain")).toBe(before.status);
      expect(git(mine.path, "ls-files", "--stage")).toBe(before.staged);
      expect(readFileSync(path.join(mine.path, "app.txt"), "utf8")).toBe(before.app);
      expect(files.filter((f) => f.startsWith("bad")).map((f) => existsSync(path.join(mine.path, f)))).toEqual(before.bad);
    });
  }

  it("without a reflog to tell an undo from a stale copy, names the files as both and moves nothing", async () => {
    const { ws, spec, mine, files } = await copyWithBadCommits(2);
    undo(mine.path, 2, "revert");
    rmSync(path.join(mine.path, ".git", "logs"), { recursive: true, force: true });
    const before = {
      status: git(mine.path, "status", "--porcelain"),
      staged: git(mine.path, "ls-files", "--stage"),
      app: readFileSync(path.join(mine.path, "app.txt"), "utf8"),
      bad: files.filter((f) => f.startsWith("bad")).map((f) => existsSync(path.join(mine.path, f))),
    };
    const d = await ws.diff(spec);
    expect(d.uncommitted?.files.slice().sort()).toEqual(files);
    expect((d.uncommitted?.foreign ?? []).slice().sort()).toEqual(files);
    expect(git(mine.path, "status", "--porcelain")).toBe(before.status);
    expect(git(mine.path, "ls-files", "--stage")).toBe(before.staged);
    for (const r of [await ws.merge(spec, "main", "Merge mine"), await ws.pushForReview(spec, "main")]) {
      expect(r.status).toBe("uncommitted");
      expect((r as { files: string[] }).files.slice().sort()).toEqual(files);
      expect((r as { foreign?: string[] }).foreign?.slice().sort()).toEqual(files);
    }
    expect(git(mine.path, "status", "--porcelain")).toBe(before.status);
    expect(git(mine.path, "ls-files", "--stage")).toBe(before.staged);
    expect(readFileSync(path.join(mine.path, "app.txt"), "utf8")).toBe(before.app);
    expect(files.filter((f) => f.startsWith("bad")).map((f) => existsSync(path.join(mine.path, f)))).toEqual(before.bad);
  });
});

describe("a staged undo in a re-made copy or after a branch move in the copy (BOS-4619)", () => {
  for (const n of [1, 2] as const) {
    it(`a copy released and made again, with ${n} commit(s) undone, refuses the undo and moves nothing`, async () => {
      const { ws, spec, mine, files, bare } = await copyWithBadCommits(n);
      expect((await ws.release(spec)).savedPatch).toBe(false);
      await ws.ensure(spec);
      undo(mine.path, n, "restore");
      await expectRefused(ws, spec, bare, mine, files, true);
    });
  }

  it("a staged undo saved as a patch at release, put back and staged in the new copy, is refused", async () => {
    const { ws, spec, mine, files, bare } = await copyWithBadCommits(2);
    undo(mine.path, 2, "revert");
    expect((await ws.release(spec)).savedPatch).toBe(true);
    await ws.ensure(spec);
    git(mine.path, "add", "-A");
    await expectRefused(ws, spec, bare, mine, files, true);
  });

  it("a staged undo of a merge commit made in the copy is refused", async () => {
    const { ws, spec, mine, bare, seed } = await copyWithBadCommits(1);
    writeFileSync(path.join(seed, "incoming.txt"), "from main\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "main moves");
    git(seed, "push", "-q", "origin", "HEAD:main");
    git(mine.path, "fetch", "-q", bare, "main");
    git(mine.path, "merge", "-q", "--no-ff", "-m", "merge main", "FETCH_HEAD");
    git(mine.path, "restore", "--source=HEAD~1", "--staged", "--worktree", ".");
    await expectRefused(ws, spec, bare, mine, ["incoming.txt"], true);
  });

  it("a staged undo of a fast-forward merge made in the copy is refused", async () => {
    const { ws, spec, mine, bare, seed } = await copyWithBadCommits(0);
    writeFileSync(path.join(seed, "incoming.txt"), "from main\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "main moves");
    git(seed, "push", "-q", "origin", "HEAD:main");
    git(mine.path, "fetch", "-q", bare, "main");
    git(mine.path, "merge", "-q", "FETCH_HEAD");
    git(mine.path, "restore", "--source=HEAD~1", "--staged", "--worktree", ".");
    await expectRefused(ws, spec, bare, mine, ["incoming.txt"], true);
  });

  it("a staged undo after a merge attempt moved a stale copy up is refused", async () => {
    const { ws, spec, mine, bare } = await copyWithBadCommits(0);
    moveBranchExternally(mine.path, mine.branch, "newer.txt");
    expect((await ws.merge(spec, "main", "Merge mine")).status).toBe("merged");
    expect(git(mine.path, "status", "--porcelain")).toBe("");
    expect(existsSync(path.join(mine.path, "newer.txt"))).toBe(true);
    git(mine.path, "restore", "--source=HEAD~1", "--staged", "--worktree", ".");
    await expectRefused(ws, spec, bare, mine, ["newer.txt"], true);
  });
});
