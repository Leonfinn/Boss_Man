// BOS-3952: the wait for GitHub CI after Boss Man's own check passed follows GitHub's recent runs, between 30 and 60 minutes.
import { describe, expect, it } from "vitest";
import { CI_WAIT_CEILING_MS, CI_WAIT_FLOOR_MS, ciWaitBudget, describeCiWait, gaveUpReason, readCiWaitBudget, runDurationsMs } from "../src/services/ci-wait-budget.js";
import type { WorkflowRun } from "../src/services/git-hosts.js";

const MIN = 60_000;
const START = Date.parse("2026-12-07T10:00:00Z");
const run = (minutes: number, extra: Partial<WorkflowRun> = {}): WorkflowRun => ({
  id: 1, attempt: 1, name: "CI", event: "push", status: "completed", conclusion: "success", headSha: "a".repeat(40), headMessage: "", url: "",
  createdAt: new Date(START).toISOString(), updatedAt: new Date(START + minutes * MIN).toISOString(), ...extra,
});
const mins = (xs: number[]) => xs.map((m) => m * MIN);

describe("ciWaitBudget", () => {
  it("7 Dec's runs (main 14 to 48 minutes, merge copies that passed 30 to 47) get 58 minutes, where the fixed 30 cut half of them off", () => {
    const b = ciWaitBudget(mins([14, 30, 32, 33, 35, 37, 44, 47, 48, 33]));
    expect(b.ms).toBe(58 * MIN);
    expect(b.ms).toBeGreaterThan(47 * MIN);
    expect(b).toMatchObject({ runs: 10, medianMs: 33 * MIN, slowestMs: 48 * MIN });
  });

  it("fast runs keep the 30-minute floor", () => {
    expect(ciWaitBudget(mins([10, 12, 11, 14, 13, 12])).ms).toBe(CI_WAIT_FLOOR_MS);
  });

  it("very slow runs stop at the 60-minute ceiling, so a hung run still frees the seat", () => {
    expect(ciWaitBudget(mins([80, 85, 90, 95, 100, 110])).ms).toBe(CI_WAIT_CEILING_MS);
  });

  it("one odd slow run in twenty doesn't stretch the wait: the slow end is the 95th percentile", () => {
    const twenty = [...Array(19).fill(30), 120];
    expect(ciWaitBudget(mins(twenty)).ms).toBe(40 * MIN);
  });

  it("too few runs to judge: the floor, with the reason", () => {
    const b = ciWaitBudget(mins([55, 56, 57]));
    expect(b).toMatchObject({ ms: CI_WAIT_FLOOR_MS, runs: 0 });
    expect(describeCiWait(b)).toContain("only 3 recent GitHub runs could be timed");
    expect(describeCiWait(ciWaitBudget([]))).toContain("could not be read");
  });

  it("says the wait and what it rests on", () => {
    expect(describeCiWait(ciWaitBudget(mins([14, 30, 32, 33, 35, 37, 44, 47, 48, 33])))).toBe(
      "58 minutes, set from GitHub's last 10 completed CI runs on the main branch (median 33 minutes, slowest 48 minutes)",
    );
  });
});

describe("gaveUpReason (the merge card's words)", () => {
  const b = ciWaitBudget(mins([14, 30, 32, 33, 35, 37, 44, 47, 48, 33]));

  it("names the wait used, the jobs still going and GitHub's recent run times", () => {
    expect(gaveUpReason(b.ms, b, ["check", "check-worker-image"])).toBe(
      "was still running 58 minutes after Boss Man's own check of this merge passed (check, check-worker-image); the wait is 58 minutes, set from GitHub's last 10 completed CI runs on the main branch (median 33 minutes, slowest 48 minutes)",
    );
  });

  it("when the recent runs could not be read it says the shortest wait was used", () => {
    expect(gaveUpReason(CI_WAIT_FLOOR_MS, ciWaitBudget([]), [])).toBe(
      "was still running 30 minutes after Boss Man's own check of this merge passed; the wait is 30 minutes, the shortest wait (GitHub's recent run times could not be read)",
    );
  });

  it("a wait the caller fixed is named without a made-up source", () => {
    expect(gaveUpReason(5 * MIN, null, ["CI"])).toBe("was still running 5 minutes after Boss Man's own check of this merge passed (CI)");
  });
});

describe("runDurationsMs", () => {
  it("times only first attempts that completed in success", () => {
    const runs = [
      run(40),
      run(5, { attempt: 2 }),
      run(3, { conclusion: "failure" }),
      run(2, { conclusion: "cancelled" }),
      run(9, { status: "in_progress", conclusion: null }),
      run(0),
      run(1, { updatedAt: "not a date" }),
    ];
    expect(runDurationsMs(runs)).toEqual([40 * MIN]);
  });
});

describe("readCiWaitBudget", () => {
  const target = { cfg: { kind: "github", apiBase: "https://api.github.com", owner: "o", repo: "r" }, token: "t" } as never;

  it("reads the CI workflow's runs on the branch it is given", async () => {
    const asked: string[] = [];
    const hosts = { runsOfWorkflow: async (_c: unknown, _t: string, file: string, branch: string) => (asked.push(`${file}@${branch}`), [14, 30, 32, 33, 35, 37, 44, 47, 48].map((m) => run(m))) };
    expect((await readCiWaitBudget(hosts as never, target, "main")).ms).toBe(58 * MIN);
    expect(asked).toEqual(["ci.yml@main"]);
  });

  it("a refused or failed read keeps the old 30 minutes instead of failing the merge", async () => {
    const hosts = { runsOfWorkflow: async () => { throw new Error("GitHub said 403"); } };
    expect(await readCiWaitBudget(hosts as never, target, "main")).toMatchObject({ ms: CI_WAIT_FLOOR_MS, runs: 0 });
  });
});
