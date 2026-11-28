// BOS-1503: every merge with checks is a queued check job (DR-003); legacy check mode, where the gate asked the runner for
// workspace.verify itself, is gone. Gate tests whose fake runner used to answer workspace.verify play the queue with this
// instead: the runner announces "check-jobs", takes each check.run and ends it with the answer the test gives.

/** The runner feature that lets the dispatcher hand it check jobs. */
export const CHECK_JOBS = "check-jobs";

/** A merge's prepare step as a queue-era runner answers it: the merge commit and tree the queued check runs on. */
export const QUEUE_PREPARED = { status: "prepared", commit: "c".repeat(40), tree: "9".repeat(40), targetSha: "1".repeat(40), branchSha: "b".repeat(40) };

export type CheckAnswer = { ok: boolean; exitCode: number | null; timedOut: boolean; output: string };
type Checks = { pump(): Promise<void>; onDone(runnerId: string, msg: { type: "check.done"; jobId: string; commit: string; exitCode: number | null; timedOut: boolean; tail: string }): Promise<unknown> };

/**
 * Plays main.ts's "check queue" timer (every 15 s there; 20 ms here), which starts due jobs, and gives the fake runner
 * `run` to answer a check.run with; `answer` is read when the job ends. With `held`, each reply waits in that list until
 * the test calls it. Call `stop` when done.
 */
export function playQueue(checks: Checks, runnerId: string, answer: (command: string) => CheckAnswer | Promise<CheckAnswer>, held?: Array<() => void>) {
  const timer = setInterval(() => void checks.pump().catch(() => undefined), 20);
  return {
    stop: () => clearInterval(timer),
    run(c: { jobId: string; commit: string; command: string }) {
      // An answer that is a promise is the check still running (a test can act meanwhile, as while a real check runs).
      const done = () =>
        void Promise.resolve(answer(c.command))
          .then((v) => checks.onDone(runnerId, { type: "check.done", jobId: c.jobId, commit: c.commit, exitCode: v.ok ? 0 : v.exitCode, timedOut: v.timedOut, tail: v.output }))
          .catch(() => undefined);
      if (held) held.push(done);
      else setTimeout(done, 0);
    },
  };
}
