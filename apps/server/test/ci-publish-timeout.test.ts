// BOS-3114: a GitHub job cut off at its timeout-minutes is re-run once with a full wait of its own (the 90-minute
// ceiling counts from the re-run, as it does for the flaky retry), and a second time-out ends the wait as a time-out
// naming the job and its limit, never as "cancelled".
import { afterEach, describe, expect, it, vi } from "vitest";
import { CI_AFTER_GATE_PASS_MS, ciAfterGatePassMs, publishAndWait, timedOutJobs, type PublishDeps } from "../src/services/ci-publish.js";
import { GitHostError, type CiRun, type CiStatus, type GitHostConfig, type RerunAnswer } from "../src/services/git-hosts.js";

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

  // BOS-4011: BOS-3670's first run ended at 53 minutes and its re-run was only 37 minutes in when the gate gave up at 90
  // minutes from the first push, because the re-run of a cancelled run did not restart the count.
  it("BOS-4011: a re-run of a cancelled run gets the 90-minute ceiling counted from the re-run", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const cancelled: CiStatus = { state: "cancelled", failed: [], waiting: [], billing: false, cancelled: [{ id: 5, name: "check", url: "", runId: 9 }] };
    // 10 minutes a read: cancelled after 50, then another 50 for the re-run: about 100 in all, passing 90 from the first push.
    const f = fake([pending, pending, pending, pending, cancelled, pending, pending, pending, pending, pending, passed], 10);
    expect(await wait(f.deps)).toEqual({ kind: "passed" });
    expect(f.reruns).toEqual(["run 5"]);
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

  // BOS-3542: on 4 Dec a GitHub run stayed "running" long after Boss Man's own check of the merge had passed, and the merge
  // seat (and the line behind it) waited for the 90-minute ceiling, which restarts after each retry. Once the gate's own
  // check has passed, GitHub gets CI_AFTER_GATE_PASS_MS (30 minutes) more, whatever was retried.
  describe("BOS-3542: the wait has a cap counted from when the gate's own check passed", () => {
    const failedRun: CiRun = { id: 3, name: "check", url: "", runId: 9 };
    const failed: CiStatus = { state: "failed", failed: [failedRun], waiting: [], billing: false };
    const withRetry = (script: CiStatus[]) => {
      const f = fake(script, 10);
      return { ...f, deps: { ...f.deps, flakeRetry: async () => ({ retry: true as const, files: ["a.test.ts"] }), announceFlakeRetry: async () => {} } };
    };
    // The gate's own check passed at the start of the wait (the fake clock's now); a read moves it on 10 minutes.
    const afterPass = (deps: PublishDeps) => publishAndWait(deps, { commit: "merge", tree: "tree", targetSha: "target" }, { stopped: false, ownPassedAt: Date.now() });

    it("a run still going 30 minutes after the gate's check passed ends as a capped time-out, not at the 90-minute ceiling", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const f = fake([pending], 10);
      expect(await afterPass(f.deps)).toEqual({ kind: "timeout", waiting: ["CI"], capped: true });
      // The same run with the gate's own check not passed yet waits on to the ceiling: the cap needs the pass.
      expect(await wait(fake([pending], 10).deps)).toEqual({ kind: "timeout", waiting: ["CI"] });
    });

    it("counts from the pass whatever GitHub's one retry did: a retry at 20 minutes doesn't buy 90 more", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const f = withRetry([pending, failed, pending]);
      expect(await afterPass(f.deps)).toEqual({ kind: "timeout", waiting: ["CI"], capped: true });
      expect(f.reruns).toEqual(["failed jobs 9"]);
    });

    it("a run that finishes inside the cap still passes", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      expect(await afterPass(fake([pending, pending, passed], 10).deps)).toEqual({ kind: "passed" });
    });

    // BOS-3952: the wait the merge gate passes in is worked out from GitHub's recent runs (ci-wait-budget.ts): 58 minutes when main's
    // last runs took up to 48. A run of 40 minutes then lands; the fixed 30 gave it up while it was still passing.
    it("BOS-3952: with a 58-minute wait a run that takes 40 minutes still passes, where the fixed 30 gave it up", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const script = [pending, pending, pending, passed];
      const own = (d: PublishDeps, afterGatePassMs?: number) => publishAndWait({ ...d, timing: { ...d.timing, ...(afterGatePassMs ? { afterGatePassMs } : {}) } }, { commit: "merge", tree: "tree", targetSha: "target" }, { stopped: false, ownPassedAt: Date.now() });
      expect(await own(fake(script, 10).deps)).toEqual({ kind: "timeout", waiting: ["CI"], capped: true });
      expect(await own(fake(script, 10).deps, 58 * MIN)).toEqual({ kind: "passed" });
    });

    it("BOS-3952: a run that never finishes is still given up at the wait, which frees the seat", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const f = fake([pending], 10);
      const started = Date.now();
      const o = await publishAndWait({ ...f.deps, timing: { ...f.deps.timing, afterGatePassMs: 58 * MIN } }, { commit: "merge", tree: "tree", targetSha: "target" }, { stopped: false, ownPassedAt: started });
      expect(o).toEqual({ kind: "timeout", waiting: ["CI"], capped: true });
      // Given up at the 58-minute wait (the reads are 10 minutes apart), well before the 90-minute ceiling.
      const ended = Date.now();
      expect(ended - started).toBe(60 * MIN);
    });

    it("the cap is one constant, 30 minutes, unless the caller gives one", () => {
      expect(ciAfterGatePassMs(timing)).toBe(CI_AFTER_GATE_PASS_MS);
      expect(CI_AFTER_GATE_PASS_MS).toBe(30 * MIN);
      expect(ciAfterGatePassMs({ afterGatePassMs: 5 * MIN })).toBe(5 * MIN);
    });
  });

  // BOS-3542: GitHub saying "not found" after the push is not a refusal of the token (the probe on main's head just worked):
  // the pushed copy can't be read, so no result will come and the wait ends at once.
  describe("BOS-3542: GitHub can't find the pushed merge copy", () => {
    const notFound = (refuseTarget: boolean) => {
      const f = fake([passed], 1);
      const ciStatus = async (_c: GitHostConfig, _t: string, sha: string) => {
        if (sha === "target" && !refuseTarget) return passed;
        throw new GitHostError(404, `Couldn't read the Actions runs on ${sha}: Not Found`);
      };
      return { ...f.deps, hosts: { ...f.deps.hosts, ciStatus } as unknown as PublishDeps["hosts"] };
    };

    it("ends as not_found, not as a refused token", async () => {
      expect(await wait(notFound(false))).toEqual({ kind: "not_found", message: "Couldn't read the Actions runs on merge: Not Found" });
    });

    it("a 404 before anything is pushed is still the token's access", async () => {
      expect(await wait(notFound(true))).toMatchObject({ kind: "refused" });
    });
  });

  it("names every cut-off job once, and a job whose limit GitHub didn't give", () => {
    expect(timedOutJobs([cut, { ...cut, id: 6 }, { id: 7, name: "web-browser", url: "", limitMinutes: 45 }, { id: 8, name: "e2e", url: "" }])).toBe(
      "check (its 50-minute limit), web-browser (its 45-minute limit), e2e (its time limit)",
    );
  });
});
