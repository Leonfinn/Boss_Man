// BOS-1231: a ticket's copy that fell behind its own branch. On 11 Nov Basil (BOS-1128) and Rosalie (BOS-1130) checked
// their ticket's branch out in another ticket's folder, fast-forwarded it to main and committed there. Their own folders
// still pointed at the branch but kept the old base's files, so `git status` there listed main's newer files (and their
// own test file as deleted), and the merge told them to commit all of it. Real git, a bare origin, clone copies: a clone
// can't check out another ticket's branch (BOS-344 removed the worktrees that could), so the same shape, a copy whose
// branch moved ahead while its index and files stayed put, is made here by moving the branch with plumbing.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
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

const ids = { project: "11111111-1111-4111-8111-111111111111", mine: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };

/**
 * The shape: ticket "mine" has a copy; main then moves; mine's branch is moved to main's tip plus a test commit while
 * its folder keeps the old base's files and index (what committing from another ticket's folder did, BOS-1128).
 */
async function staleCopy() {
  const bare = tmp("bm-origin-");
  git(bare, "init", "-q", "--bare", "-b", "main");
  const seed = tmp("bm-seed-");
  git(seed, "clone", "-q", bare, ".");
  writeFileSync(path.join(seed, "app.txt"), "app v1\n");
  writeFileSync(path.join(seed, "launcher.ts"), "launcher v1\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "init");
  git(seed, "push", "-q", "origin", "HEAD:main");

  const ws = new Workspaces(tmp("bm-ws-root-"));
  const spec = { projectId: ids.project, ticketId: ids.mine, repoUrl: bare, baseRef: "main" };
  const mine = await ws.ensure(spec);

  // Other tickets merge into main: a changed file and a new one.
  writeFileSync(path.join(seed, "launcher.ts"), "launcher v2\n");
  writeFileSync(path.join(seed, "check-limit.ts"), "new on main\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "other tickets' work");
  git(seed, "push", "-q", "origin", "HEAD:main");
  await ws.ensure(spec); // run start: the shared repo fetches main, and the copy gets origin/main

  // Mine's branch moves to main's tip plus a test commit, built in a scratch index so the folder's index and files stay.
  const scratch = tmp("bm-index-");
  const withIndex = (...args: string[]) => execFileSync("git", args, { cwd: mine.path, encoding: "utf8", env: { ...ENV, GIT_INDEX_FILE: path.join(scratch, "index") } }).trim();
  writeFileSync(path.join(scratch, "plan.test.ts"), "test\n");
  withIndex("read-tree", "origin/main");
  withIndex("update-index", "--add", "--cacheinfo", `100644,${git(mine.path, "hash-object", "-w", path.join(scratch, "plan.test.ts"))},plan.test.ts`);
  const commit = git(mine.path, "commit-tree", withIndex("write-tree"), "-p", "origin/main", "-m", "Tests (BOS-1128)");
  git(mine.path, "update-ref", `refs/heads/bossman/${ids.mine}`, commit);
  return { bare, ws, spec, mine };
}

describe("a ticket's copy behind its own branch (BOS-1231)", () => {
  it("today's code would list main's files as uncommitted; the copy is brought up to its branch and the merge goes on", async () => {
    const { bare, ws, spec, mine } = await staleCopy();
    // The false list as the author was sent it: main's files and the ticket's own test, none of it uncommitted work.
    const shown = git(mine.path, "status", "--porcelain").split("\n").map((l) => l.slice(3)).sort();
    expect(shown).toEqual(["check-limit.ts", "launcher.ts", "plan.test.ts"]);

    const r = await ws.merge(spec, "main", "Merge mine");
    expect(r.status).toBe("merged");
    expect(git(bare, "show", "main:plan.test.ts")).toBe("test");
    expect(git(bare, "show", "main:launcher.ts")).toBe("launcher v2");
    // The folder now matches its branch: nothing left for anyone to commit.
    expect(git(mine.path, "status", "--porcelain")).toBe("");
    expect(git(mine.path, "rev-parse", "HEAD")).toBe(git(bare, "rev-parse", "main^2"));
    expect((await ws.diff(spec)).uncommitted).toEqual({ files: [] });
  });

  it("a stale copy with the author's own new file: moved up, and only that file is theirs to commit", async () => {
    const { ws, spec, mine } = await staleCopy();
    writeFileSync(path.join(mine.path, "draft.ts"), "the author's own, never committed\n");
    expect(await ws.merge(spec, "main", "Merge mine")).toEqual({ status: "uncommitted", files: ["draft.ts"] });
    expect(git(mine.path, "status", "--porcelain")).toBe("?? draft.ts");
  });

  it("a stale copy that can't be moved up safely: the moved-on files are never offered to the author, and nothing is touched", async () => {
    const { bare, ws, spec, mine } = await staleCopy();
    // An edit to a file the branch moved on: the switch would overwrite it, so git refuses.
    writeFileSync(path.join(mine.path, "launcher.ts"), "edited in the stale copy\n");
    writeFileSync(path.join(mine.path, "draft.ts"), "the author's own\n");
    const before = { main: git(bare, "rev-parse", "main"), status: git(mine.path, "status", "--porcelain"), index: git(mine.path, "ls-files", "--stage") };
    const split = (x: { files?: string[]; foreign?: string[] }) => ({ files: (x.files ?? []).slice().sort(), foreign: (x.foreign ?? []).slice().sort() });
    const want = { files: ["draft.ts", "launcher.ts"], foreign: ["check-limit.ts", "plan.test.ts"] };
    const r = await ws.merge(spec, "main", "Merge mine");
    expect(r.status).toBe("uncommitted");
    expect(split(r as { files?: string[]; foreign?: string[] })).toEqual(want);
    expect(git(bare, "rev-parse", "main")).toBe(before.main);
    expect(git(mine.path, "status", "--porcelain")).toBe(before.status);
    expect(git(mine.path, "ls-files", "--stage")).toBe(before.index);
    // The same split for a pull request push, and the server-queued prepare.
    expect(split((await ws.pushForReview(spec, "main")) as { files?: string[]; foreign?: string[] })).toEqual(want);
    expect(split((await ws.merge(spec, "main", "Merge mine", {}, { phase: "prepare" })) as { files?: string[]; foreign?: string[] })).toEqual(want);
    // And the read-only diff lists the same split for the move to review and the review tool (BOS-4619), leaving the copy alone.
    const d = await ws.diff(spec);
    expect(split(d.uncommitted ?? {})).toEqual(want);
    expect(git(mine.path, "status", "--porcelain")).toBe(before.status);
    expect(git(mine.path, "ls-files", "--stage")).toBe(before.index);
  });

  it("a plain stale copy read by diff() is left untouched and its moved-on files are never offered to the author", async () => {
    const { ws, spec, mine } = await staleCopy();
    const before = { status: git(mine.path, "status", "--porcelain"), index: git(mine.path, "ls-files", "--stage"), head: git(mine.path, "rev-parse", "HEAD") };
    const d = await ws.diff(spec);
    expect(d.uncommitted?.files).toEqual([]);
    expect((d.uncommitted?.foreign ?? []).slice().sort()).toEqual(["check-limit.ts", "launcher.ts", "plan.test.ts"]);
    expect(git(mine.path, "status", "--porcelain")).toBe(before.status);
    expect(git(mine.path, "ls-files", "--stage")).toBe(before.index);
    expect(git(mine.path, "rev-parse", "HEAD")).toBe(before.head);
  });

  it("an unstaged change listed first keeps its whole path", async () => {
    const { ws, spec, mine } = await staleCopy();
    await ws.merge(spec, "main", "Merge mine"); // brings the copy up to date
    writeFileSync(path.join(mine.path, "app.txt"), "edited, not committed\n");
    // `git status` prints " M app.txt"; the runner's git trims that leading space, which cut the old list to "pp.txt".
    expect(await ws.merge(spec, "main", "again")).toEqual({ status: "uncommitted", files: ["app.txt"] });
  });
});
