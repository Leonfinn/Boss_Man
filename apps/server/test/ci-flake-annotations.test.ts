// BOS-2448: the merge gate's flake retry (ci-flake.ts) reads which test failed from a GitHub job's failure annotations. Two
// things in a workflow stop it: a test run inside `docker run` with the repo mounted somewhere other than the checkout's
// path (vitest then names `/work/apps/…`, which repoRelative can't cut back, so the path is refused), and a failure note
// with no file (the job then "names no test file"). Run 45323213260's check-worker-image job had both, and a chance failure
// in apps/launcher/test/docker.test.ts sent BOS-2393 back instead of being retried. These checks fail on that ci.yml.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const dir = new URL("../../../.github/workflows/", import.meta.url);
const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).sort();
type Step = { name?: string; run?: string };
type Workflow = { jobs?: Record<string, { steps?: Step[] }> };
const jobs = (f: string) => Object.entries((parse(readFileSync(new URL(f, dir), "utf8")) as Workflow).jobs ?? {});

/** Every `docker run` command in a step's script, continuation lines joined. */
const dockerRuns = (run: string) => run.replace(/\\\n\s*/g, " ").split("\n").filter((l) => /\bdocker run\b/.test(l));

describe("workflows keep test failures readable by the flake retry (BOS-2448)", () => {
  it("a docker run with a work folder mounts and works in $GITHUB_WORKSPACE, so vitest names files the gate can read", () => {
    // not state: the offending lines of this one assertion.
    const bad: string[] = [];
    let seen = 0;
    for (const f of files)
      for (const [name, job] of jobs(f))
        for (const step of job.steps ?? [])
          for (const line of dockerRuns(step.run ?? "")) {
            const w = /\s(?:-w|--workdir)[ =](\S+)/.exec(line);
            if (!w) continue;
            seen++;
            const mount = /\s(?:-v|--volume)[ =]"?[^:\s"]+:([^\s":]+)/.exec(line);
            if (w[1] !== '"$GITHUB_WORKSPACE"' || mount?.[1] !== "$GITHUB_WORKSPACE") bad.push(`${f} ${name}: ${line.trim().slice(0, 160)}`);
          }
    // The check-worker-image job is one such run; if none is found the parse above broke, not the rule.
    expect(seen).toBeGreaterThan(0);
    expect(bad).toEqual([]);
  });

  it("the check-worker-image job writes its summary notes as warnings, not file-less failures", () => {
    const job = jobs("ci.yml").find(([n]) => n === "check-worker-image")?.[1];
    const run = (job?.steps ?? []).map((s) => s.run ?? "").join("\n");
    expect(run).toContain("::warning title=check worker image: first errors::");
    expect(run).toContain("::warning title=check worker image: failed tests::");
    expect(run).not.toMatch(/::error title=check worker image/);
  });

  // BOS-4358: runs 49880245781 and 49959318822 failed with every test passing, because vitest caught one unhandled error from
  // test/review.test.ts, and neither run's notes held its text: the first-errors note spends its 4 matches on passing test names
  // and the error block comes last. A rejection of a class named without "Error" (RunnerGone) has no line a grep for "error"
  // would find at all. This is vitest 5's block for such a rejection, as a real run printed it (stack frames cut).
  const UNHANDLED_LOG = [
    " ✓ test/review.test.ts (73 tests) 21000ms",
    "",
    "⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯",
    "",
    "Vitest caught 1 unhandled error during the test run.",
    "This might cause false positive tests. Resolve unhandled errors to make sure your tests are not affected.",
    "",
    "⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯⎯",
    "RunnerGone: The company's runner is offline.",
    " ❯ test/review.test.ts:9:23",
    " ❯ /app/node_modules/.pnpm/vitest@5.0.5/node_modules/vitest/dist/chunks/run.js:1632:35",
    "",
    'This error originated in "test/review.test.ts" test file. It doesn\'t mean the error was thrown inside the file itself, but while it was running.',
    'The last test to run before this error was "still reaches the ticket and the owner when the background landing fails (BOS-559)". This means either:',
    "",
    " Test Files  1 passed (1)",
    "      Tests  73 passed (73)",
    "     Errors  1 error",
  ].join("\n");

  it("the check-worker-image job keeps vitest's unhandled-error block in a warning note, with the error's name and message (BOS-4358)", () => {
    const job = jobs("ci.yml").find(([n]) => n === "check-worker-image")?.[1];
    const run = (job?.steps ?? []).map((s) => s.run ?? "").join("\n");
    expect(run).toContain("::warning title=check worker image: unhandled errors::");
    // The workflow's own command, run on the log above: nothing is copied into this test but the log.
    const line = run.split("\n").find((l) => l.trim().startsWith("unhandled="));
    expect(line).toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), "penfold-ci-unhandled-"));
    try {
      const clean = join(dir, "worker-check.clean.log");
      writeFileSync(clean, UNHANDLED_LOG);
      const out = execFileSync("bash", ["-c", `${line}\nprintf '%s' "$unhandled"`], { env: { ...process.env, clean }, encoding: "utf8" });
      expect(out).toContain("RunnerGone: The company's runner is offline.");
      expect(out).toContain('This error originated in "test/review.test.ts" test file.');
      expect(out).toContain("The last test to run before this error was");
      // A newline would end the workflow command early, and a vitest-internal frame only uses up the note's 3000 characters.
      expect(out).not.toContain("\n");
      expect(out).not.toContain("node_modules");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("the unhandled-error note is empty, so nothing is written, when the log has no such block", () => {
    const job = jobs("ci.yml").find(([n]) => n === "check-worker-image")?.[1];
    const run = (job?.steps ?? []).map((s) => s.run ?? "").join("\n");
    const line = run.split("\n").find((l) => l.trim().startsWith("unhandled="));
    expect(line).toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), "penfold-ci-unhandled-"));
    try {
      const clean = join(dir, "worker-check.clean.log");
      writeFileSync(clean, " FAIL test/a.test.ts > a > b\nAssertionError: expected 1 to be 2\n");
      expect(execFileSync("bash", ["-c", `${line}\nprintf '%s' "$unhandled"`], { env: { ...process.env, clean }, encoding: "utf8" })).toBe("");
      expect(run).toMatch(/if \[ -n "\$unhandled" \]; then echo "::warning title=check worker image: unhandled errors::/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
