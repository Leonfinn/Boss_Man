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
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
  return { ws, spec, mine, files: files.sort() };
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
