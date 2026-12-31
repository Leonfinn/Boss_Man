import { describe, expect, it } from "vitest";
import { createStageTracker } from "../src/check-log.js";

describe("createStageTracker (BOS-1923)", () => {
  it("reads full-check step times and check-quick step gaps, across chunk splits, and says the full check ran", () => {
    const t = createStageTracker(0);
    t.feed("check-all: waiting for a free check slot\nPASS  merge che", 5_000);
    t.feed("ck\ncheck-all: slot taken, running the checks\n", 20_000);
    t.feed("FAIL  typecheck (exit 2)\n      FAIL  test/a.test.ts\n", 50_000);
    t.feed("\u001b[32mPASS\u001b[0m  related tests\ncheck-all: step in-memory-state took 7s (exit 0, at 10:00:00 UTC)\n", 110_000);
    expect(t.result()).toEqual({ full: true, stages: [{ name: "merge check", seconds: 20 }, { name: "runner slot wait", seconds: 0 }, { name: "typecheck", seconds: 30 }, { name: "related tests", seconds: 60 }, { name: "in-memory-state", seconds: 7 }], squeeze: [] });
  });

  // BOS-3814: a queued job is wrapped in check-slot.sh, so its wait comes first; that time and the squeeze were in no stage.
  it("records the runner slot wait (first one only) and the squeeze as stages", () => {
    const t = createStageTracker(1_000);
    t.feed("check-all: waiting for a free check slot (place 2 of 3, 3 run at once); about 9 min to go\n", 31_000);
    t.feed("check-all: slot taken, running the checks\n", 641_000);
    t.feed("PASS  merge check\n", 650_000);
    t.feed("check-all: slot taken, running the checks\n", 660_000); // a nested one: no second wait
    t.feed("PASS  related tests\n", 700_000);
    t.feed("SQUEEZE  ok  test/a.test.ts\ncheck-quick: squeeze (report only): 1 of 1 test files run on a slow CPU, 0 failed\n", 1_100_000);
    expect(t.result().stages).toEqual([
      { name: "runner slot wait", seconds: 640 },
      { name: "merge check", seconds: 9 },
      { name: "related tests", seconds: 40 },
      { name: "squeeze report", seconds: 400 },
    ]);
  });

  // BOS-4517: an 80-character label cap dropped "PASS  shell tests (N: files...)", so its minutes landed in the squeeze report.
  it("reads a long shell-tests PASS line (even split across chunks) as its own stage, not squeeze time", () => {
    const label = "shell tests (3: scripts/awk-interval.test.sh scripts/negated-redirect.test.sh scripts/shell-tests-needed.test.sh)";
    expect(label.length).toBeGreaterThan(100);
    const t = createStageTracker(0);
    t.feed("PASS  related tests\n", 10_000);
    t.feed(`PASS  ${label.slice(0, 50)}`, 200_000);
    t.feed(`${label.slice(50)}\n`, 310_000);
    t.feed("check-quick: squeeze (report only): 1 of 1 test files run on a slow CPU, 0 failed\n", 340_000);
    expect(t.result().stages).toEqual([
      { name: "related tests", seconds: 10 },
      { name: label.slice(0, 60), seconds: 300 },
      { name: "squeeze report", seconds: 30 },
    ]);
  });

  it("the no-lock line (the server holds the slots) follows setup, not a wait: no slot stage", () => {
    const t = createStageTracker(0);
    t.feed("check-all: slot taken, running the checks (the server holds the slots; no lock files)\n", 90_000);
    t.feed("PASS  typecheck\n", 100_000);
    expect(t.result().stages).toEqual([{ name: "typecheck", seconds: 10 }]);
  });

  // BOS-4296: BOS-4291 could not tell more test files from slower ones, because a stage carried only its seconds.
  it("attaches the test-file count to the step that follows it, and only that step", () => {
    const t = createStageTracker(0);
    t.feed("PASS  merge check\ncheck-quick: test files 12\nPASS  tests related to @boss-man/server changes\nPASS  build web\n", 30_000);
    t.feed("check-quick: test files 3\nFAIL  whole-repo tests (apps/web, 3 files) (exit 1)\n", 60_000);
    expect(t.result().stages).toEqual([
      { name: "merge check", seconds: 30 },
      { name: "tests related to @boss-man/server changes", seconds: 0, files: 12 },
      { name: "build web", seconds: 0 },
      { name: "whole-repo tests (apps/web, 3 files)", seconds: 30, files: 3 },
    ]);
  });

  it("records a related-test step skipped as too broad as its own zero-second stage that leaves the clock alone", () => {
    const t = createStageTracker(0);
    t.feed("SKIP related tests: too broad for a hand run or a pre-review check, the merge gate runs them (apps/server; CHECK_QUICK_FORCE_RELATED=1 runs them anyway)\n", 10_000);
    t.feed("INFO  the nearest tests run instead: 4\ncheck-quick: test files 4\nPASS  tests near @boss-man/server changes (4 files)\n", 70_000);
    expect(t.result().stages).toEqual([
      { name: "related tests (apps/server)", seconds: 0, files: 0, skipped: true },
      { name: "tests near @boss-man/server changes (4 files)", seconds: 70, files: 4 },
    ]);
  });

  it("a quick-only run is not full, and the list is capped", () => {
    const t = createStageTracker(0);
    for (let i = 0; i < 100; i++) t.feed(`PASS  step ${i}\n`, i * 1000);
    expect(t.result().full).toBe(false);
    expect(t.result().stages).toHaveLength(60);
  });

  // BOS-4026: record each per-file SQUEEZE line (pass, FAILED, no answer, could not run) without disturbing stage times.
  it("records each SQUEEZE file and result, ignores summary lines, and caps at 20", () => {
    const t = createStageTracker(0);
    t.feed("PASS  related tests\n", 40_000);
    t.feed("SQUEEZE  pass: apps/server/test/ok.test.ts\n", 90_000);
    t.feed("SQUEEZE  FAILED on a slow, busy CPU (report only, does not fail this check): apps/server/test/flaky.test.ts\n", 150_000);
    t.feed("SQUEEZE  no answer (stopped before it finished; neither pass nor fail): apps/web/src/hangs.te", 200_000);
    t.feed("st.ts\nSQUEEZE  could not run (exit 2; not a finding): apps/web/src/errors.test.ts\n", 210_000);
    t.feed("SQUEEZE  skipped: 2 files, not enough time left (120s)\n", 215_000);
    t.feed("SQUEEZE  4 more changed test file(s) were not squeezed (at most 3 a check)\n", 215_000);
    t.feed("check-quick: squeeze (report only): 4 of 6 test files run on a slow CPU, 1 failed\n", 220_000);
    expect(t.result().squeeze).toEqual([
      { file: "apps/server/test/ok.test.ts", result: "pass" },
      { file: "apps/server/test/flaky.test.ts", result: "failed" },
      { file: "apps/web/src/hangs.test.ts", result: "no_answer" },
      { file: "apps/web/src/errors.test.ts", result: "error" },
    ]);
    expect(t.result().stages).toEqual([
      { name: "related tests", seconds: 40 },
      { name: "squeeze report", seconds: 180 },
    ]);

    const capped = createStageTracker(0);
    for (let i = 0; i < 30; i++) capped.feed(`SQUEEZE  pass: apps/server/test/f${i}.test.ts\n`, i * 1000);
    expect(capped.result().squeeze).toHaveLength(20);
  });

  // BOS-4461: check-all prints single-space "PASS check-all:<name>" after passing steps so older check workers restart
  // their per-step clock; createStageTracker (two spaces "PASS  ") must ignore it and not duplicate the stage.
  it("ignores single-space PASS check-all:<name> lines so full-check stages are not duplicated", () => {
    const t = createStageTracker(0);
    t.feed("check-all: step test:server took 2147s (exit 0, at 05:16:03 UTC)\nPASS check-all:test:server\n", 2_147_000);
    t.feed("check-all: step shellcheck took 33s (exit 0, at 05:16:36 UTC)\nPASS check-all:shellcheck\n", 2_180_000);
    expect(t.result()).toEqual({
      full: true,
      stages: [
        { name: "test:server", seconds: 2147 },
        { name: "shellcheck", seconds: 33 },
      ],
      squeeze: [],
    });
  });
});
