// BOS-4619: a staged undo of the last commit looks in git exactly like a copy that fell one commit behind its branch.
// Reading its diff must not move the copy (that silently drops the undo), must leave the index and files untouched,
// and must name the files as uncommitted so the move to review refuses them.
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

async function copyWithLastCommit() {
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
  writeFileSync(path.join(mine.path, "app.txt"), "vulnerable\n");
  writeFileSync(path.join(mine.path, "bad.txt"), "bad\n");
  git(mine.path, "add", ".");
  git(mine.path, "commit", "-qm", "bad change");
  return { ws, spec, mine };
}

describe("diff() on a staged undo of the last commit (BOS-4619)", () => {
  for (const form of ["git revert --no-commit HEAD", "git restore --source=HEAD~1 --staged --worktree ."] as const) {
    it(`${form}: leaves the files, status and index untouched and lists the files`, async () => {
      const { ws, spec, mine } = await copyWithLastCommit();
      if (form.startsWith("git revert")) git(mine.path, "revert", "--no-commit", "HEAD");
      else git(mine.path, "restore", "--source=HEAD~1", "--staged", "--worktree", ".");

      const indexFile = path.join(mine.path, ".git", "index");
      const before = {
        status: git(mine.path, "status", "--porcelain"),
        staged: git(mine.path, "ls-files", "--stage"),
        index: readFileSync(indexFile),
        app: readFileSync(path.join(mine.path, "app.txt"), "utf8"),
        badExists: existsSync(path.join(mine.path, "bad.txt")),
      };
      expect(before.status).toContain("app.txt");
      expect(before.app).toBe("safe\n");
      expect(before.badExists).toBe(false);

      const d = await ws.diff(spec);
      expect(d.uncommitted?.files.sort()).toEqual(["app.txt", "bad.txt"]);

      expect(git(mine.path, "status", "--porcelain")).toBe(before.status);
      expect(git(mine.path, "ls-files", "--stage")).toBe(before.staged);
      expect(readFileSync(indexFile)).toEqual(before.index);
      expect(readFileSync(path.join(mine.path, "app.txt"), "utf8")).toBe(before.app);
      expect(existsSync(path.join(mine.path, "bad.txt"))).toBe(before.badExists);
    });
  }

  it("merge and push leave a staged undo untouched and refuse it instead of moving the copy up", async () => {
    const { ws, spec, mine } = await copyWithLastCommit();
    git(mine.path, "revert", "--no-commit", "HEAD");
    const before = { status: git(mine.path, "status", "--porcelain"), app: readFileSync(path.join(mine.path, "app.txt"), "utf8"), badExists: existsSync(path.join(mine.path, "bad.txt")) };
    for (const r of [await ws.merge(spec, "main", "Merge mine"), await ws.pushForReview(spec, "main")]) {
      expect(r.status).toBe("uncommitted");
      expect((r as { files: string[] }).files.slice().sort()).toEqual(["app.txt", "bad.txt"]);
      expect((r as { foreign?: string[] }).foreign?.slice().sort()).toEqual(["app.txt", "bad.txt"]);
    }
    expect(git(mine.path, "status", "--porcelain")).toBe(before.status);
    expect(readFileSync(path.join(mine.path, "app.txt"), "utf8")).toBe(before.app);
    expect(existsSync(path.join(mine.path, "bad.txt"))).toBe(before.badExists);
  });
});
