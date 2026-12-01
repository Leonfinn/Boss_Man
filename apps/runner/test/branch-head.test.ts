// BOS-3150: workspace.head, the runner's cheap read of a ticket's branch head for the server's sweeps. It must give the same
// commit as workspace.diff's `head` (the sweeps compare it with the checked commit), for a worktree copy and a clone copy,
// also once the copy is released, without rebuilding the copy, and say so when the ticket has no branch here at all.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const project = "11111111-1111-4111-8111-111111111111";
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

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

describe.each(["worktree", "clone"])("workspace.head on a %s copy (BOS-3150)", (copies) => {
  it("is the head workspace.diff reports, follows a new commit, and reads the branch once the copy is released", async () => {
    const bare = origin();
    const ws = new Workspaces(tmp("bm-ws-root-"), { ...process.env, BOSSMAN_TICKET_COPIES: copies });
    const info = await ws.ensure({ projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" });
    expect(await ws.head({ projectId: project, ticketId: A })).toBe((await ws.diff({ projectId: project, ticketId: A })).head);

    writeFileSync(path.join(info.path, "b.txt"), "2\n");
    git(info.path, "add", ".");
    git(info.path, "commit", "-qm", "work");
    const committed = git(info.path, "rev-parse", "HEAD");
    expect(await ws.head({ projectId: project, ticketId: A })).toBe(committed);
    expect((await ws.diff({ projectId: project, ticketId: A })).head).toBe(committed);

    await ws.release({ projectId: project, ticketId: A });
    expect(existsSync(info.path)).toBe(false);
    expect(await ws.head({ projectId: project, ticketId: A })).toBe(committed);
    // Read-only: the released copy is not rebuilt by the read.
    expect(existsSync(info.path)).toBe(false);
  });
});

it("says the ticket has no branch here when there is none", async () => {
  const bare = origin();
  const ws = new Workspaces(tmp("bm-ws-root-"), { ...process.env, BOSSMAN_TICKET_COPIES: "worktree" });
  await expect(ws.head({ projectId: project, ticketId: B })).rejects.toThrow(/no workspace or branch/);
  await ws.ensure({ projectId: project, ticketId: A, repoUrl: bare, baseRef: "main" });
  await expect(ws.head({ projectId: project, ticketId: B })).rejects.toThrow(/no workspace or branch/);
});
