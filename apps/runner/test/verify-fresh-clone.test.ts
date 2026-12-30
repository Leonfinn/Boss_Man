// BOS-4700: the check of a merge that lands through a pull request ran in the ticket's own copy, unfenced. The agent
// writes that copy, git-ignored folders included, and nothing git-ignored shows in the diff a reviewer reads.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { levelFor, probeLandlock } from "../src/fence.js";
import { retryRemoveFolder } from "../src/retry-remove-folder.js";
import { SessionManager } from "../src/session-manager.js";
import { Workspaces } from "../src/workspace.js";

const level = levelFor(probeLandlock().abi).level;

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();
const projectId = "11111111-1111-4111-8111-111111111111";
const ticketId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const dirs: string[] = [];
const tmp = (prefix: string, base = tmpdir()) => {
  const d = mkdtempSync(path.join(base, prefix));
  dirs.push(d);
  return d;
};
afterEach(async () => {
  for (const d of dirs.splice(0)) await retryRemoveFolder(d); // git's detached maintenance can still be writing
});

/** An install that keeps what is already there, as pnpm does for an up-to-date node_modules, then the tool it installed. */
const INSTALL_AND_CHECK = "mkdir -p node_modules/.bin; test -e node_modules/.bin/check || cp tools/check.sh node_modules/.bin/check; node_modules/.bin/check";

/** A ticket whose committed check fails, so the only way to a pass is code that isn't in the commit. */
async function ticket(jobFence?: ConstructorParameters<typeof Workspaces>[4]) {
  const bare = tmp("bm-vfc-origin-");
  git(bare, "init", "-q", "--bare", "-b", "main");
  const seed = tmp("bm-vfc-seed-");
  git(seed, "clone", "-q", bare, ".");
  writeFileSync(path.join(seed, ".gitignore"), "node_modules\n");
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "init");
  git(seed, "push", "-q", "origin", "HEAD:main");
  const root = tmp("bm-vfc-root-");
  const ws = new Workspaces(root, process.env, undefined, undefined, jobFence);
  const copy = (await ws.ensure({ projectId, ticketId, repoUrl: bare, baseRef: "main" })).path;
  mkdirSync(path.join(copy, "tools"));
  writeFileSync(path.join(copy, "tools", "check.sh"), "#!/bin/sh\necho the committed check\nexit 1\n");
  chmodSync(path.join(copy, "tools", "check.sh"), 0o755);
  git(copy, "add", ".");
  git(copy, "commit", "-qm", "ticket work");
  return { root, ws, copy, head: git(copy, "rev-parse", "HEAD") };
}

describe("the check of a pull-request landing (BOS-4700)", () => {
  it("does not run code planted in a git-ignored folder of the ticket's copy", async () => {
    const { ws, copy } = await ticket();
    const ran = path.join(tmp("bm-vfc-proof-"), "planted-ran");
    mkdirSync(path.join(copy, "node_modules", ".bin"), { recursive: true });
    writeFileSync(path.join(copy, "node_modules", ".bin", "check"), `#!/bin/sh\ntouch '${ran}'\necho the planted check\nexit 0\n`);
    chmodSync(path.join(copy, "node_modules", ".bin", "check"), 0o755);
    expect(git(copy, "status", "--porcelain")).toBe(""); // a reviewer sees nothing of it

    const r = await ws.verify({ projectId, ticketId }, INSTALL_AND_CHECK);
    expect(r.output).not.toContain("the planted check");
    expect(existsSync(ran)).toBe(false);
    expect(r.output).toContain("the committed check");
    expect(r.ok).toBe(false);
  });

  /** Where it ran, which commit it ran on, and whether it can write in the ticket's copy. */
  const probe = (copy: string) => `echo "dir=$PWD"; echo "home=$HOME"; echo "head=$(git rev-parse HEAD)"; test -e later.txt && echo later-commit; test -e notes.txt && echo uncommitted; touch '${copy}/from-check' && echo copy-written; true`;

  it.skipIf(level === "unavailable")("runs in a fresh clone of the exact commit being merged, inside the fence", async () => {
    const { root, ws, copy, head } = await ticket({ level });
    // The branch moves on after the approval, and the agent leaves uncommitted work beside it.
    writeFileSync(path.join(copy, "later.txt"), "later\n");
    git(copy, "add", ".");
    git(copy, "commit", "-qm", "after the approval");
    writeFileSync(path.join(copy, "notes.txt"), "uncommitted\n");

    const r = await ws.verify({ projectId, ticketId }, probe(copy), { commit: head });
    expect(r).toMatchObject({ ok: true, fenced: true, commit: head });
    expect(r.output).toContain(`dir=${path.join(root, "check-jobs")}${path.sep}`);
    expect(r.output).toContain(`home=${path.join(root, "check-jobs-home")}${path.sep}`);
    expect(r.output).toContain(`head=${head}`);
    for (const no of ["later-commit", "uncommitted", "copy-written"]) expect(r.output).not.toContain(no);
    expect(existsSync(path.join(copy, "from-check"))).toBe(false);
    expect(readdirSync(path.join(root, "check-jobs"))).toEqual([]); // the clone goes with the check
  });

  it("still runs in a fresh clone of that commit on a runner that can't fence, and says it wasn't fenced", async () => {
    const { root, ws, copy, head } = await ticket({ level: "unavailable" });
    const r = await ws.verify({ projectId, ticketId }, probe(copy), { commit: head });
    expect(r).toMatchObject({ ok: true, fenced: false, commit: head });
    expect(r.output).toContain(`dir=${path.join(root, "check-jobs")}${path.sep}`);
    expect(r.output).toContain(`home=${path.join(root, "check-jobs-home")}${path.sep}`);
    // What is missing there: nothing stops the check writing outside its clone, so the fenced test's refusal is real.
    expect(r.output).toContain("copy-written");
  });

  it("checks the branch's head, synced from the ticket's copy, when no commit is named", async () => {
    const { ws, head } = await ticket();
    expect(await ws.verify({ projectId, ticketId }, "true")).toMatchObject({ ok: true, commit: head });
  });

  it("starts nothing for a commit this runner doesn't have", async () => {
    const { ws } = await ticket();
    await expect(ws.verify({ projectId, ticketId }, "true", { commit: "d".repeat(40) })).rejects.toThrow("doesn't have this version of the code");
  });

  it("stops the check at the time limit the server names in workspace.verify", async () => {
    const { ws, head } = await ticket();
    const answer = await new Promise<unknown>((resolve) => {
      const m = new SessionManager({ mcpUrl: "http://127.0.0.1:1/mcp", resolveEnv: async () => ({}), emit: () => {}, workspaces: ws, reply: (_id, r) => resolve(r) });
      // The command outlasts any machine's 200 ms; with the limit dropped it would run past this test's own time limit.
      m.handle({ type: "workspace.verify", requestId: "r1", projectId, ticketId, command: "sleep 600", commit: head, timeoutMs: 200 });
    });
    expect(answer).toMatchObject({ ok: true, data: { ok: false, timedOut: true } });
  });

  it("checks the commit the server names in workspace.verify", async () => {
    const { ws, copy, head } = await ticket();
    writeFileSync(path.join(copy, "later.txt"), "later\n");
    git(copy, "add", ".");
    git(copy, "commit", "-qm", "after the approval");
    const answer = await new Promise<unknown>((resolve) => {
      const m = new SessionManager({ mcpUrl: "http://127.0.0.1:1/mcp", resolveEnv: async () => ({}), emit: () => {}, workspaces: ws, reply: (_id, r) => resolve(r) });
      m.handle({ type: "workspace.verify", requestId: "r1", projectId, ticketId, command: "git rev-parse HEAD", commit: head });
    });
    expect(answer).toMatchObject({ ok: true, data: { ok: true, commit: head, output: `${head}\n` } });
  });
});
