import { describe, expect, it } from "vitest";
import type { RunnerMessage } from "@boss-man/shared";
import { CheckJobs } from "../src/check-jobs.js";

const J = "11111111-1111-4111-8111-111111111111";
const P = "22222222-2222-4222-8222-222222222222";

function fake() {
  const sent: RunnerMessage[] = [];
  let finish!: (r: { ok: boolean; exitCode: number | null; timedOut: boolean; output: string; ms: number }) => void;
  let kill: (() => void) | undefined;
  const ws = {
    runCommitCheck: (_s: unknown, _c: string, _t: number, hooks: { onStart?: (k: () => void) => void; onOutput?: (t: string) => void }) => {
      hooks.onStart?.(() => { kill?.(); finish({ ok: false, exitCode: null, timedOut: true, output: "partial", ms: 1 }); });
      hooks.onOutput?.("first line");
      return new Promise<never>((resolve) => { finish = resolve as never; });
    },
  };
  const jobs = new CheckJobs(ws as never, (m) => sent.push(m));
  return { jobs, sent, finish: (r: Parameters<typeof finish>[0]) => finish(r) };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("CheckJobs", () => {
  it("runs a job, reports it done with the commit, and keeps the result until acknowledged", async () => {
    const f = fake();
    f.jobs.run({ jobId: J, projectId: P, commit: "abc1234", command: "x" });
    expect(f.jobs.running()).toEqual([J]);
    f.finish({ ok: true, exitCode: 0, timedOut: false, output: "all green", ms: 5 });
    await tick();
    // Finished but not acknowledged: still listed in hello, so the server does not put it back in line.
    expect(f.jobs.running()).toEqual([J]);
    expect(f.sent.find((m) => m.type === "check.done")).toMatchObject({ jobId: J, commit: "abc1234", exitCode: 0, timedOut: false, tail: "all green" });
    f.sent.length = 0;
    f.jobs.resend();
    expect(f.sent).toHaveLength(1);
    f.jobs.acknowledge(J);
    expect(f.jobs.running()).toEqual([]);
    f.sent.length = 0;
    f.jobs.resend();
    expect(f.sent).toHaveLength(0);
  });

  it("passes the full log of a failed job on, and redacts the tail it sends (BOS-1228)", async () => {
    const f = fake();
    f.jobs.run({ jobId: J, projectId: P, commit: "abc1234", command: "x" });
    f.finish({ ok: false, exitCode: 1, timedOut: false, output: "MY_API_KEY=hunter2fakevalue\nFAIL  step", ms: 5, fullLog: "the whole log" } as never);
    await tick();
    const done = f.sent.find((m) => m.type === "check.done") as Extract<RunnerMessage, { type: "check.done" }>;
    expect(done.fullLog).toBe("the whole log");
    expect(done.tail).not.toContain("hunter2fakevalue");
    expect(done.tail).toContain("FAIL  step");
  });

  it("forwards per-file squeeze results on check.done and omits squeeze when empty (BOS-4026)", async () => {
    const f = fake();
    f.jobs.run({ jobId: J, projectId: P, commit: "abc1234", command: "x" });
    f.finish({
      ok: true,
      exitCode: 0,
      timedOut: false,
      output: "all green",
      ms: 5,
      stages: [{ name: "squeeze report", seconds: 45 }],
      ranFull: false,
      squeeze: [
        { file: "apps/server/test/ok.test.ts", result: "pass" },
        { file: "apps/server/test/flaky.test.ts", result: "failed" },
      ],
    } as never);
    await tick();
    const done = f.sent.find((m) => m.type === "check.done") as Extract<RunnerMessage, { type: "check.done" }>;
    expect(done.squeeze).toEqual([
      { file: "apps/server/test/ok.test.ts", result: "pass" },
      { file: "apps/server/test/flaky.test.ts", result: "failed" },
    ]);
  });

  it("marks only a pre-review job BOSSMAN_PRE_REVIEW_CHECK, so a merge job or a kind-less one stays strict (BOS-2977)", () => {
    const envs: Array<Record<string, string> | undefined> = [];
    const ws = { runCommitCheck: (_s: unknown, _c: string, _t: number, hooks: { limitsEnv?: Record<string, string> }) => (envs.push(hooks.limitsEnv), new Promise<never>(() => {})) };
    const jobs = new CheckJobs(ws as never, () => {});
    const ids = ["31111111-1111-4111-8111-111111111111", "32111111-1111-4111-8111-111111111111", "33111111-1111-4111-8111-111111111111"];
    jobs.run({ jobId: ids[0]!, projectId: P, commit: "abc1234", command: "x", kind: "pre_review" });
    jobs.run({ jobId: ids[1]!, projectId: P, commit: "abc1234", command: "x", kind: "merge" });
    jobs.run({ jobId: ids[2]!, projectId: P, commit: "abc1234", command: "x" });
    expect(envs[0]).toMatchObject({ BOSSMAN_PRE_REVIEW_CHECK: "1" });
    expect(envs[1]).not.toHaveProperty("BOSSMAN_PRE_REVIEW_CHECK");
    expect(envs[2]).not.toHaveProperty("BOSSMAN_PRE_REVIEW_CHECK");
  });

  it("a second check.run for the same job does not start it twice", () => {
    const f = fake();
    f.jobs.run({ jobId: J, projectId: P, commit: "abc1234", command: "x" });
    f.jobs.run({ jobId: J, projectId: P, commit: "abc1234", command: "x" });
    expect(f.jobs.running()).toEqual([J]);
  });

  it("a cancel from the server stops the job and says so, not a timeout", async () => {
    const f = fake();
    f.jobs.run({ jobId: J, projectId: P, commit: "abc1234", command: "x" });
    f.jobs.cancel(J);
    await tick();
    const done = f.sent.find((m) => m.type === "check.done") as Extract<RunnerMessage, { type: "check.done" }>;
    expect(done.timedOut).toBe(false);
    expect(done.exitCode).toBeNull();
    expect(done.tail).toContain("Stopped by the server");
  });
});
