// BOS-3262: what the move to review's quick check did in a repo with no scripts/check-quick.sh. Before BOS-3262 the
// server sent that script by name for every project (check-request.ts), so in another company's repo the job ran the
// command below. This runs it, as the dispatcher sends a pre-review job, in a throwaway repo without the script: the
// shell can't find it (exit 127), the job fails, the ticket is sent back, and quickCheckRefusal then refuses every
// move to review of that head. The server now sends the project's check command, or none (no job, a line on the ticket).
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Workspaces } from "../src/workspace.js";

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();
const projectId = "11111111-1111-4111-8111-111111111111";

const dirs: string[] = [];
const tmp = (prefix: string) => {
  const d = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); // retries: git's detached auto-maintenance can still be writing (ENOTEMPTY)
});

/** A repo like another company's: a README and a package.json, no scripts/ folder. */
function otherCompanyRepo() {
  const bare = tmp("bm-noscript-origin-");
  git(bare, "init", "-q", "--bare", "-b", "main");
  const seed = tmp("bm-noscript-seed-");
  git(seed, "clone", "-q", bare, ".");
  writeFileSync(path.join(seed, "README.md"), "A site\n");
  writeFileSync(path.join(seed, "package.json"), '{ "name": "site", "scripts": { "test": "node -e 0" } }\n');
  git(seed, "add", ".");
  git(seed, "commit", "-qm", "init");
  git(seed, "push", "-q", "origin", "HEAD:main");
  const root = tmp("bm-noscript-root-");
  mkdirSync(path.join(root, "repos"), { recursive: true });
  git(root, "clone", "-q", "--bare", bare, path.join(root, "repos", `${projectId}.git`));
  return { root, commit: git(seed, "rev-parse", "HEAD") };
}

describe("a pre-review check in a repo with no scripts/check-quick.sh (BOS-3262)", () => {
  it("the old default command fails with 127 (not found), so the check could never pass", async () => {
    const { root, commit } = otherCompanyRepo();
    const ws = new Workspaces(root, process.env, undefined, undefined, { level: "unavailable" });
    const jobId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    // The command exactly as check-dispatcher.ts sent a pre-review job with no project command.
    const r = await ws.runCommitCheck({ projectId, jobId, commit }, "export BOSSMAN_PRE_REVIEW_CHECK=1; scripts/check-quick.sh", 60_000);
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).toBe(127);
    expect(r.output).toMatch(/scripts\/check-quick\.sh.*not found/);
  });
});
