// BOS-3114: a GitHub job cut off at its timeout-minutes is re-run once with a full wait of its own (the 90-minute
// ceiling counts from the re-run, as it does for the flaky retry), and a second time-out ends the wait as a time-out
// naming the job and its limit, never as "cancelled".
import { afterEach, describe, expect, it, vi } from "vitest";
import { publishAndWait, timedOutJobs, type PublishDeps } from "../src/services/ci-publish.js";
import type { CiRun, CiStatus, GitHostConfig, RerunAnswer } from "../src/services/git-hosts.js";

const cfg: GitHostConfig = { kind: "github", apiBase: "https://api.example.com", owner: "acme", repo: "app" };
const MIN = 60_000;
// The real ceiling; the clock is a fake one each read moves on by `step`, so nothing here waits on real time.
const timing = { pollMs: 1, graceMs: 10 * MIN, ceilingMs: 90 * MIN, retryMs: 1 };
const cut: CiRun = { id: 5, name: "check", url: "https://github.com/acme/app/actions/runs/9/job/5", runId: 9, limitMinutes: 50 };
const pending: CiStatus = { state: "pending", failed: [], waiting: ["CI"], billing: false };
const timedOut: CiStatus = { state: "timed_out", failed: [], waiting: [], billing: false, timedOut: [cut] };
const passed: CiStatus = { state: "passed", failed: [], waiting: [], billing: false };

/**
 * A fake GitHub whose answers follow `script`, one entry per read of the merge commit (the last repeats). Each read moves
 * the fake clock on by `step` minutes.
 */
function fake(script: CiStatus[], step: number, opts: { failedRerun?: boolean; runRerun?: boolean } = {}) {
  const reruns: string[] = [];
  let n = 0;
  const hosts = {
    ciStatus: async (_c: GitHostConfig, _t: string, sha: string) => {
      if (sha === "target") return passed;
      vi.setSystemTime(Date.now() + step * MIN);
      return script[Math.min(n++, script.length - 1)]!;
    },
    workflowRuns: async () => [],
    rerunRun: async (_c: GitHostConfig, _t: string, id: number) => (reruns.push(`run ${id}`), opts.runRerun ?? true),
    rerunFailedJobs: async (_c: GitHostConfig, _t: string, id: number): Promise<RerunAnswer> => (reruns.push(`failed jobs ${id}`), opts.failedRerun === false ? { ok: false, status: 403, why: "refused" } : { ok: true }),
  };
  const announced: Array<CiRun[] | undefined> = [];
  const deps: PublishDeps = {
    hosts: hosts as unknown as PublishDeps["hosts"],
    target: { cfg, token: "t" },
    timing,
    publish: async (commit) => ({ status: "published", branch: "bossman-ci/x", hasWorkflows: true, commit }) as never,
    announce: async () => {},
    announceRerun: async (_commit, jobs) => void announced.push(jobs),
  };
  return { deps, reruns, announced };
}

const wait = (deps: PublishDeps) => publishAndWait(deps, { commit: "merge", tree: "tree", targetSha: "target" }, { stopped: false });

describe("BOS-3114: a GitHub time-out at the merge gate", () => {
  afterEach(() => vi.useRealTimers());

  it("is re-run once and gets a full wait of its own: the 90-minute ceiling counts from the re-run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    // 10 minutes a read: cut off at about 50 minutes, the re-run then runs another 50, about 100 in all. Counted from the
    // first push (before BOS-3114) that passed the 90-minute ceiling and ended as "timeout"; counted from the re-run it passes.
    const f = fake([pending, pending, pending, pending, timedOut, pending, pending, pending, pending, pending, passed], 10);
    expect(await wait(f.deps)).toEqual({ kind: "passed" });
    expect(f.reruns).toEqual(["failed jobs 9"]);
    expect(f.announced).toEqual([[cut]]);
  });

  it("a re-run still going 90 minutes after it started ends as the gate's own time-out", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fake([pending, timedOut, pending], 10);
    expect(await wait(f.deps)).toEqual({ kind: "timeout", waiting: ["CI"] });
    expect(f.reruns).toHaveLength(1);
  });

  it("cut off again after its re-run: a time-out naming the job and its limit, not a cancel", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = fake([timedOut, pending, timedOut], 10);
    const o = await wait(f.deps);
    expect(o).toEqual({ kind: "timed_out", jobs: [cut], rerunTried: true });
    expect(timedOutJobs(o.kind === "timed_out" ? o.jobs : [])).toBe("check (its 50-minute limit)");
  });

  it("falls back to re-running the whole run when GitHub refuses the failed-jobs re-run, and says so when both are refused", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const whole = fake([timedOut, pending, passed], 10, { failedRerun: false });
    expect(await wait(whole.deps)).toEqual({ kind: "passed" });
    expect(whole.reruns).toEqual(["failed jobs 9", "run 9"]);
    const none = fake([timedOut], 10, { failedRerun: false, runRerun: false });
    expect(await wait(none.deps)).toEqual({ kind: "timed_out", jobs: [cut], rerunTried: false });
  });

  it("names every cut-off job once, and a job whose limit GitHub didn't give", () => {
    expect(timedOutJobs([cut, { ...cut, id: 6 }, { id: 7, name: "web-browser", url: "", limitMinutes: 45 }, { id: 8, name: "e2e", url: "" }])).toBe(
      "check (its 50-minute limit), web-browser (its 45-minute limit), e2e (its time limit)",
    );
  });
});
