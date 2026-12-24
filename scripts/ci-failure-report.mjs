// Records why a Release or Publish images run failed, on the commit, before anyone can delete the run (BOS-4154).
//
// Boss Man cannot be pushed to from GitHub (a home server has no public address), and the main-CI watcher reads
// failed runs from GitHub only every few minutes, so a run deleted in between lost its cause. This script runs in
// a separate job after the failing one (a step cannot read its own job's log): it reads the run's failed jobs, takes
// the failing step's last lines, redacts secrets and posts ONE comment per failed step on the commit. A commit
// comment outlives the run. The watcher (apps/server/src/services/main-ci.ts) reads these comments and opens the
// ticket. The first line of a comment is the marker below; the server reads the same JSON.
//
// GitHub-hosted runners only, nothing host-specific: it needs `actions: read` and `contents: write` on the run's
// own GITHUB_TOKEN, and Node (on every GitHub-hosted runner). CI_REPORT_DRY_RUN=1 prints the comments, posts none.
// Used by .github/workflows/release.yml and publish.yml (the same script, so the two cannot drift).
import { pathToFileURL } from "node:url";

export const MARKER = "bossman-ci-failure";
export const MAX_LINES = 50;
export const MAX_LINE = 300;
/** The most steps reported for one run: a matrix of failing jobs would otherwise post dozens of comments. */
export const MAX_REPORTS = 3;
const BAD = new Set(["failure", "timed_out"]);

/**
 * What must never be posted. Mirrors packages/shared/src/second-opinion.ts (redactForModel), which the server applies
 * again when it reads a comment; GitHub already masks the repository's own secrets as *** in a job log, so this is
 * the second layer, for tokens a step minted or printed itself. A public repo's comment is public: err on removing.
 */
const REDACTIONS = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted private key]"],
  [/\bbm_(run|session)_?[A-Za-z0-9_-]+/g, "bm_[redacted]"],
  [/\bbmr_[A-Za-z0-9_-]+/g, "bmr_[redacted]"],
  [/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-[redacted]"],
  [/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g, "gh[redacted]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{8,}/g, "xox-[redacted]"],
  [/\b(AKIA|ASIA)[A-Z0-9]{16}\b/g, "AKIA[redacted]"],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, "AIza[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, "[redacted jwt]"],
  [/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "$1 [redacted]"],
  [/((?:authorization|x-api-key|api-key|cookie)\s*[:=]\s*)[^\s"'\n]+/gi, "$1[redacted]"],
  [/([?&](?:token|key|secret|password|passwd|api[_-]?key|access_token|sig)=)[^&\s"']+/gi, "$1[redacted]"],
  [/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL|DATABASE_URL)[A-Za-z0-9_]*\s*[=:]\s*)(["']?)[^\s"'&;|]+\2/gi, "$1$2[redacted]$2"],
  [/("(?:password|passwd|secret|token|api[_-]?key|apikey|authorization|cookie|private[_-]?key)"\s*:\s*")[^"]*(")/gi, "$1[redacted]$2"],
  [/(\/\/[^/:@\s]+:)[^@\s/]+@/g, "$1[redacted]@"],
];
const LONG_TOKEN = /(?<![\w/.-])[A-Za-z0-9_+=-]{32,}(?![\w/.-])/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const looksLikeKey = (t) => {
  if (UUID.test(t)) return false;
  if (/^[0-9a-f]+$/i.test(t)) return t.length > 40; // a 40-character hex string is a git commit
  return /[A-Z]/.test(t) && /[a-z]/.test(t) && /\d/.test(t);
};

/** `text` with secrets removed. `extra`: exact values (the run's own token) removed wherever they appear. */
export function redact(text, extra = []) {
  let out = String(text);
  for (const v of extra) if (v && v.length >= 6) out = out.split(v).join("[redacted]");
  for (const [re, to] of REDACTIONS) out = out.replace(re, to);
  return out.replace(LONG_TOKEN, (t) => (looksLikeKey(t) ? "[redacted]" : t));
}

/** A job log as plain lines: timestamps and colour codes dropped, GitHub's markers made readable, blanks removed. */
export function cleanLines(log) {
  return String(log)
    .split(/\r?\n/)
    .map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s?/, "").replace(/\u001b\[[0-9;]*m/g, "").replace(/^##\[(error|warning|group|endgroup)\]/, "$1: ").trim())
    .filter(Boolean);
}

/**
 * The last `max` lines up to the failing step's own error: the log ends with the cleanup of the whole job ("Post job
 * cleanup", git config lines), which says nothing about the cause (the noise on the ticket for Release #12). So the
 * window ends at the LAST `error:` line (GitHub's ##[error]); a log with none ends at its "Post job cleanup." line,
 * or at its end. Each line is cut to MAX_LINE and redacted.
 */
export function failureLines(log, max = MAX_LINES, extra = []) {
  const lines = cleanLines(log);
  let end = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith("error: ")) {
      end = i;
      break;
    }
  }
  if (end < 0) {
    const post = lines.findIndex((l) => /^(?:group: )?Post job cleanup\.?$/i.test(l));
    end = (post > 0 ? post : lines.length) - 1;
  }
  return lines.slice(Math.max(0, end + 1 - max), end + 1).map((l) => redact(l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}…` : l, extra));
}

/** The failed steps of a run's jobs: one { job, step, jobId, jobUrl } each; a job that failed before any step counts once. */
export function failedSteps(jobs) {
  const out = [];
  for (const job of jobs) {
    if (!BAD.has(String(job.conclusion))) continue;
    const steps = (job.steps ?? []).filter((s) => BAD.has(String(s.conclusion)));
    for (const s of steps.length ? steps : [{ name: "(job failed before any step)" }]) out.push({ job: job.name, step: s.name, jobId: job.id, jobUrl: job.html_url ?? "" });
  }
  return out;
}

/** One comment: the marker line the server reads, then a plain account. `extra` are exact secret values to remove. */
export function buildComment({ workflow, job, step, runId, attempt, runUrl, jobUrl, lines }, extra = []) {
  const text = (s) => redact(String(s).replace(/[\r\n]+/g, " ").slice(0, 200), extra);
  const meta = { workflow: text(workflow), job: text(job), step: text(step), runId: Number(runId), attempt: Number(attempt) };
  const body = [
    `<!-- ${MARKER} ${JSON.stringify(meta).replace(/--/g, "- -")} -->`,
    `**${meta.workflow}** failed at **${meta.job}** → **${meta.step}** (run ${meta.runId}, attempt ${meta.attempt}).`,
    "",
    `- Run: ${runUrl}`,
    ...(jobUrl ? [`- Job: ${jobUrl}`] : []),
    "",
    `Last ${Math.min(lines.length, MAX_LINES)} lines up to the failing step's error (secrets redacted; kept here because the run can be deleted):`,
    "```",
    // Redacted again here: whatever builds a comment, no line reaches the post unredacted.
    ...lines.slice(-MAX_LINES).map((l) => redact(l, extra).replace(/```/g, "'''")),
    "```",
  ];
  return body.join("\n").slice(0, 30_000);
}

const api = (env, path) => `${env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}${path}`;
const headers = (token) => ({ authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" });

/** Reads the failed run's jobs and logs and posts (or, dry-run, prints) one comment per failed step. Returns the comments. */
export async function report(env = process.env, http = fetch) {
  const token = env.GITHUB_TOKEN;
  if (!token) throw new Error("GITHUB_TOKEN is not set");
  const { GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: runId } = env;
  // REPORT_SHA: a workflow started by workflow_run has GITHUB_SHA = main's tip, not the commit that failed (BOS-4154); GitHub
  // does not let a step override GITHUB_*, so the workflow passes the failed commit under this name.
  const sha = env.REPORT_SHA || env.GITHUB_SHA;
  if (!repo || !runId || !sha) throw new Error("GITHUB_REPOSITORY, GITHUB_RUN_ID and GITHUB_SHA must be set");
  const attempt = env.GITHUB_RUN_ATTEMPT ?? "1";
  const dry = env.CI_REPORT_DRY_RUN === "1";
  // REPORT_WORKFLOW: GITHUB_WORKFLOW is the file's name, so a Release rehearsal would be reported as a Release (BOS-4148).
  const workflow = env.REPORT_WORKFLOW || env.GITHUB_WORKFLOW || "workflow";
  const runUrl = `${env.GITHUB_SERVER_URL ?? "https://github.com"}/${repo}/actions/runs/${runId}`;
  const read = async (path, asText) => {
    const res = await http(api(env, path), { headers: headers(token), redirect: "follow", signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`GET ${path.split("?")[0]} answered ${res.status}`);
    return asText ? res.text() : res.json();
  };
  const jobs = (await read(`/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`)).jobs ?? [];
  const comments = [];
  for (const f of failedSteps(jobs).slice(0, MAX_REPORTS)) {
    let lines;
    try {
      lines = failureLines(await read(`/actions/jobs/${f.jobId}/logs`, true), MAX_LINES, [token]);
    } catch (err) {
      lines = [`(The job log couldn't be read: ${String(err.message).slice(0, 150)}. Open the job link above while the run still exists.)`];
    }
    comments.push(buildComment({ workflow, ...f, runId, attempt, runUrl, lines }, [token]));
  }
  if (!comments.length) comments.push(buildComment({ workflow, job: "(run)", step: "(no failing job found)", runId, attempt, runUrl, lines: [] }, [token]));
  for (const body of comments) {
    if (dry) {
      console.log(body);
      continue;
    }
    const res = await http(api(env, `/commits/${sha}/comments`), { method: "POST", headers: { ...headers(token), "content-type": "application/json" }, body: JSON.stringify({ body }), signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`POST the failure comment answered ${res.status}`);
  }
  console.log(`ci-failure-report: ${dry ? "printed" : "posted"} ${comments.length} comment${comments.length === 1 ? "" : "s"} on ${sha.slice(0, 8)}`);
  return comments;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  report().catch((err) => {
    // A failed report must not hide the failure it reports: say why here; the run is red for its own reason.
    console.error(`ci-failure-report: ${err.message}`);
    process.exit(1);
  });
}
