// BOS-2877 / BOS-4461: a queued check's time limit is per finished step, with a hard cap, so a slow host is not mistaken for a stuck check.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CHECK_CAP_FACTOR, createStepWatch, finishesStep, stepLimitMs } from "../src/check-clock.js";
import { retryRemoveFolder } from "../src/retry-remove-folder.js";
import { Workspaces } from "../src/workspace.js";

const MIN = 60_000;
const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();
const projectId = "11111111-1111-4111-8111-111111111111";

describe("finishesStep", () => {
  it("sees PASS, FAIL and SKIP lines, also after other output in the chunk", () => {
    expect(finishesStep("PASS  typecheck @boss-man/server\n")).toBe(true);
    expect(finishesStep("      tests: 3m, still running\nFAIL  x (exit 1)\n")).toBe(true);
    expect(finishesStep("SKIP  heavy phase\n")).toBe(true);
    expect(finishesStep("PASS check-all:test:server\n")).toBe(true);
  });
  it("sees check-all finished and skipped step lines (BOS-4461)", () => {
    expect(finishesStep("check-all: step test:server took 2147s (exit 0, at 05:16:03 UTC)\n")).toBe(true);
    expect(finishesStep("output line\ncheck-all: step shellcheck took 33s (exit 0, at 05:16:36 UTC)\n")).toBe(true);
    expect(finishesStep("check-all: step shell-tests skipped\n")).toBe(true);
  });
  it("ignores progress lines, budget/cpu notes, and words inside a line", () => {
    expect(finishesStep("      tests related to server: 6m, still running\n")).toBe(false);
    expect(finishesStep("the PASS  was logged\n")).toBe(false);
    expect(finishesStep("PASSING\n")).toBe(false);
    expect(finishesStep("PASS: all 15 host-deployer watchman scenarios passed\n")).toBe(false);
    expect(finishesStep("check-all: budget test:server 840s: over by 1307s (a note, not a failure)\n")).toBe(false);
    expect(finishesStep("check-all: killed by signal TERM\n")).toBe(false);
  });
});

describe("createStepWatch", () => {
  it("detects step lines split across stdout chunks", () => {
    const w = createStepWatch();
    expect(w.feed("check-all: step test:server ")).toBe(false);
    expect(w.feed("took 2147s (exit 0, at 05:16:03 UTC)\n")).toBe(true);
    expect(w.feed("PAS")).toBe(false);
    expect(w.feed("S  typecheck @boss-man/server\n")).toBe(true);
    expect(w.feed("plain output\n")).toBe(false);
  });
});

describe("stepLimitMs", () => {
  it("gives the whole per-step limit early in the check", () => {
    expect(stepLimitMs({ now: 10 * MIN, slotTakenAt: 0, limitMs: 30 * MIN })).toBe(30 * MIN);
  });
  it("keeps going past the old single limit when steps finish (the 19:14 case: 31 minutes in)", () => {
    expect(stepLimitMs({ now: 31 * MIN, slotTakenAt: 0, limitMs: 30 * MIN })).toBe(29 * MIN); // the cap (60 min) is 29 min away, so more than the old single limit allowed
  });
  it("cuts the step limit to what is left of the hard cap", () => {
    const cap = CHECK_CAP_FACTOR * 30 * MIN;
    expect(stepLimitMs({ now: cap - 5 * MIN, slotTakenAt: 0, limitMs: 30 * MIN })).toBe(5 * MIN);
    expect(stepLimitMs({ now: cap + MIN, slotTakenAt: 0, limitMs: 30 * MIN })).toBe(0);
  });
});

describe("runCommitCheck step-clock wiring (BOS-4461)", () => {
  const dirs: string[] = [];
  const tmp = (prefix: string) => {
    const d = mkdtempSync(path.join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };
  afterEach(async () => {
    for (const d of dirs.splice(0)) await retryRemoveFolder(d);
  });

  function setupRepo() {
    const bare = tmp("bm-clk-origin-");
    git(bare, "init", "-q", "--bare", "-b", "main");
    const seed = tmp("bm-clk-seed-");
    git(seed, "clone", "-q", bare, ".");
    writeFileSync(path.join(seed, "README.md"), "hi\n");
    git(seed, "add", ".");
    git(seed, "commit", "-qm", "init");
    git(seed, "push", "-q", "origin", "HEAD:main");
    const root = tmp("bm-clk-root-");
    mkdirSync(path.join(root, "repos"), { recursive: true });
    git(root, "clone", "-q", "--bare", bare, path.join(root, "repos", `${projectId}.git`));
    return { ws: new Workspaces(root, process.env), commit: git(seed, "rev-parse", "HEAD") };
  }

  it("lets a full check outrun the single-step limit when check-all step lines keep finishing (including chunk splits)", async () => {
    const { ws, commit } = setupRepo();
    // Each step sleeps 0.7 s (~2.1 s total > 1.5 s per-step limit, < 3.0 s hard cap).
    // Without BOS-4461, check-all step lines never restarted the clock and this was killed by SIGTERM at 1.5 s.
    const cmd = [
      'echo "check-all: slot taken, running the checks (the server holds the slots; no lock files)"',
      "sleep 0.7",
      'echo "check-all: step test:web took 1s (exit 0, at 04:40:00 UTC)"',
      "sleep 0.7",
      // Split across two writes to pin line-buffered detection.
      "printf 'check-all: step test:server '",
      "sleep 0.1",
      "printf 'took 2147s (exit 0, at 05:16:03 UTC)\\n'",
      "sleep 0.7",
      'echo "check-all: step shell-tests took 1s (exit 0, at 05:28:00 UTC)"',
    ].join("; ");
    const r = await ws.runCommitCheck({ projectId, jobId: "11111111-1111-4111-8111-111111111112", commit }, cmd, 1500, {});
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).toBe(0);
    expect(r.ok).toBe(true);
  });

  it("still stops a single hanging step at the per-step limit", async () => {
    const { ws, commit } = setupRepo();
    const cmd = 'echo "check-all: slot taken, running the checks (the server holds the slots; no lock files)"; sleep 10';
    const r = await ws.runCommitCheck({ projectId, jobId: "11111111-1111-4111-8111-111111111113", commit }, cmd, 700, {});
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(true);
  });

  it("still enforces the hard cap even when steps keep printing", async () => {
    const { ws, commit } = setupRepo();
    const cmd =
      'echo "check-all: slot taken, running the checks (the server holds the slots; no lock files)"; ' +
      'i=0; while [ "$i" -lt 30 ]; do sleep 0.25; echo "check-all: step s$i took 1s (exit 0, at 00:00:00 UTC)"; i=$((i+1)); done';
    const r = await ws.runCommitCheck({ projectId, jobId: "11111111-1111-4111-8111-111111111114", commit }, cmd, 700, {});
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(true);
  });
});
