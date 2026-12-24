// Anonymised live merge-line and check-jobs window (2026-12-21T17:30:00Z to 2026-12-21T19:55:00Z, BOS-4520 / BOS-3955 replay).
// Exported with merge_line_records (what: "merge_line" and what: "check_jobs"): 98 merge-line rows and 21 check jobs queued in
// the window. Captures the 21 Dec incident: the head's merge check failed at 18:02:31 on a test nothing main gained touched,
// while the member ahead of it was still being checked until 18:41:23. The head waited for that member to pass, then was
// re-run on the newer main (queued 18:41:27, failed 18:44:30), and only then were the stacked checks restarted (18:44:31-38).
// Ticket ids are replaced by letters in order of first appearance; no names, titles, commits, trees, files, notes or host
// details are kept. Only generic event fields are kept (hold, passed, and the generic attempt_failed reason).

export type Dec21LineRow = { who: string; at: string; event: string; hold?: string; passed?: boolean; reason?: string };
export type Dec21CheckJob = {
  who: string;
  kind: "merge" | "pre_review";
  scope: "quick" | "full";
  queued: string;
  started: string | null;
  finished: string;
  outcome: "passed" | "failed" | "cancelled";
};

const r = (who: string, at: string, event: string, extra?: Omit<Dec21LineRow, "who" | "at" | "event">): Dec21LineRow => (extra ? { who, at, event, ...extra } : { who, at, event });
const j = (
  who: string,
  kind: "merge" | "pre_review",
  scope: "quick" | "full",
  queued: string,
  started: string | null,
  finished: string,
  outcome: "passed" | "failed" | "cancelled",
): Dec21CheckJob => ({ who, kind, scope, queued, started, finished, outcome });

export const DEC21_LINE: Dec21LineRow[] = [
  r("A", "2026-12-21T17:30:26.143Z", "check_ended", { passed: true }),
  r("A", "2026-12-21T17:30:27.183Z", "hold_started", { hold: "waits_on" }),
  r("B", "2026-12-21T17:30:29.114Z", "check_ended"),
  r("B", "2026-12-21T17:30:29.118Z", "restacked"),
  r("C", "2026-12-21T17:30:29.752Z", "hold_ended", { hold: "train" }),
  r("C", "2026-12-21T17:30:29.753Z", "check_queued"),
  r("B", "2026-12-21T17:30:31.154Z", "check_queued"),
  r("C", "2026-12-21T17:30:32.793Z", "check_ended"),
  r("C", "2026-12-21T17:30:32.824Z", "hold_started", { hold: "waits_on" }),
  r("D", "2026-12-21T17:30:34.966Z", "hold_ended", { hold: "train" }),
  r("D", "2026-12-21T17:30:34.967Z", "check_queued"),
  r("E", "2026-12-21T17:35:30.447Z", "approved"),
  r("E", "2026-12-21T17:35:30.467Z", "attempt"),
  r("E", "2026-12-21T17:35:44.813Z", "hold_started", { hold: "train" }),
  r("B", "2026-12-21T17:39:50.079Z", "check_started"),
  r("B", "2026-12-21T17:43:17.710Z", "check_ended", { passed: false }),
  r("B", "2026-12-21T17:43:18.565Z", "check_queued"),
  r("B", "2026-12-21T17:46:27.443Z", "check_started"),
  r("D", "2026-12-21T17:58:22.499Z", "check_started"),
  r("D", "2026-12-21T18:02:31.727Z", "check_ended", { passed: false }),
  r("E", "2026-12-21T18:12:09.181Z", "hold_ended", { hold: "train" }),
  r("E", "2026-12-21T18:12:09.182Z", "check_queued"),
  r("E", "2026-12-21T18:12:12.482Z", "check_started"),
  r("F", "2026-12-21T18:12:47.922Z", "approved"),
  r("F", "2026-12-21T18:12:47.939Z", "attempt"),
  r("G", "2026-12-21T18:12:49.278Z", "hold_ended", { hold: "train" }),
  r("G", "2026-12-21T18:12:49.279Z", "check_queued"),
  r("G", "2026-12-21T18:12:57.823Z", "check_started"),
  r("F", "2026-12-21T18:13:00.266Z", "hold_started", { hold: "train" }),
  r("H", "2026-12-21T18:13:48.919Z", "approved"),
  r("H", "2026-12-21T18:13:48.946Z", "attempt"),
  r("H", "2026-12-21T18:14:02.779Z", "check_queued"),
  r("E", "2026-12-21T18:15:25.436Z", "check_ended", { passed: false }),
  r("H", "2026-12-21T18:15:25.484Z", "check_started"),
  r("G", "2026-12-21T18:16:11.527Z", "check_ended", { passed: false }),
  r("H", "2026-12-21T18:18:32.218Z", "check_ended", { passed: false }),
  r("I", "2026-12-21T18:38:03.189Z", "approved"),
  r("I", "2026-12-21T18:38:03.203Z", "attempt"),
  r("I", "2026-12-21T18:38:14.069Z", "hold_started", { hold: "train" }),
  r("B", "2026-12-21T18:41:23.146Z", "check_ended", { passed: true }),
  r("B", "2026-12-21T18:41:25.747Z", "rerun", { passed: true }),
  r("D", "2026-12-21T18:41:27.572Z", "check_queued"),
  r("B", "2026-12-21T18:41:28.575Z", "merged"),
  r("J", "2026-12-21T18:41:32.536Z", "hold_ended", { hold: "train" }),
  r("J", "2026-12-21T18:41:32.537Z", "train_clash"),
  r("J", "2026-12-21T18:41:32.566Z", "hold_started", { hold: "train" }),
  r("K", "2026-12-21T18:41:39.185Z", "hold_ended", { hold: "train" }),
  r("K", "2026-12-21T18:41:39.186Z", "check_queued"),
  r("D", "2026-12-21T18:41:42.467Z", "check_started"),
  r("K", "2026-12-21T18:41:42.467Z", "check_started"),
  r("D", "2026-12-21T18:44:30.663Z", "check_ended", { passed: false }),
  r("D", "2026-12-21T18:44:30.803Z", "rerun", { passed: false }),
  r("D", "2026-12-21T18:44:30.916Z", "left"),
  r("D", "2026-12-21T18:44:30.994Z", "attempt_failed", { reason: "check_failed" }),
  r("E", "2026-12-21T18:44:31.498Z", "restacked"),
  r("K", "2026-12-21T18:44:32.486Z", "check_ended", { passed: false }),
  r("G", "2026-12-21T18:44:32.489Z", "restacked"),
  r("L", "2026-12-21T18:44:33.791Z", "hold_ended", { hold: "train" }),
  r("L", "2026-12-21T18:44:33.792Z", "check_queued"),
  r("H", "2026-12-21T18:44:34.309Z", "restacked"),
  r("E", "2026-12-21T18:44:34.796Z", "check_queued"),
  r("K", "2026-12-21T18:44:36.367Z", "restacked"),
  r("G", "2026-12-21T18:44:36.568Z", "check_queued"),
  r("L", "2026-12-21T18:44:36.829Z", "check_ended"),
  r("L", "2026-12-21T18:44:36.845Z", "restacked"),
  r("H", "2026-12-21T18:44:38.435Z", "check_queued"),
  r("K", "2026-12-21T18:44:40.384Z", "check_queued"),
  r("H", "2026-12-21T18:44:42.467Z", "check_started"),
  r("E", "2026-12-21T18:44:42.467Z", "check_started"),
  r("G", "2026-12-21T18:44:42.467Z", "check_started"),
  r("K", "2026-12-21T18:44:42.474Z", "check_started"),
  r("L", "2026-12-21T18:44:45.471Z", "check_started"),
  r("L", "2026-12-21T18:44:45.475Z", "check_queued"),
  r("M", "2026-12-21T19:19:49.221Z", "approved"),
  r("M", "2026-12-21T19:19:49.245Z", "attempt"),
  r("M", "2026-12-21T19:20:02.237Z", "hold_started", { hold: "train" }),
  r("E", "2026-12-21T19:48:57.789Z", "check_ended", { passed: true }),
  r("H", "2026-12-21T19:49:04.975Z", "check_ended", { passed: true }),
  r("E", "2026-12-21T19:49:08.592Z", "merged"),
  r("A", "2026-12-21T19:49:08.688Z", "attempt"),
  r("C", "2026-12-21T19:49:08.720Z", "attempt"),
  r("G", "2026-12-21T19:49:13.026Z", "check_ended", { passed: true }),
  r("C", "2026-12-21T19:49:31.021Z", "hold_ended", { hold: "waits_on" }),
  r("C", "2026-12-21T19:49:31.022Z", "hold_started", { hold: "train" }),
  r("A", "2026-12-21T19:49:38.384Z", "hold_ended", { hold: "waits_on" }),
  r("A", "2026-12-21T19:49:38.385Z", "hold_started", { hold: "train" }),
  r("H", "2026-12-21T19:49:42.341Z", "merged"),
  r("J", "2026-12-21T19:49:54.769Z", "hold_ended", { hold: "train" }),
  r("J", "2026-12-21T19:49:54.770Z", "train_clash"),
  r("J", "2026-12-21T19:49:54.777Z", "left"),
  r("J", "2026-12-21T19:49:54.904Z", "attempt_failed", { reason: "conflict" }),
  r("N", "2026-12-21T19:50:18.812Z", "hold_ended", { hold: "train" }),
  r("N", "2026-12-21T19:50:18.813Z", "check_queued"),
  r("N", "2026-12-21T19:50:18.856Z", "check_started"),
  r("G", "2026-12-21T19:50:21.261Z", "merged"),
  r("D", "2026-12-21T19:51:27.004Z", "approved"),
  r("D", "2026-12-21T19:51:27.119Z", "attempt"),
  r("D", "2026-12-21T19:51:39.306Z", "hold_started", { hold: "train" }),
];

export const DEC21_CHECK_JOBS: Dec21CheckJob[] = [
  j("C", "merge", "full", "2026-12-21T17:30:29.746Z", null, "2026-12-21T17:30:32.774Z", "cancelled"),
  j("D", "merge", "full", "2026-12-21T17:30:34.960Z", "2026-12-21T17:58:22.499Z", "2026-12-21T18:02:31.727Z", "failed"),
  j("O", "pre_review", "quick", "2026-12-21T18:01:39.111Z", "2026-12-21T18:11:55.267Z", "2026-12-21T18:21:41.234Z", "failed"),
  j("H", "pre_review", "quick", "2026-12-21T18:04:25.064Z", "2026-12-21T18:04:42.457Z", "2026-12-21T18:12:47.387Z", "passed"),
  j("E", "merge", "full", "2026-12-21T18:12:09.160Z", "2026-12-21T18:12:12.482Z", "2026-12-21T18:15:25.436Z", "failed"),
  j("G", "merge", "full", "2026-12-21T18:12:49.271Z", "2026-12-21T18:12:57.823Z", "2026-12-21T18:16:11.527Z", "failed"),
  j("H", "merge", "full", "2026-12-21T18:14:02.762Z", "2026-12-21T18:15:25.484Z", "2026-12-21T18:18:32.218Z", "failed"),
  j("O", "pre_review", "quick", "2026-12-21T18:24:21.634Z", "2026-12-21T18:24:27.463Z", "2026-12-21T18:33:06.159Z", "passed"),
  j("D", "merge", "full", "2026-12-21T18:41:27.566Z", "2026-12-21T18:41:42.467Z", "2026-12-21T18:44:30.663Z", "failed"),
  j("K", "merge", "full", "2026-12-21T18:41:39.181Z", "2026-12-21T18:41:42.467Z", "2026-12-21T18:44:32.486Z", "failed"),
  j("L", "merge", "full", "2026-12-21T18:44:33.776Z", "2026-12-21T18:44:45.471Z", "2026-12-21T20:06:55.741Z", "passed"),
  j("L", "merge", "full", "2026-12-21T18:44:33.776Z", "2026-12-21T18:44:42.474Z", "2026-12-21T18:44:45.463Z", "cancelled"),
  j("E", "merge", "full", "2026-12-21T18:44:34.738Z", "2026-12-21T18:44:42.467Z", "2026-12-21T19:48:57.789Z", "passed"),
  j("G", "merge", "full", "2026-12-21T18:44:36.551Z", "2026-12-21T18:44:42.467Z", "2026-12-21T19:49:13.026Z", "passed"),
  j("H", "merge", "full", "2026-12-21T18:44:38.428Z", "2026-12-21T18:44:42.467Z", "2026-12-21T19:49:04.975Z", "passed"),
  j("K", "merge", "full", "2026-12-21T18:44:40.379Z", "2026-12-21T18:44:42.474Z", "2026-12-21T20:07:18.680Z", "passed"),
  j("D", "pre_review", "quick", "2026-12-21T18:45:58.256Z", "2026-12-21T19:49:04.990Z", "2026-12-21T19:50:15.739Z", "passed"),
  j("P", "pre_review", "quick", "2026-12-21T19:39:40.233Z", "2026-12-21T19:48:57.801Z", "2026-12-21T19:57:36.904Z", "passed"),
  j("Q", "pre_review", "quick", "2026-12-21T19:47:34.186Z", "2026-12-21T19:49:13.044Z", "2026-12-21T20:09:07.859Z", "failed"),
  j("N", "merge", "full", "2026-12-21T19:50:18.805Z", "2026-12-21T19:50:18.856Z", "2026-12-21T20:46:53.507Z", "passed"),
  j("J", "pre_review", "quick", "2026-12-21T19:54:15.341Z", "2026-12-21T20:06:55.787Z", "2026-12-21T20:21:24.941Z", "passed"),
];

/** Derived from the rows: the 18:02 incident and its old (pre-BOS-4520) timings. */
export const DEC21_INCIDENT = (() => {
  const failedIn = (from: string, to: string) => DEC21_LINE.filter((r) => r.event === "check_ended" && r.passed === false && r.at >= from && r.at < to).map((r) => r.who);
  const head = failedIn("2026-12-21T18:02:00Z", "2026-12-21T18:03:00Z")[0]!;
  const stacked = failedIn("2026-12-21T18:15:00Z", "2026-12-21T18:19:00Z");
  const firstFailure = DEC21_LINE.find((r) => r.who === head && r.event === "check_ended" && r.passed === false)!;
  const left = DEC21_LINE.find((r) => r.who === head && r.event === "left")!;
  const rerun = DEC21_LINE.find((r) => r.who === head && r.event === "rerun")!;
  const restacked = stacked.map((who) => DEC21_LINE.find((r) => r.who === who && r.event === "restacked" && r.at > left.at)!);
  // The members ahead of the head that were still being checked when it failed: their check started before that failure and
  // only ended (passed) after it.
  const ahead = [...new Set(DEC21_LINE.filter((r) => r.who !== head && r.event === "check_started" && r.at < firstFailure.at).filter((r) => {
    const end = DEC21_LINE.find((x) => x.who === r.who && x.event === "check_ended" && x.at > r.at);
    return !!end && end.at > firstFailure.at && end.passed === true;
  }).map((r) => r.who))];
  return {
    head,
    ahead,
    aheadPassedAt: ahead.map((who) => DEC21_LINE.find((r) => r.who === who && r.event === "check_ended" && r.passed === true && r.at > firstFailure.at)!.at),
    stacked,
    firstFailureAt: firstFailure.at,
    headRerunQueuedAt: DEC21_LINE.find((r) => r.who === head && r.event === "check_queued" && r.at > firstFailure.at)!.at,
    headLeftAt: left.at,
    headRerunRowAt: rerun.at,
    restackedAt: restacked.map((r) => r.at),
    slots: 5,
  };
})();
