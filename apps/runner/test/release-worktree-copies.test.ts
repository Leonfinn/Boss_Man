// BOS-3062: old worktree-style copies of finished tickets must be released like clones are, and the hourly
// housekeeping must deal with every worktree-style copy that is left (or say why it can't).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { branchFor, isClone, Workspaces } from "../src/workspace.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();

function remote() {
  const dir = mkdtempSync(path.join(tmpdir(), "bm-remote-"));
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(path.join(dir, "README.md"), "v1\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "v1");
  return dir;
}

const ids = { project: "11111111-1111-4111-8111-111111111111", a: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" };
// Housekeeping leaves a copy used in the last hour alone, so these passes run two hours on.
const LATER = () => Date.now() + 2 * 3_600_000;

async function setup() {
  const repoUrl = remote();
  const root = mkdtempSync(path.join(tmpdir(), "bm-ws-root-"));
  const ws = new Workspaces(root, { ...process.env, BOSSMAN_TICKET_COPIES: "worktree" });
  const spec = { projectId: ids.project, ticketId: ids.a, repoUrl, baseRef: "main" };
  const dev = await ws.ensure(spec);
  expect(isClone(dev.path)).toBe(false);
  writeFileSync(path.join(dev.path, "work.txt"), "uncommitted\n");
  const adminRoot = path.join(ws.repoDir(ids.project), "worktrees");
  return { ws, spec, dev, adminRoot };
}

describe("releasing worktree-style copies (BOS-3062)", () => {
  it("releases a copy whose worktree is locked, saving its uncommitted work first", async () => {
    const s = await setup();
    git(s.ws.repoDir(ids.project), "worktree", "lock", "--reason", "left over", s.dev.path);
    expect(await s.ws.release(s.spec)).toEqual({ savedPatch: true });
    expect(existsSync(s.dev.path)).toBe(false);
    expect(s.ws.savedPatch(ids.a)).toContain("work.txt");
    expect(git(s.ws.repoDir(ids.project), "branch", "--list", branchFor(ids.a))).toContain(ids.a);
  });

  it("releases the ticket's copy even when its review copy is locked", async () => {
    const s = await setup();
    const review = await s.ws.ensureReview({ ...s.spec, review: true });
    git(s.ws.repoDir(ids.project), "worktree", "lock", "--reason", "left over", review.path);
    await s.ws.release(s.spec);
    expect(existsSync(review.path)).toBe(false);
    expect(existsSync(s.dev.path)).toBe(false);
  });
});

describe("housekeeping of worktree-style copies (BOS-3062)", () => {
  it("turns a worktree copy into a clone in place, work kept, and reports it", async () => {
    const s = await setup();
    // Used a moment ago: left for a later pass, in case an agent is working in it.
    expect((await s.ws.housekeeping()).worktreeCopies).toEqual({ converted: [], stuck: [] });
    expect(isClone(s.dev.path)).toBe(false);
    const report = await s.ws.housekeeping(LATER());
    expect(isClone(s.dev.path)).toBe(true);
    expect(readFileSync(path.join(s.dev.path, "work.txt"), "utf8")).toBe("uncommitted\n");
    expect(report.worktreeCopies).toEqual({ converted: [ids.a], stuck: [] });
  });

  it("converts a locked copy and a review copy too", async () => {
    const s = await setup();
    const review = await s.ws.ensureReview({ ...s.spec, review: true });
    git(s.ws.repoDir(ids.project), "worktree", "lock", "--reason", "left over", s.dev.path);
    const report = await s.ws.housekeeping(LATER());
    expect(report.worktreeCopies?.stuck).toEqual([]);
    expect(isClone(s.dev.path)).toBe(true);
    expect(isClone(review.path)).toBe(true);
  });

  it("names a copy it can confirm as a worktree of the repo, and deletes nothing", async () => {
    const s = await setup();
    const admin = path.join(s.adminRoot, readdirSync(s.adminRoot)[0]!);
    writeFileSync(path.join(admin, "commondir"), "/nowhere\n");
    const report = await s.ws.housekeeping(LATER());
    expect(existsSync(path.join(s.dev.path, "work.txt"))).toBe(true);
    expect(isClone(s.dev.path)).toBe(false);
    expect(report.worktreeCopies?.stuck).toEqual([{ ticketId: ids.a, kind: "ticket", reason: expect.stringContaining("can confirm") }]);
  });

  it("lists a release that failed in the disk report until it works", async () => {
    const s = await setup();
    const admin = path.join(s.adminRoot, readdirSync(s.adminRoot)[0]!);
    writeFileSync(path.join(admin, "commondir"), "/nowhere\n");
    await expect(s.ws.release(s.spec)).rejects.toThrow(/can confirm/);
    expect((await s.ws.housekeeping()).releaseFailures).toEqual([{ ticketId: ids.a, reason: expect.stringContaining("can confirm") }]);
    writeFileSync(path.join(admin, "commondir"), "../..\n");
    await s.ws.release(s.spec);
    expect((await s.ws.housekeeping()).releaseFailures).toEqual([]);
  });
});
