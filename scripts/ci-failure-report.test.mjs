import { test } from "node:test";
import assert from "node:assert/strict";
import { MARKER, MAX_LINES, MAX_REPORTS, buildComment, failedSteps, failureLines, redact, report } from "./ci-failure-report.mjs";

// Every value below is made up. They have the shapes real secrets have, which is what the redaction reads.
// Each is joined from two halves at run time, so the repo's secret scan does not see a whole token in the file.
const SECRETS = [
  ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join(""),
  ["github_pat_", "11ABCDEFG0abcdefghijklmnop_qrstuvwxyz0123456789ABCDEFGHIJ"].join(""),
  "sk-ant-api03-AbCdEfGhIjKlMnOp",
  ["AKIA", "ABCDEFGHIJKLMNOP"].join(""),
  ["xoxb-", "1234567890-abcdefghij"].join(""),
  ["eyJhbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", ".", "dBjftJeZ4CVPmB92K27uhbUJU1p1r"].join(""),
  "hunter2hunter2",
  "s3cr3tP4ssw0rd",
  "Zq8Lm2Xv9Rt4Ws7Yb3Nc6Hd1Fg5Jk0Pa",
];
const logWithSecrets = [
  `2026-12-11T08:00:00.0000000Z ##[group]Run scripts/login.sh`,
  `2026-12-11T08:00:01.0000000Z Authorization: Bearer ${SECRETS[0]}`,
  `2026-12-11T08:00:01.0000000Z using ${SECRETS[1]} and ${SECRETS[2]}`,
  `2026-12-11T08:00:01.0000000Z AWS_ACCESS_KEY_ID=${SECRETS[3]} slack ${SECRETS[4]}`,
  `2026-12-11T08:00:02.0000000Z jwt ${SECRETS[5]}`,
  `2026-12-11T08:00:02.0000000Z DOCKERHUB_TOKEN=${SECRETS[6]}`,
  `2026-12-11T08:00:02.0000000Z login https://alice:${SECRETS[7]}@registry.example.com/v2/`,
  `2026-12-11T08:00:02.0000000Z build id ${SECRETS[8]}`,
  `2026-12-11T08:00:03.0000000Z ##[error]Process completed with exit code 1.`,
  `2026-12-11T08:00:04.0000000Z ##[group]Post job cleanup.`,
  `2026-12-11T08:00:04.0000000Z git config --unset-all http.https://github.com/.extraheader`,
];

test("no secret value survives in a posted comment, from the log, the step name or the run's own token", () => {
  const token = ["ghs_", "RunTokenMadeUp0123456789abcdefghij"].join("");
  const lines = failureLines(logWithSecrets.join("\n"), MAX_LINES, [token]);
  const comment = buildComment({ workflow: `Release ${token}`, job: "release", step: `Sign with ${SECRETS[1]} ${token}`, runId: 12, attempt: 1, runUrl: "https://github.com/o/r/actions/runs/12", lines: [...lines, `again ${token}`] }, [token]);
  for (const s of [...SECRETS, token]) assert.ok(!comment.includes(s), `a secret was posted: ${s.slice(0, 8)}…`);
  assert.match(comment, /exit code 1/);
});

test("redact leaves ordinary build lines alone: a commit sha and a uuid are not keys", () => {
  const line = "pushed 0123456789abcdef0123456789abcdef01234567 id 123e4567-e89b-12d3-a456-426614174000 in 3.2s";
  assert.equal(redact(line), line);
});

test("the window ends at the failing step's last error, not at the job cleanup after it", () => {
  const lines = failureLines(logWithSecrets.join("\n"));
  assert.equal(lines.at(-1), "error: Process completed with exit code 1.");
  assert.ok(!lines.some((l) => /Post job cleanup|extraheader/.test(l)), "cleanup lines are noise");
});

test("a log with no error line ends before the cleanup; with neither, at its end", () => {
  assert.deepEqual(failureLines(["a", "b", "##[group]Post job cleanup.", "git cleanup"].join("\n")), ["a", "b"]);
  assert.deepEqual(failureLines("a\n\nb\n"), ["a", "b"]);
});

test("at most 50 lines and 300 characters a line", () => {
  const log = [...Array.from({ length: 200 }, (_, i) => `line ${i}`), `##[error]${"x".repeat(900)}`].join("\n");
  const lines = failureLines(log);
  assert.equal(lines.length, MAX_LINES);
  assert.equal(lines[0], "line 151");
  assert.ok(lines.every((l) => l.length <= 301));
});

test("failedSteps names each failed step, and a job that failed before any step once", () => {
  const jobs = [
    { id: 1, name: "ok", conclusion: "success", steps: [{ name: "a", conclusion: "success" }] },
    { id: 2, name: "sign", conclusion: "failure", html_url: "https://github.com/o/r/actions/runs/12/job/2", steps: [{ name: "Checkout", conclusion: "success" }, { name: "Sign", conclusion: "failure" }, { name: "Verify", conclusion: "skipped" }] },
    { id: 3, name: "runner lost", conclusion: "failure", steps: [] },
    { id: 4, name: "still going", conclusion: null, steps: [] },
  ];
  assert.deepEqual(failedSteps(jobs), [
    { job: "sign", step: "Sign", jobId: 2, jobUrl: "https://github.com/o/r/actions/runs/12/job/2" },
    { job: "runner lost", step: "(job failed before any step)", jobId: 3, jobUrl: "" },
  ]);
});

// A fake GitHub: the jobs list, the logs, and what was posted.
function fakeGithub(jobs, logs) {
  const posted = [];
  const calls = [];
  const http = async (url, init = {}) => {
    const u = new URL(url);
    calls.push(`${init.method ?? "GET"} ${u.pathname}`);
    const ok = (body, text) => new Response(text ? body : JSON.stringify(body), { status: 200 });
    if (u.pathname === "/repos/o/r/actions/runs/12/attempts/2/jobs") return ok({ jobs });
    const log = /\/actions\/jobs\/(\d+)\/logs$/.exec(u.pathname);
    if (log) return logs[log[1]] === undefined ? new Response("gone", { status: 410 }) : ok(logs[log[1]], true);
    if (init.method === "POST" && u.pathname === "/repos/o/r/commits/abc123/comments") {
      posted.push(JSON.parse(init.body).body);
      return new Response("{}", { status: 201 });
    }
    return new Response("no stub", { status: 404 });
  };
  return { http, posted, calls };
}
const env = { GITHUB_TOKEN: "ghs_FakeRunToken0123456789abcdefghijkl", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "12", GITHUB_RUN_ATTEMPT: "2", GITHUB_SHA: "abc123", GITHUB_WORKFLOW: "Release", GITHUB_API_URL: "https://api.github.com" };

test("a forced failure posts one comment per failed step on the commit, with the marker, step name and last lines", async () => {
  const jobs = [
    { id: 7, name: "release", conclusion: "failure", html_url: "https://github.com/o/r/actions/runs/12/job/7", steps: [{ name: "Sign release.json", conclusion: "failure" }] },
    { id: 8, name: "resolve", conclusion: "success", steps: [] },
  ];
  const gh = fakeGithub(jobs, { 7: logWithSecrets.join("\n") });
  const comments = await report(env, gh.http);
  assert.equal(gh.posted.length, 1);
  assert.deepEqual(gh.posted, comments);
  const [first] = gh.posted[0].split("\n");
  assert.ok(first.startsWith(`<!-- ${MARKER} {`) && first.endsWith("} -->"));
  assert.deepEqual(JSON.parse(first.slice(`<!-- ${MARKER} `.length, -4)), { workflow: "Release", job: "release", step: "Sign release.json", runId: 12, attempt: 2 });
  assert.match(gh.posted[0], /exit code 1/);
  for (const s of [...SECRETS, env.GITHUB_TOKEN]) assert.ok(!gh.posted[0].includes(s));
});

test("REPORT_SHA, when set, is the commit commented on, not GITHUB_SHA (a workflow_run run has main's tip there)", async () => {
  const gh = fakeGithub([{ id: 7, name: "build", conclusion: "failure", steps: [{ name: "Build", conclusion: "failure" }] }], { 7: "##[error]x" });
  const urls = [];
  const spy = async (url, init) => {
    if (init?.method === "POST") urls.push(new URL(url).pathname);
    return gh.http(url, init);
  };
  // The fake only answers a POST to abc123, so a post to def456 is a 404 and the report rejects; what matters is the path.
  await assert.rejects(report({ ...env, REPORT_SHA: "def456" }, spy), /answered 404/);
  assert.deepEqual(urls, ["/repos/o/r/commits/def456/comments"]);
  urls.length = 0;
  await report(env, spy);
  assert.deepEqual(urls, ["/repos/o/r/commits/abc123/comments"]);
});

test("REPORT_WORKFLOW names the run over the workflow file's own name (a Release rehearsal, BOS-4148)", async () => {
  const gh = fakeGithub([{ id: 7, name: "release", conclusion: "failure", steps: [{ name: "Sign", conclusion: "failure" }] }], { 7: "##[error]bad" });
  const [first] = await report({ ...env, CI_REPORT_DRY_RUN: "1", REPORT_WORKFLOW: "Release rehearsal" }, gh.http);
  assert.match(first, /"workflow":"Release rehearsal"/);
});

test("dry run posts nothing", async () => {
  const gh = fakeGithub([{ id: 7, name: "release", conclusion: "failure", steps: [{ name: "Sign", conclusion: "failure" }] }], { 7: "boom\n##[error]bad" });
  const out = [];
  const log = console.log;
  console.log = (...a) => out.push(a.join(" "));
  try {
    await report({ ...env, CI_REPORT_DRY_RUN: "1" }, gh.http);
  } finally {
    console.log = log;
  }
  assert.equal(gh.posted.length, 0);
  assert.ok(out.some((l) => l.includes("→ **Sign**")));
});

test("an unreadable log still posts the step name, with the reason in place of the lines", async () => {
  const gh = fakeGithub([{ id: 7, name: "release", conclusion: "failure", steps: [{ name: "Sign", conclusion: "failure" }] }], {});
  await report(env, gh.http);
  assert.match(gh.posted[0], /→ \*\*Sign\*\*/);
  assert.match(gh.posted[0], /job log couldn't be read: GET .* answered 410/);
});

test("a run with many failing jobs posts at most MAX_REPORTS comments", async () => {
  const jobs = Array.from({ length: 8 }, (_, i) => ({ id: 20 + i, name: `build ${i}`, conclusion: "failure", steps: [{ name: "Build", conclusion: "failure" }] }));
  const gh = fakeGithub(jobs, Object.fromEntries(jobs.map((j) => [j.id, "##[error]x"])));
  await report(env, gh.http);
  assert.equal(gh.posted.length, MAX_REPORTS);
});

test("a failed run whose jobs show no failure still leaves a comment saying so", async () => {
  const gh = fakeGithub([{ id: 7, name: "release", conclusion: "cancelled", steps: [] }], {});
  await report(env, gh.http);
  assert.equal(gh.posted.length, 1);
  assert.match(gh.posted[0], /no failing job found/);
});

test("a comment the host refuses is an error, so the reporter job itself goes red", async () => {
  const gh = fakeGithub([{ id: 7, name: "release", conclusion: "failure", steps: [{ name: "Sign", conclusion: "failure" }] }], { 7: "##[error]x" });
  const refusing = async (url, init) => (init?.method === "POST" ? new Response("{}", { status: 403 }) : gh.http(url, init));
  await assert.rejects(report(env, refusing), /answered 403/);
});
