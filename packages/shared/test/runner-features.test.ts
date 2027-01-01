// BOS-3402: the runner capability names a runner announces in hello.features (row 174 of the untested-helpers sweep).
import { describe, expect, it } from "vitest";
import { RUNNER_FEATURES } from "../src/protocol.js";

// Pinned as RUNNER_FEATURES is on origin/main (89659cc50): 21 names, unchanged since the sweep at d6fbbdb51.
// BOS-3379 adds "antigravity" (22): the runner can sign in to and run Google's agy.
// BOS-4470 adds "trial-merge" (23): the runner answers workspace.trialMerge.
// BOS-3681 adds "branch-state" (24): the runner answers workspace.branchState without reopening or diffing a copy.
// BOS-4508 adds "opencode-store-usage" (25): the runner counts OpenCode runs from OpenCode's own store.
// BOS-4618 adds "opencode-store-per-run" (26): the runner sends a per-run storeCounted mark on run.ended.
// BOS-4885 adds "chatgpt-signin" (27): the runner can sign in with ChatGPT and keeps the login.
// BOS-4886 adds "chatgpt-plan-auth" (28): the runner can run Codex on the ChatGPT plan's 1-hour access token.
// BOS-4700 adds "verify-commit" (29): the runner runs workspace.verify in a fresh clone of its commit.
// BOS-5077 adds "claude-pack-watch" (30): the runner notices Claude Code becoming ready and clears the hold.
// BOS-4661 adds "diff-path" (31): workspace.diff can return one file's diff.
// BOS-3670 adds "instruction-files" (32): the runner lists and holds a project's own agent instruction files.
const KNOWN_FEATURES = [
  "review-copy",
  "addons",
  "carried-check",
  "fence",
  "check-jobs",
  "clash-check",
  "signoff-covers",
  "deploy-tag",
  "ci-publish",
  "merge-base",
  "merge-conflicts",
  "merge-pin",
  "check-bundle",
  "ci-publish-scan",
  "main-log",
  "merge-carry",
  "merge-refresh",
  "secret-scan",
  "ci-publish-main-workflows",
  "branch-head",
  "branch-state",
  "migration-adopt",
  "instruction-files",
  "instruction-checkout",
  "diff-path",
  "antigravity",
  "trial-merge",
  "opencode-store-usage",
  "opencode-store-per-run",
  "chatgpt-signin",
  "chatgpt-plan-auth",
  "verify-commit",
  "claude-pack-watch",
] as const;

describe("RUNNER_FEATURES", () => {
  it("lists exactly the capability names the server and runner agree on", () => {
    expect(RUNNER_FEATURES).toEqual([...KNOWN_FEATURES]);
  });

  it("has no duplicate names, so each capability is announced once", () => {
    expect(new Set(RUNNER_FEATURES).size).toBe(RUNNER_FEATURES.length);
  });

  it("uses lowercase kebab-case, which is the wire form the server compares against", () => {
    for (const feature of RUNNER_FEATURES) {
      expect(feature).toMatch(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/);
    }
  });

  it("only holds known names, so a typo or a stray extra is caught", () => {
    expect([...RUNNER_FEATURES].sort()).toEqual([...KNOWN_FEATURES].sort());
    for (const feature of RUNNER_FEATURES) {
      expect(KNOWN_FEATURES).toContain(feature);
    }
  });
});
