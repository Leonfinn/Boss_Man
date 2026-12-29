// The main-CI watcher (BOS-1072): when GitHub's CI fails on a project's main branch (a push, or the nightly
// schedule), Boss Man opens one ticket for each distinct failing step, adds later runs of the same failure to
// that ticket instead of opening another, and says so on it when main is green again. It is generic: it reads
// whatever workflows the repo has. It is quiet where it cannot work (no GitHub repo, no token that can read runs,
// no CI): the reason is kept as a status line the Settings page shows, and no ticket or card is sent.
import { and, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { redactForModel, type GitHostKind } from "@boss-man/shared";
import { parseRepoUrl } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { agents, decisions, projects, settings, ticketDependencies, ticketMessages, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { wakeWatchers } from "./watch-triggers.js";
import { tellOnce } from "./tell-once.js";
import { findReleaseManager } from "./release-log.js";
import { isBackgroundLaneTitle } from "./check-gate.js";
import { CI_PAUSED, rerunRunWith } from "./ci-publish.js";
import { ciPauseGate } from "./ci-token-pause.js";
import { errorLines, jobTimeLimit, readFailureLog, MAX_LINE, MAX_LINES, REHEARSAL_RUN_NAME, type CommitComment, type GitHostConfig, type WorkflowJob, type WorkflowRun, type gitHostService } from "./git-hosts.js";

/** The owner's switch: absent means on. Server-wide, like the other background watchers. */
export const MAIN_CI_SWITCH = "main_ci_watch";
const STATE_KEY = (projectId: string) => `main_ci:${projectId}`;
/** Only these run events are about main itself; a pull request's run is the gate's business. */
/** "workflow_run" (BOS-2299): a workflow that follows main's CI, such as Publish images, is main's business too. */
const EVENTS = new Set(["push", "schedule", "workflow_dispatch", "workflow_run"]);
const BAD = new Set(["failure", "timed_out"]);
/** BOS-3969: GitHub hiccups — a run cancelled or never started is not a code failure when no job/step failed. */
const HICCUP = new Set(["startup_failure", "cancelled"]);
/**
 * BOS-3969: only automated push runs may be auto-re-run on a hiccup. Manual (workflow_dispatch), scheduled (e.g.
 * Release, which explicitly never retries), and downstream workflow_run runs are never auto-re-run so the watcher
 * cannot re-trigger a Release or manual run the owner intentionally cancelled.
 */
const AUTO_RERUN_EVENTS = new Set(["push"]);
/** BOS-3969: most times the watcher will ask GitHub to re-run a single hiccup run, so it can never loop. */
const MAX_HICCUP_RERUNS = 1;
/** BOS-2795: the website republish (BOS-2787) is this job of this workflow (.github/workflows/install-test.yml). */
const SITE_WORKFLOW = "Install test";
const SITE_JOB = "site";
/**
 * BOS-4139: the daily install test (.github/workflows/live-install-test.yml) runs the install commands the LIVE website shows. A red
 * run is about the website and the release, not about the commit main happened to be at, so its ticket always goes to the CEO (never
 * to whoever merged last) and carries no list of suspect commits.
 */
export const DAILY_INSTALL_WORKFLOW = "Daily install test";
/** The one step that runs the page's commands. Only its failure says the website is broken (a test keeps it equal to the workflow). */
export const DAILY_INSTALL_STEP = "Run the install commands from the live website, unchanged";
const DAILY_INSTALL_JOB = /^live install/;
const DAILY_GATE_JOB = /^gate\b/;
/** GitHub's annotations when it loses or stops a machine: whatever step was running dies with it. */
const MACHINE_LOST = /lost communication with the server|received a shutdown signal/i;
const testsTheWebsite = (f: { job: string; step: string }) => DAILY_INSTALL_JOB.test(f.job) && (f.step === DAILY_INSTALL_STEP || f.step === "(timed out)");
/** How many older runs are read to find the first one that broke. */
const LOOK_BACK = 10;
/** Runs per page, and the most pages read back to the last pass's mark (BOS-2468): 500 runs, many hours of a busy main. */
const PER_PAGE = 100;
const MAX_PAGES = 5;
/** A run still unfinished this long after it was created (stuck in GitHub's queue) stops holding the mark back. */
const STUCK_MS = 24 * 60 * 60_000;
/** How many read gaps are kept, and how long one is named on the Settings line. */
const MAX_GAPS = 10;
const GAP_SHOWN_MS = 7 * 24 * 60 * 60_000;

/**
 * BOS-4154: the failure reports the Release and Publish workflows leave as commit comments (scripts/ci-failure-report.mjs),
 * which outlive a deleted run. Only a comment written by the workflow's own token counts: anyone with a GitHub account can
 * comment on a public repo's commit, and what is read here becomes the text of a ticket an agent acts on.
 */
export const REPORT_AUTHOR = "github-actions[bot]";
const REPORT_MARKER = "bossman-ci-failure";
/** A report older than this is never opened as a ticket (the first read has no mark, and must not dig up old failures). */
const REPORT_MAX_AGE_MS = 48 * 60 * 60_000;
/** A report whose run is still going waits for the run to be read; after this it is used as it is. */
const REPORT_RUN_WAIT_MS = 60 * 60_000;
const REPORT_MAX_LINES = 50;

export type FailureReport = { workflow: string; job: string; step: string; runId: number; attempt: number; lines: string[] };

/** The report in a commit comment, or null when it isn't one (wrong author, no marker line, unreadable): a comment is only text. */
export function parseFailureReport(c: Pick<CommitComment, "author" | "body">): FailureReport | null {
  if (c.author !== REPORT_AUTHOR) return null;
  const m = new RegExp(`^<!-- ${REPORT_MARKER} (\\{.*\\}) -->`).exec(c.body.split(/\r?\n/, 1)[0] ?? "");
  if (!m) return null;
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(m[1]!) as Record<string, unknown>;
  } catch {
    return null;
  }
  const text = (v: unknown) => (typeof v === "string" && v.trim() ? redactForModel(v.replace(/\s+/g, " ").trim().slice(0, 200)) : null);
  const workflow = text(meta.workflow);
  const job = text(meta.job);
  const step = text(meta.step);
  const runId = Number(meta.runId);
  if (!workflow || !job || !step || !Number.isInteger(runId) || runId <= 0) return null;
  const rows = c.body.split(/\r?\n/);
  const open = rows.findIndex((l) => l.trim() === "```");
  const close = rows.length - 1 - [...rows].reverse().findIndex((l) => l.trim() === "```");
  const lines = open >= 0 && close > open ? rows.slice(open + 1, close).slice(-REPORT_MAX_LINES).map((l) => redactForModel(l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)}…` : l)) : [];
  return { workflow, job, step, runId, attempt: Number.isInteger(Number(meta.attempt)) && Number(meta.attempt) > 0 ? Number(meta.attempt) : 1, lines };
}

/** The parent's rule, carried on every ticket this opens. */
export const NEVER_WEAKEN = "Fix the cause. Never make CI green by weakening a test: no skipping, loosening an assertion, raising a time limit or deleting the check just to pass.";

export type MainCiStatus =
  | { state: "off" }
  | { state: "no_github"; detail: string }
  | { state: "no_token"; detail: string }
  | { state: "unreadable"; detail: string }
  | { state: "no_ci"; detail: string }
  | { state: "green"; detail: string }
  | { state: "failing"; detail: string };

/** A commit since the last green run that changed a file the failing job names (BOS-1688): the only revert target worth offering. */
export type Suspect = { sha: string; message: string; reason: string };
/**
 * mainAt/lastGreen/suspects (BOS-1688): where main was, the last green commit of this workflow and the ranked
 * suspects between them. Absent on failures opened before them. R40's quarantine-or-revert wake reads suspects
 * through suspectsFor: an empty list means "no commit to revert".
 */
/**
 * job/step/named/scope (R40, BOS-1685): what the red covers, so a GitHub-only red holds only the merges that touch it
 * and the gate can tell main's known failure from a branch's own. `scope`: repo path prefixes (redScope); null or
 * absent means unknown, and an unknown scope holds every merge, as before R40.
 */
/** path (BOS-4205): the workflow's file (.github/workflows/x.yml), so an owner card linking it is matched; absent on older entries. */
export type OpenFailure = { ticketId: string; workflow: string; runs: string[]; path?: string; mainAt?: string; lastGreen?: string | null; suspects?: Suspect[]; job?: string; step?: string; named?: string[]; scope?: string[] | null };
/** Runs between two ids that were never read because they fell off the pages read (BOS-2468): the recorded reason they got no ticket. */
export type ReadGap = { afterId: number; beforeId: number; at: string };
/**
 * What has been read (BOS-2468). `low`: every main run with an id at or below it was judged (or came before the
 * watcher's record began). `judged`: run id → the attempt judged, for the runs still on the pages read. GitHub
 * lists runs by when they started, but they finish in any order (main's CI takes 7 to 30 minutes per push), so a run
 * is read when it finishes, whatever finished before it. `seen` is the old single mark per workflow, read once to
 * carry the record over.
 */
/** The newest finished Publish images run on main, kept so Release cards see a recent Publish failure before raising (BOS-4159). */
export type LatestPublishRun = {
  runId: number;
  runNumber?: number;
  conclusion: string | null;
  createdAt: string;
  headSha: string;
  url: string;
  failedSteps: Array<{ job: string; step: string }>;
};

export type PublishFailureNotice = {
  projectId: string;
  project: string;
  runId: number;
  runNumber?: number;
  conclusion: string;
  createdAt: string;
  headSha: string;
  url: string;
  failedSteps: Array<{ job: string; step: string }>;
};

/** BOS-4148: a run of release.yml that releases nothing (git-hosts.ts names it). Its file is the Release workflow's, so only the name tells. */
export function isRehearsalWorkflow(name: string): boolean {
  return name.trim().toLowerCase() === REHEARSAL_RUN_NAME.toLowerCase();
}

/** The Release itself (never a rehearsal of it): what someone waiting on a press is told about. */
export function isReleaseWorkflow(name: string, path?: string): boolean {
  if (isRehearsalWorkflow(name)) return false;
  const n = name.trim().toLowerCase();
  const p = (path ?? "").trim().toLowerCase();
  return n === "release" || p === "release.yml" || p.endsWith("/release.yml");
}

export function isPublishWorkflow(name: string, path?: string): boolean {
  const n = name.trim().toLowerCase();
  const p = (path ?? "").trim().toLowerCase();
  return n === "publish images" || p === "publish.yml" || p.endsWith("/publish.yml");
}

/** BOS-4159: these never go to main's newest merger (releaseOwner: the Release Manager, else the CEO; a rehearsal, the CEO). */
export const isReleaseOrPublishWorkflow = (name: string, path?: string): boolean => isRehearsalWorkflow(name) || isReleaseWorkflow(name, path) || isPublishWorkflow(name, path);

const RELEASE_CARD_RE = /actions\/workflows\/release\.yml|\brelease\.yml\b|\bactions\s*(?:→|->|>)\s*release\b|\b(?:start|run|press|re-run|rerun|re-press|repress)\s+(?:the\s+)?release\b|\brelease\s*(?:→|->|>)\s*run workflow\b/i;

/** Whether an owner decision card asks the owner to start or re-run the Release workflow (BOS-4159). */
export function isReleasePressCard(question: string, steps?: string[]): boolean {
  return RELEASE_CARD_RE.test([question, ...(steps ?? [])].join("\n"));
}

const VERSION_IN_TEXT_RE = /(?:^|[\s(/"'])v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)(?=$|[\s)/"',;:])/;

function versionFromText(text: string): string | null {
  const m = VERSION_IN_TEXT_RE.exec(text);
  return m ? m[1]! : null;
}

type ProjectState = {
  status: MainCiStatus & { at: string };
  seen?: Record<string, string>;
  open: Record<string, OpenFailure>;
  low?: number;
  judged?: Record<string, number>;
  /** BOS-3969: run id → how many times the watcher asked GitHub to re-run a hiccup, capped at MAX_HICCUP_RERUNS. */
  reruns?: Record<string, number>;
  /** BOS-3969: open non-code hiccup tickets (refused/capped re-runs, or non-push startup_failure), kept apart from R40's `open`. */
  hiccups?: Record<string, OpenHiccup>;
  gaps?: ReadGap[];
  /** BOS-4154: the id of the newest commit comment read for failure reports (every comment up to it has been judged). */
  commentMark?: number;
  /** BOS-4159: newest finished Publish images run on main, read before a Release card is raised. */
  latestPublish?: LatestPublishRun;
  /** BOS-4139: newest daily install test run on main that tested the website, green or red, shown by server_status. */
  latestDailyInstall?: LatestPublishRun;
  /** BOS-4225: when the watcher first saw any run of the Daily install test workflow for this project (even one that tested nothing), so the 36-hour alert can count from there before a result exists. */
  dailyInstallSeenAt?: string;
  /** BOS-4159: open ticket on the release owner's queue collecting cancelled Release runs when no press ticket is open. */
  cancelledReleaseTicketId?: string;
};
/** BOS-3969: an open hiccup ticket. `path` (BOS-4205): the workflow's file, on hiccups recorded since. */
export type OpenHiccup = { ticketId: string; workflow: string; runs: string[]; path?: string };

/** What server_status shows of the daily install test (BOS-4139): when it last ran, whether it passed, and where its output is. */
export type DailyInstallResult = {
  project: string;
  result: "pass" | "fail";
  /** When GitHub started the run (ISO). */
  at: string;
  runNumber?: number;
  /** The run page: its job logs and the kept output (artifact) are linked from there. */
  url: string;
  headSha: string;
  failedSteps: Array<{ job: string; step: string }>;
};

/** What the daily-install alert reads from the watcher's stored project state (BOS-4225). */
export type DailyInstallWatch = {
  /** The newest run that tested the website, or null if none has been read yet. */
  result: DailyInstallResult | null;
  /** When the watcher first saw any run of the workflow in a project with no stored result, if it has. */
  seen?: { project: string; at: string };
};

async function readDailyInstallWatch(db: Db, companyId: string): Promise<DailyInstallWatch> {
  const projRows = await db.select({ id: projects.id, name: projects.name }).from(projects).where(and(eq(projects.companyId, companyId), isNull(projects.archivedAt)));
  let best: DailyInstallResult | null = null;
  let seen: { project: string; at: string } | null = null;
  for (const p of projRows) {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, STATE_KEY(p.id)));
    const state = row?.value as ProjectState | undefined;
    const r = state?.latestDailyInstall;
    if (r) {
      if (best && Date.parse(best.at) >= Date.parse(r.createdAt)) continue;
      best = {
        project: p.name,
        result: BAD.has(String(r.conclusion)) ? "fail" : "pass",
        at: r.createdAt,
        ...(r.runNumber ? { runNumber: r.runNumber } : {}),
        url: r.url,
        headSha: r.headSha,
        failedSteps: r.failedSteps,
      };
    } else if (state?.dailyInstallSeenAt) {
      if (!seen || Date.parse(state.dailyInstallSeenAt) < Date.parse(seen.at)) seen = { project: p.name, at: state.dailyInstallSeenAt };
    }
  }
  return { result: best, ...(seen ? { seen } : {}) };
}

/** The newest daily install test run Boss Man has read on main for this company, across its projects, or null if none yet (BOS-4139). */
export async function latestDailyInstall(db: Db, companyId: string): Promise<DailyInstallResult | null> {
  return (await readDailyInstallWatch(db, companyId)).result;
}

/** The stored newest result and, when there is none, when the workflow was first seen (BOS-4225). */
export async function dailyInstallWatch(db: Db, companyId: string): Promise<DailyInstallWatch> {
  return readDailyInstallWatch(db, companyId);
}

/** The newest failed Publish images run on main for this company (or one project), or null if green/unknown (BOS-4159). */
export async function latestPublishFailure(db: Db, companyId: string, projectId?: string | null): Promise<PublishFailureNotice | null> {
  const projRows = projectId
    ? await db.select({ id: projects.id, name: projects.name }).from(projects).where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)))
    : await db.select({ id: projects.id, name: projects.name }).from(projects).where(and(eq(projects.companyId, companyId), isNull(projects.archivedAt)));
  for (const p of projRows) {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, STATE_KEY(p.id)));
    const s = row?.value as ProjectState | undefined;
    if (!s) continue;
    if (s.latestPublish) {
      if (BAD.has(String(s.latestPublish.conclusion))) {
        return {
          projectId: p.id,
          project: p.name,
          runId: s.latestPublish.runId,
          ...(s.latestPublish.runNumber ? { runNumber: s.latestPublish.runNumber } : {}),
          conclusion: String(s.latestPublish.conclusion),
          createdAt: s.latestPublish.createdAt,
          headSha: s.latestPublish.headSha,
          url: s.latestPublish.url,
          failedSteps: s.latestPublish.failedSteps,
        };
      }
      continue;
    }
    const openPub = Object.values(s.open ?? {}).filter((o) => isPublishWorkflow(o.workflow));
    if (openPub.length) {
      const first = openPub[0]!;
      return {
        projectId: p.id,
        project: p.name,
        runId: 0,
        conclusion: "failure",
        createdAt: s.status.at,
        headSha: first.mainAt ?? "",
        url: first.runs[first.runs.length - 1] ?? "",
        failedSteps: openPub.map((o) => ({ job: o.job ?? "(job)", step: o.step ?? "(step)" })),
      };
    }
  }
  return null;
}

/** Plain-English summary of a failed newest Publish images run, shown before a Release card is raised (BOS-4159). */
export function formatPublishFailureWarning(pub: PublishFailureNotice): string {
  const steps = pub.failedSteps.length ? pub.failedSteps.map((s) => `${s.job} → ${s.step}`).join("; ") : "an unknown step";
  const num = pub.runNumber ? ` #${pub.runNumber}` : "";
  const when = pub.createdAt ? ` at ${pub.createdAt}` : "";
  const link = pub.url ? ` (${pub.url})` : "";
  return `The newest Publish images run${num} on main failed${when} at ${steps}${link}.`;
}

/** The project's open main-CI failures (R40), keyed by failing step. A settings read only. */
export async function mainCiFailures(db: Db, projectId: string): Promise<OpenFailure[]> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, STATE_KEY(projectId)));
  return Object.values((row?.value as ProjectState | undefined)?.open ?? {});
}

/**
 * BOS-4205: every failure the watcher still holds open for a project, code failures and hiccups alike. An entry is
 * dropped by the watcher on the next finished run of that workflow that no longer shows it, so "held" means "no run
 * has passed since". Whether its ticket is still open is the caller's read.
 */
export async function mainCiHeldFailures(db: Db, projectId: string): Promise<{ failures: OpenFailure[]; hiccups: OpenHiccup[] }> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, STATE_KEY(projectId)));
  const s = row?.value as ProjectState | undefined;
  return { failures: Object.values(s?.open ?? {}), hiccups: Object.values(s?.hiccups ?? {}) };
}

/** The part of the repo a path belongs to (R40): `apps/<x>/`, `packages/<x>/`, else its top folder; a file at the root is itself. */
export function areaOf(path: string): string {
  const parts = path.split("/");
  if (parts.length === 1) return path;
  if ((parts[0] === "apps" || parts[0] === "packages") && parts.length > 2) return `${parts[0]}/${parts[1]}/`;
  return `${parts[0]}/`;
}

/**
 * The repo areas a red covers (R40): the failing workflow's file, plus the area of every file its error lines name.
 * A logged name is often package-relative (`test/a.test.ts`), so it is matched by suffix against main's tree; a name
 * that matches files in several areas covers all of them. Null (unknown) when nothing is named, a name matches no file,
 * or the tree couldn't be read: an unknown red holds every merge (fail closed).
 */
export function redScope(named: string[], workflowFile: string | null, tree: string[] | null): string[] | null {
  if (!named.length || !tree) return null;
  const out = new Set<string>(workflowFile ? [workflowFile] : []);
  for (const n of named) {
    const hits = tree.filter((p) => sameFile(p, n));
    if (!hits.length) return null;
    for (const p of hits) out.add(areaOf(p));
  }
  return [...out].sort();
}

/** One failing step, found in one run. */
export type Failure = { key: string; workflow: string; job: string; step: string; jobUrl: string; lines: string[] };

const keyOf = (workflow: string, job: string, step: string) => `${workflow} / ${job} / ${step}`.toLowerCase();

/**
 * BOS-4342: whether a ticket's title is a "Main's CI is failing" ticket for the same workflow/job/step check.
 * Standard watcher titles (`Main's CI is failing: W / J / S`) require an exact match (up to the 200-char title
 * limit) so a step name that is a prefix of another step never false-matches. Hand-titled tickets without the
 * 3-part format fall back to matching job and step (without crossing into another workflow when one is named).
 */
export function matchesFailureCheck(ticketTitle: string, f: Pick<Failure, "workflow" | "job" | "step">): boolean {
  const t = ticketTitle.trim().toLowerCase();
  if (!t.includes("main's ci is failing")) return false;
  const expected = `main's ci is failing: ${f.workflow} / ${f.job} / ${f.step}`.slice(0, 200).trim().toLowerCase();
  if (t === expected) return true;
  if (t.startsWith("main's ci is failing:") && t.split(" / ").length >= 3) return false;
  const wf = /^main's ci is failing:\s*([^/]+?)\s*\//.exec(t);
  if (wf && wf[1]!.trim() !== f.workflow.toLowerCase()) return false;
  return t.includes(f.job.toLowerCase()) && t.includes(f.step.toLowerCase());
}

const parseIsoMs = (s?: string | null): number | null => {
  if (!s) return null;
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
};

// The log trimming lives in git-hosts.ts, shared with the merge gate's CI bounce message (BOS-1667).
export { errorLines };

/** The most commits since the last green run whose files are read one by one (one compare call each). */
const MAX_RANGE = 20;
const FILE_EXT = "[cm]?[jt]sx?|sh|ya?ml|json|py|rs|go|css|vue|svelte|sql|toml";

/**
 * The files a failure's error lines name (BOS-1688), as logged: often relative to a package (`test/a.test.ts`),
 * so they are matched against a commit's repo paths by suffix. A bare name counts only for a test file:
 * `index.ts` alone would match half the repo.
 */
export function namedFiles(lines: string[]): string[] {
  // not state: a per-call local that dedupes the names.
  const out = new Set<string>();
  const re = new RegExp(`(?:^|[\\s(>"'\`\\[])((?:[\\w@.-]+/)*[\\w@.-]+\\.(?:${FILE_EXT}))(?=$|[\\s:)"'\`\\],>])`, "g");
  for (const line of lines)
    for (const m of line.matchAll(re)) {
      const p = m[1]!.replace(/^(\.\/)+/, "");
      if (p.includes("node_modules/") || p.startsWith("../")) continue;
      if (p.includes("/") || /\.(test|spec)\./.test(p)) out.add(p);
    }
  return [...out];
}

/** Whether a repo path is the file a log named (by path suffix, so `test/a.test.ts` finds `apps/server/test/a.test.ts`). */
const sameFile = (repoPath: string, named: string) => repoPath === named || repoPath.endsWith(`/${named}`);

/** One failed job of a branch's merge run, as the gate read it: the files its annotations and log lines name. */
export type BranchFailure = { job: string; step?: string; files: string[] };

/**
 * R40 (BOS-1685): whether every failed job of a branch's GitHub run is main's known red, and which reds. Each failure
 * must match one open red with a known scope exactly: the same job, the same failing step when the gate knows it, and
 * it names at least one file, every one of them a file the red named (so a new failing test is never taken as main's).
 * Null when any failure doesn't match: the gate then goes its usual way. `reds` are already limited to GitHub-only,
 * open reds whose scope the branch doesn't touch; that and the gate's own check passing are the caller's conditions.
 */
export function knownRedOnly(failed: BranchFailure[], reds: OpenFailure[]): OpenFailure[] | null {
  if (!failed.length) return null;
  // not state: a local of one call.
  const matched = new Set<OpenFailure>();
  for (const f of failed) {
    const red = reds.find(
      (r) =>
        !!r.scope?.length &&
        !!r.job &&
        r.job.toLowerCase() === f.job.toLowerCase() &&
        (!f.step || (!!r.step && r.step.toLowerCase() === f.step.toLowerCase())) &&
        f.files.length > 0 &&
        f.files.every((x) => (r.named ?? []).some((n) => sameFile(x, n) || sameFile(n, x))),
    );
    if (!red) return null;
    matched.add(red);
  }
  return [...matched];
}

export function mainCiService(
  db: Db,
  deps: {
    gitHosts: ReturnType<typeof gitHostService>;
    gitToken: (companyId: string) => Promise<string | undefined>;
    /** BOS-3969: optional second-account Actions token (GIT_CI_TOKEN), tried first when re-running a GitHub hiccup. */
    gitCiToken?: (companyId: string) => Promise<string | undefined>;
    /** work.createTicket. */
    createTicket: (projectId: string, input: { title: string; body: string; assigneeAgentId: string | null; urgent?: boolean; keptBySystem?: boolean; risk?: "medium"; state?: "ready" }) => Promise<{ id: string }>;
    /**
     * BOS-3247: a failing step on main joins an open shared-check fault with the same workflow, job and step (check-failure-key.ts
     * joinMainCiFailure). It never opens one and never counts as a ticket. Called once per run that shows the failure.
     */
    joinFault?: (p: { companyId: string; mainKey: string; url: string; line: string }) => Promise<unknown>;
    /** Wakes the assignee on the new ticket (scheduler.notify). */
    notify?: (agentId: string, input: { ticketId: string; reason: string; note: string; priority?: number }) => Promise<unknown>;
    now?: () => Date;
    log?: (msg: string) => void;
  },
) {
  const now = deps.now ?? (() => new Date());

  async function isOn(): Promise<boolean> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, MAIN_CI_SWITCH));
    return row?.value !== "off";
  }

  async function readState(projectId: string): Promise<ProjectState | null> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, STATE_KEY(projectId)));
    return (row?.value as ProjectState | undefined) ?? null;
  }

  async function writeState(projectId: string, s: ProjectState) {
    await db.insert(settings).values({ key: STATE_KEY(projectId), value: s }).onConflictDoUpdate({ target: settings.key, set: { value: s } });
  }

  async function say(companyId: string, ticketId: string, text: string) {
    await db.insert(ticketMessages).values({ companyId, ticketId, author: "system", text });
    await db.update(tickets).set({ lastActivityAt: now() }).where(eq(tickets.id, ticketId));
  }

  /** The failing steps of one failed run: from the jobs, with the log's (or the annotations') error lines. */
  async function failuresOf(cfg: GitHostConfig, token: string, run: WorkflowRun, known?: WorkflowJob[]): Promise<Failure[]> {
    const jobs: WorkflowJob[] = known ?? (await deps.gitHosts.runJobs(cfg, token, run.id));
    const daily = run.name === DAILY_INSTALL_WORKFLOW;
    const out: Failure[] = [];
    let annotations: Awaited<ReturnType<typeof deps.gitHosts.commitAnnotations>> | null = null;
    for (const job of jobs) {
      if (!BAD.has(String(job.conclusion))) {
        // BOS-3114 / BOS-3969: GitHub reports a job cut off at its timeout-minutes as "cancelled", not "timed_out".
        // Check annotations only for cancelled jobs that actually started on a runner, so queued cancels cost no extra
        // read while a real timeout regression on main is never masked as a GitHub hiccup.
        if (job.conclusion === "cancelled" && job.runner && typeof deps.gitHosts.jobAnnotations === "function") {
          const limit = jobTimeLimit(await deps.gitHosts.jobAnnotations(cfg, token, job.id));
          if (limit !== null) {
            const log = await readFailureLog(cfg, job.id, () => deps.gitHosts.jobLog(cfg, token, job.id));
            const timeoutLine = `Job exceeded its ${limit}-minute timeout-minutes limit.`;
            const lines = log.readable && log.lines.length && log.lines[0] !== "(The job log was empty.)" ? [timeoutLine, ...log.lines].slice(0, MAX_LINES) : [timeoutLine];
            // A time limit reached anywhere but in the install step says nothing about the website, so it gets a name of its own.
            const step = !daily || job.steps.some((s) => s.name === DAILY_INSTALL_STEP && s.conclusion === "cancelled") ? "(timed out)" : "(timed out outside the install)";
            out.push({ key: keyOf(run.name, job.name, step), workflow: run.name, job: job.name, step, jobUrl: job.url || run.url, lines });
          }
        }
        continue;
      }
      const steps = job.steps.filter((s) => BAD.has(String(s.conclusion)));
      // BOS-4159: read the job log once per failed job, then isolate each failing step's own lines so earlier
      // passing steps and post-job cleanup lines are not quoted as the error.
      let rawLog: string | null = null;
      let rawErr: unknown = null;
      let logFetched = false;
      const fetchRaw = async () => {
        if (!logFetched) {
          logFetched = true;
          try {
            rawLog = await deps.gitHosts.jobLog(cfg, token, job.id);
          } catch (e) {
            rawErr = e;
          }
        }
        if (rawErr) throw rawErr;
        return rawLog ?? "";
      };
      // A job that failed without a failing step (cancelled setup, runner lost) is one failure of its own.
      const failingSteps = steps.length ? steps : [{ number: 0, name: "(job failed before any step)", status: "completed", conclusion: "failure" as string | null }];
      for (const step of failingSteps) {
        const log = await readFailureLog(cfg, job.id, fetchRaw, steps.length ? step : undefined);
        let lines = log.lines;
        if (!log.readable) {
          // The shared reader says why the log is out of reach; the check-run annotations may still carry error lines.
          annotations ??= await deps.gitHosts.commitAnnotations(cfg, token, run.headSha).catch(() => []);
          const fromAnnotations = (annotations.find((a) => a.name === job.name)?.lines ?? []).slice(0, MAX_LINES).map((l) => redactForModel(l.slice(0, MAX_LINE)));
          if (fromAnnotations.length) lines = fromAnnotations;
        }
        // A lost machine fails the step it was on. Its own name keeps it apart from a real failure of that step.
        const lost = daily && typeof deps.gitHosts.jobAnnotations === "function" && MACHINE_LOST.test(JSON.stringify(await deps.gitHosts.jobAnnotations(cfg, token, job.id)));
        const name = lost ? "(machine lost)" : step.name;
        out.push({ key: keyOf(run.name, job.name, name), workflow: run.name, job: job.name, step: name, jobUrl: job.url || run.url, lines });
      }
    }
    return out;
  }

  /** The company's live Release Manager, or the CEO when the company has none (BOS-4159). A rehearsal's red goes to the CEO (BOS-4148). */
  async function releaseOwner(companyId: string, workflow = ""): Promise<{ agentId: string | null; name: string | null; isReleaseManager: boolean }> {
    const rm = isRehearsalWorkflow(workflow) ? null : await findReleaseManager(db, companyId);
    if (rm) return { agentId: rm.id, name: rm.name, isReleaseManager: true };
    const [ceo] = await db.select({ id: agents.id, name: agents.name }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
    return { agentId: ceo?.id ?? null, name: ceo?.name ?? null, isReleaseManager: false };
  }

  /** Open tickets currently blocked on an open owner card for a Release press (BOS-4159). */
  async function releasePressWaiters(companyId: string): Promise<Array<{ id: string; companyId: string; assigneeAgentId: string | null; version: string | null }>> {
    const openCards = await db
      .select({ id: decisions.id, question: decisions.question, context: decisions.context })
      .from(decisions)
      .where(and(eq(decisions.companyId, companyId), eq(decisions.status, "open")));
    const releaseCards = openCards.filter((c) => {
      const ctx = (c.context ?? {}) as { steps?: string[]; handSteps?: string[] };
      return isReleasePressCard(c.question, [...(ctx.steps ?? []), ...(ctx.handSteps ?? [])]);
    });
    if (!releaseCards.length) return [];
    const cardIds = releaseCards.map((c) => c.id);
    const cardById = new Map(releaseCards.map((c) => [c.id, c]));
    const versionOfCard = (c: { question: string; context: unknown }) => {
      const ctx = (c.context ?? {}) as { steps?: string[]; handSteps?: string[] };
      return versionFromText([c.question, ...(ctx.steps ?? []), ...(ctx.handSteps ?? [])].join("\n"));
    };
    const depsRows = await db
      .select({ ticketId: ticketDependencies.blockedTicketId, decisionId: ticketDependencies.blockerDecisionId })
      .from(ticketDependencies)
      .where(inArray(ticketDependencies.blockerDecisionId, cardIds));
    const ticketVersion = new Map<string, string | null>();
    for (const d of depsRows) {
      const card = d.decisionId ? cardById.get(d.decisionId) : undefined;
      if (!ticketVersion.has(d.ticketId)) ticketVersion.set(d.ticketId, card ? versionOfCard(card) : null);
    }
    for (const c of releaseCards) {
      const ctx = (c.context ?? {}) as { ticketId?: string; alsoBlockedTicketIds?: string[] };
      const v = versionOfCard(c);
      for (const tid of [ctx.ticketId, ...(ctx.alsoBlockedTicketIds ?? [])]) {
        if (tid && !ticketVersion.has(tid)) ticketVersion.set(tid, v);
      }
    }
    const ids = [...ticketVersion.keys()];
    if (!ids.length) return [];
    const openTickets = await db
      .select({ id: tickets.id, companyId: tickets.companyId, assigneeAgentId: tickets.assigneeAgentId })
      .from(tickets)
      .where(and(eq(tickets.companyId, companyId), inArray(tickets.id, ids), ne(tickets.systemState, "done")));
    return openTickets.map((t) => ({ ...t, version: ticketVersion.get(t.id) ?? null }));
  }

  /**
   * BOS-4159 and BOS-4154: a failed Release run is posted (the run link, the failing step, its error lines) on each open ticket
   * blocked on an owner card for a Release press, and that ticket's assignee is woken, once per run and ticket. Used by the
   * pass that reads the run and by the pass that reads the failure report of a run that was deleted before it could be read.
   */
  async function tellPressWaiters(companyId: string, runId: number, message: string, wakeNote: string, exceptTicketIds: ReadonlySet<string>) {
    for (const wt of await releasePressWaiters(companyId)) {
      if (exceptTicketIds.has(wt.id)) continue;
      await say(wt.companyId, wt.id, message);
      if (wt.assigneeAgentId && deps.notify) {
        const [assignee] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.id, wt.assigneeAgentId), isNull(agents.retiredAt)));
        if (assignee) {
          const notify = deps.notify;
          await tellOnce(`release press failed ${runId} ${wt.id}`, () => notify(assignee.id, { ticketId: wt.id, reason: "main CI failed", note: wakeNote, priority: 2 }), deps.log);
        }
      }
    }
  }

  /** Record one line for a cancelled Release run on the waiting press ticket or the release owner's queue (BOS-4159). */
  async function recordCancelledRelease(
    p: { id: string; companyId: string; name: string; defaultBranch: string },
    state: ProjectState,
    run: WorkflowRun,
  ) {
    const waiters = await releasePressWaiters(p.companyId);
    const version = versionFromText(run.displayTitle ?? "") ?? waiters.find((w) => w.version)?.version ?? null;
    const runLabel = run.runNumber ? `run #${run.runNumber}` : `run ${run.id}`;
    const parts = [run.createdAt, ...(version ? [`version ${version}`] : []), ...(run.headSha ? [`commit ${run.headSha.slice(0, 8)}`] : [])];
    const line = `Cancelled Release ${runLabel} (${parts.join(", ")}): ${run.url}`;
    if (waiters.length) {
      for (const wt of waiters) await say(wt.companyId, wt.id, line);
      return;
    }
    const openRelease = Object.values(state.open).find((o) => isReleaseWorkflow(o.workflow));
    if (openRelease && (await ticketOpen(openRelease.ticketId))) {
      await say(p.companyId, openRelease.ticketId, line);
      return;
    }
    if (state.cancelledReleaseTicketId && (await ticketOpen(state.cancelledReleaseTicketId))) {
      await say(p.companyId, state.cancelledReleaseTicketId, line);
      return;
    }
    const ro = await releaseOwner(p.companyId);
    const t = await deps.createTicket(p.id, {
      title: `Cancelled Release runs`,
      body: `${line}\n\nBoss Man records cancelled Release runs here so none are lost.`,
      assigneeAgentId: ro.agentId,
      risk: "medium",
      state: "ready",
    });
    state.cancelledReleaseTicketId = t.id;
  }

  /** The ticket whose merge produced `sha`: its assignee takes the failure; otherwise the CEO. */
  async function breaker(projectId: string, companyId: string, sha: string, workflow = ""): Promise<{ agentId: string | null; ticketTitle: string | null; byCeo: boolean; lead: string | null }> {
    if (workflow === DAILY_INSTALL_WORKFLOW) {
      const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
      return { agentId: ceo?.id ?? null, ticketTitle: null, byCeo: true, lead: null };
    }
    const [t] = await db.select({ assignee: tickets.assigneeAgentId, title: tickets.title }).from(tickets).where(and(eq(tickets.projectId, projectId), eq(tickets.mergeCommit, sha)));
    let lead: string | null = null;
    if (t?.assignee) {
      const [a] = await db.select({ id: agents.id, name: agents.name, title: agents.title }).from(agents).where(and(eq(agents.id, t.assignee), isNull(agents.retiredAt)));
      // A background-lane agent never takes it: Boss Man doesn't interrupt a run, so urgent work would wait behind their long low-priority one (BOS-1635).
      if (a && !isBackgroundLaneTitle(a.title)) return { agentId: a.id, ticketTitle: t.title, byCeo: false, lead: null };
      if (a) lead = a.name;
    }
    const [ceo] = await db.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)));
    return { agentId: ceo?.id ?? null, ticketTitle: t?.title ?? null, byCeo: true, lead };
  }

  /**
   * The current streak of failures in one workflow: its first failed run (where main was when it started failing,
   * not necessarily what broke it, BOS-1688) and the last green run before it, if one is in reach. A cancelled or
   * skipped run says nothing either way and is stepped over.
   */
  const streak = (runs: WorkflowRun[], from: WorkflowRun) => {
    let first = from;
    let green: WorkflowRun | null = null;
    for (const r of runs.slice(runs.indexOf(from) + 1, runs.indexOf(from) + 1 + LOOK_BACK)) {
      if (r.name !== from.name) continue;
      if (r.status !== "completed") continue;
      if (BAD.has(String(r.conclusion))) first = r;
      else if (r.conclusion === "success") {
        green = r;
        break;
      }
    }
    return { first, green };
  };

  /**
   * The commits on main from the last green run to the first failed one, ranked by whether they changed a file the
   * failing job names or the workflow's own file (BOS-1688). `note` says why there are none, or what limited the search.
   */
  async function suspectsOf(
    cfg: GitHostConfig,
    token: string,
    f: Failure,
    first: WorkflowRun,
    green: WorkflowRun | null,
  ): Promise<{ suspects: Suspect[]; others: Array<{ sha: string; message: string }>; note: string | null }> {
    const none = (note: string) => ({ suspects: [], others: [], note });
    if (!green) return none(`No green run of "${f.workflow}" was found in the last ${LOOK_BACK} runs, so there is no range of commits to search.`);
    if (green.headSha === first.headSha)
      return none(`Main didn't change between the last green run and the first failure (both at ${first.headSha.slice(0, 8)}): no commit broke it. Look at the test itself: flaky, a date or time, or something outside the repo.`);
    let range: Awaited<ReturnType<typeof deps.gitHosts.compareDetail>>;
    try {
      range = await deps.gitHosts.compareDetail(cfg, token, green.headSha, first.headSha);
    } catch (err) {
      return none(`Boss Man couldn't read the commits between them (${(err as Error).message}); on GitHub the token needs Repository permissions → Contents: Read-only for this.`);
    }
    // Main's own commits (each merge), newest first: the first-parent chain back to the green one. A branch's
    // inner commits are part of their merge and are never listed apart.
    const bySha = new Map(range.commits.map((c) => [c.sha, c]));
    const chain: Array<{ sha: string; message: string; parents: string[] }> = [];
    for (let c = bySha.get(first.headSha); c && c.sha !== green.headSha; c = bySha.get(c.parents[0] ?? "")) chain.push(c);
    if (!chain.length) return none(`Boss Man couldn't trace main from ${green.headSha.slice(0, 8)} to ${first.headSha.slice(0, 8)} (was main rewritten?).`);
    const looked = chain.slice(0, MAX_RANGE);
    const named = namedFiles(f.lines);
    const workflowFile = first.path ?? null;
    const scored: Array<Suspect & { score: number }> = [];
    const others: Array<{ sha: string; message: string }> = [];
    for (const c of looked) {
      let files: string[] = [];
      try {
        files = chain.length === 1 ? range.files : c.parents[0] ? (await deps.gitHosts.compareDetail(cfg, token, c.parents[0], c.sha)).files : [];
      } catch {
        // Not readable: listed as checked-and-clear would be wrong, so it stays among the others with a mark.
        others.push({ sha: c.sha, message: `${c.message} (its files couldn't be read)` });
        continue;
      }
      const hits = named.filter((n) => files.some((p) => sameFile(p, n)));
      const touchesWorkflow = !!workflowFile && files.includes(workflowFile);
      if (!hits.length && !touchesWorkflow) {
        others.push({ sha: c.sha, message: c.message });
        continue;
      }
      const reason = [hits.length ? `changed ${hits.slice(0, 3).join(", ")}${hits.length > 3 ? ` and ${hits.length - 3} more named in the error lines` : ""}` : "", touchesWorkflow ? `changed the workflow file ${workflowFile}` : ""].filter(Boolean).join("; ");
      // A file the error names outweighs the workflow file; more named files rank higher; ties keep main's order (newest first).
      scored.push({ sha: c.sha, message: c.message, reason, score: hits.length * 10 + (touchesWorkflow ? 1 : 0) });
    }
    const suspects = scored.sort((a, b) => b.score - a.score).map(({ sha, message, reason }) => ({ sha, message, reason }));
    const notes = [
      chain.length > looked.length ? `Only the newest ${looked.length} of ${chain.length} commits since the last green run were checked.` : "",
      !named.length ? `The error lines name no file${workflowFile ? ", so only the workflow file was looked for" : ""}: a commit that changed the failing code itself can't be told apart here.` : "",
    ].filter(Boolean);
    return { suspects, others, note: notes.join(" ") || null };
  }

  const ticketOfCommit = async (projectId: string, sha: string) => {
    const [t] = await db.select({ title: tickets.title }).from(tickets).where(and(eq(tickets.projectId, projectId), eq(tickets.mergeCommit, sha)));
    return t?.title ?? null;
  };
  const short = (sha: string, message?: string) => `${sha.slice(0, 8)}${message ? ` "${message.split("\n")[0]!.slice(0, 120)}"` : ""}`;

  const ticketOpen = async (ticketId: string) => {
    const [t] = await db.select({ s: tickets.systemState }).from(tickets).where(and(eq(tickets.id, ticketId), ne(tickets.systemState, "done")));
    return !!t;
  };

  /** Drops the open failures of `workflow` that `passed` says this run is over, saying so on each ticket still open. */
  async function clearFailures(state: ProjectState, workflow: string, run: WorkflowRun, passed: (o: OpenFailure, key: string) => boolean) {
    for (const [key, o] of Object.entries(state.open)) {
      if (o.workflow !== workflow || !passed(o, key)) continue;
      if (await ticketOpen(o.ticketId)) {
        const [t] = await db.select({ companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, o.ticketId));
        const text =
          workflow === DAILY_INSTALL_WORKFLOW
            ? `The daily install test is green again for this: ${DAILY_GATE_JOB.test(o.job ?? "") ? "its first job passed" : "the install commands ran and passed"} (${run.url}). You can close this ticket.`
            : `Main's CI is green again for this: "${workflow}" passed (${run.url}). If your fix is what turned it green, you can close this ticket.`;
        if (t) await say(t.companyId, o.ticketId, text);
      }
      delete state.open[key];
    }
  }

  /**
   * BOS-3969: opens (or updates) a plain-English ticket when a hiccup cannot be auto-resolved (refused re-run, capped
   * repeat, or non-push startup_failure such as broken YAML in release.yml/publish.yml). Kept in `state.hiccups`
   * rather than `state.open` so it doesn't masquerade as a code failure or block the merge line as an unknown-scope red.
   */
  async function openHiccupTicket(
    p: { id: string; companyId: string; name: string; defaultBranch: string },
    state: ProjectState,
    run: WorkflowRun,
    workflow: string,
    reason: string,
  ) {
    const hiccups = (state.hiccups ??= {});
    const hKey = keyOf(workflow, "(hiccup)", String(run.conclusion));
    const known = hiccups[hKey];
    if (known && (await ticketOpen(known.ticketId))) {
      if (!known.runs.includes(run.url)) {
        known.runs.push(run.url);
        const [t] = await db.select({ companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, known.ticketId));
        if (t) await say(t.companyId, known.ticketId, `Happened again on ${p.defaultBranch}: ${run.url} (${run.conclusion}, ${reason}).`);
      }
      return;
    }
    const owner = isReleaseOrPublishWorkflow(workflow, run.path)
      ? await releaseOwner(p.companyId, workflow)
      : await db
          .select({ id: agents.id, name: agents.name })
          .from(agents)
          .where(and(eq(agents.companyId, p.companyId), eq(agents.role, "ceo"), isNull(agents.retiredAt)))
          .then((r) => ({ agentId: r[0]?.id ?? null, name: r[0]?.name ?? null, isReleaseManager: false }));
    const isStartup = run.conclusion === "startup_failure";
    const title = (isStartup
      ? `Main's CI couldn't start: ${workflow} (startup_failure)`
      : `Main's CI was cancelled without a failing job: ${workflow}`
    ).slice(0, 200);
    const body = [
      isStartup
        ? `GitHub Actions ended a "${workflow}" run on ${p.defaultBranch} in ${p.name} as startup_failure with zero jobs created.`
        : `GitHub Actions ended a "${workflow}" run on ${p.defaultBranch} in ${p.name} as cancelled with no failing job or step.`,
      "",
      `- Run: ${run.url} (${run.event}, ${run.createdAt})`,
      `- Workflow: ${workflow}${run.path ? ` (${run.path})` : ""}`,
      `- Why this ticket was opened: ${reason}`,
      "",
      isStartup
        ? `Check ${run.path ?? "the workflow file"} for a YAML syntax or configuration error. If the workflow file is valid and this was a GitHub hiccup, trigger a manual re-run in Actions.`
        : `No code or test failure was reported. Check GitHub Actions and trigger a manual re-run if needed.`,
      "",
      "Boss Man opens one ticket per workflow hiccup and says here when main is green again.",
    ].join("\n");
    const t = await deps.createTicket(p.id, { title, body, assigneeAgentId: owner.agentId, urgent: isStartup, keptBySystem: isStartup, risk: "medium", state: "ready" });
    hiccups[hKey] = { ticketId: t.id, workflow, runs: [run.url], ...(run.path ? { path: run.path } : {}) };
    await writeState(p.id, state);
    if (owner.agentId && deps.notify) {
      await tellOnce(`main CI hiccup ticket ${t.id}`, () => deps.notify!(owner.agentId!, { ticketId: t.id, reason: "main CI hiccup", note: `${title}: ${reason}`, priority: isStartup ? 2 : 1 }), deps.log);
    }
  }

  /**
   * BOS-4154: opens (or adds to) the ticket for a failure a workflow reported on the commit, when the run itself can't give
   * it: a run deleted before the watcher read it (Release #12 was) leaves no job and no log, but the comment keeps the
   * failing step and its last lines. A run the watcher reads itself is left to its own path (richer: suspects, scope).
   * Comments are read oldest first; the mark moves up to the newest one judged, and stops just below a report whose run
   * is still going, which is read again once the run has finished.
   */
  async function readFailureReports(
    p: { id: string; companyId: string; name: string; repoUrl: string | null; defaultBranch: string },
    cfg: GitHostConfig,
    token: string,
    state: ProjectState,
    runs: WorkflowRun[],
  ) {
    if (typeof deps.gitHosts.recentCommitComments !== "function") return;
    const comments = await deps.gitHosts.recentCommitComments(cfg, token, state.commentMark ?? 0);
    if (!comments.length) return;
    // not state: per-pass locals. `runs` holds the manual Release run read through quietWorkflowRuns too (BOS-2664).
    const byId = new Map(runs.map((r) => [r.id, r]));
    let hold: number | null = null;
    for (const c of comments) {
      const report = parseFailureReport(c);
      const age = now().getTime() - Date.parse(c.createdAt);
      if (!report || age > REPORT_MAX_AGE_MS) continue;
      const run = byId.get(report.runId);
      if (run && run.status !== "completed" && age < REPORT_RUN_WAIT_MS) {
        hold ??= c.id;
        continue;
      }
      // The watcher's own path judged this run (and opened or joined its ticket): nothing more to add.
      if ((state.judged?.[report.runId] ?? 0) >= report.attempt) continue;
      const runUrl = `${(p.repoUrl ?? "").replace(/\.git$/, "").replace(/\/+$/, "")}/actions/runs/${report.runId}`;
      const key = keyOf(report.workflow, report.job, report.step);
      // BOS-4159: a failed Release run is also told to the tickets waiting on a Release press (the ones the run's own pass would tell).
      const releaseRun = isReleaseWorkflow(report.workflow);
      const runLabel = run?.runNumber ? `Release run #${run.runNumber}` : `Release run ${report.runId}`;
      const tellPress = (mainCiTicketId: string) =>
        releaseRun
          ? tellPressWaiters(
              p.companyId,
              report.runId,
              [`${runLabel} failed on ${p.defaultBranch}: ${runUrl}`, "", `- Failing step: ${report.job} → ${report.step}`, "```", ...report.lines, "```", "", `The run is gone or too old to list; this is its failure report: ${c.url}`].join("\n"),
              `${runLabel} failed at ${report.job} → ${report.step} (${runUrl}). Error lines are posted on this ticket.`,
              new Set([mainCiTicketId]),
            )
          : Promise.resolve();
      if (deps.joinFault) await deps.joinFault({ companyId: p.companyId, mainKey: key, url: runUrl, line: `Main's CI failed at ${report.job} → ${report.step}.` }).catch((err: Error) => deps.log?.(`main CI: joining a check fault failed: ${err.message}`));
      const known = state.open[key];
      if (known && (await ticketOpen(known.ticketId))) {
        if (!known.runs.includes(runUrl)) {
          known.runs.push(runUrl);
          const [t] = await db.select({ companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, known.ticketId));
          if (t) await say(t.companyId, known.ticketId, `Failed again on main: ${runUrl} (${report.job} → ${report.step}). That run is gone, but its failure report on the commit is kept: ${c.url}`);
          await writeState(p.id, state);
          await tellPress(known.ticketId);
        }
        continue;
      }
      const title = `Main's CI is failing: ${report.workflow} / ${report.job} / ${report.step}`.slice(0, 200);
      const [byHand] = (await db.select({ id: tickets.id, title: tickets.title, body: tickets.body }).from(tickets).where(and(eq(tickets.projectId, p.id), ne(tickets.systemState, "done"))))
        .filter((t) => !(t.body ?? "").includes("Boss Man opens one ticket for each failing step") && t.title.toLowerCase().includes("main's ci is failing") && t.title.toLowerCase().includes(report.job.toLowerCase()) && t.title.toLowerCase().includes(report.step.toLowerCase()));
      if (byHand) {
        state.open[key] = { ticketId: byHand.id, workflow: report.workflow, runs: [runUrl] };
        await writeState(p.id, state);
        continue;
      }
      // BOS-4159: Release and Publish images failures go to the Release Manager (else CEO), never main's newest merger.
      const who = isReleaseOrPublishWorkflow(report.workflow)
        ? await (async () => {
            const ro = await releaseOwner(p.companyId, report.workflow);
            return { agentId: ro.agentId, ticketTitle: await ticketOfCommit(p.id, c.sha), byCeo: !ro.isReleaseManager, lead: null };
          })()
        : await breaker(p.id, p.companyId, c.sha);
      const body = [
        `A GitHub workflow failed on ${p.defaultBranch} in ${p.name}, and left its failure report on the commit (the run itself ${run ? "is still there" : "is gone or too old to list"}).`,
        "",
        `- Run: ${runUrl} (attempt ${report.attempt})`,
        `- Workflow: ${report.workflow}`,
        `- Job: ${report.job}`,
        `- Step: ${report.step}`,
        `- Report: ${c.url || "(on the commit)"}`,
        `- The commit was ${short(c.sha)}.`,
        who.ticketTitle ? `- That commit came from the ticket "${who.ticketTitle}" (that alone doesn't make it the cause).` : "- Boss Man couldn't tell which ticket that commit came from.",
        "- No suspect list: with the run gone Boss Man can't compare it with the last green run. Read the lines below first.",
        "",
        "The last lines up to the failing step's error, as the workflow recorded them (secrets redacted):",
        "```",
        ...(report.lines.length ? report.lines : ["(the report holds no log lines)"]),
        "```",
        "",
        NEVER_WEAKEN,
        "",
        "Boss Man opens one ticket for each failing step and adds later failed runs here. It says here when main is green again.",
      ].join("\n");
      const t = await deps.createTicket(p.id, { title, body, assigneeAgentId: who.agentId, urgent: true, keptBySystem: true, risk: "medium", state: "ready" });
      const named = namedFiles(report.lines);
      const tree = named.length ? await Promise.resolve().then(() => deps.gitHosts.treePaths(cfg, token, c.sha)).catch(() => null) : null;
      state.open[key] = { ticketId: t.id, workflow: report.workflow, runs: [runUrl], mainAt: c.sha, lastGreen: null, suspects: [], job: report.job, step: report.step, named, scope: redScope(named, null, tree) };
      await writeState(p.id, state);
      await record(db, { companyId: p.companyId, ticketId: t.id, kind: "main_ci_failure", summary: `Opened for a failure report on ${p.defaultBranch}`, at: now() });
      const notify = deps.notify;
      const agentId = who.agentId;
      if (agentId && notify) await tellOnce(`main CI ticket ${t.id}`, () => notify(agentId, { ticketId: t.id, reason: "main CI failed", note: `Main's CI failed at ${report.job} → ${report.step}. ${NEVER_WEAKEN}`, priority: 2 }), deps.log);
      await wakeWatchers(db, deps.notify, "github_main_failed", `${report.job} → ${report.step} on ${p.defaultBranch}, ticket ${t.id}`, { exceptTicketId: t.id }).catch(() => undefined);
      await tellPress(t.id);
    }
    const newest = comments[comments.length - 1]!.id;
    state.commentMark = hold !== null ? Math.max(hold - 1, state.commentMark ?? 0) : newest;
  }

  async function watchProject(p: { id: string; companyId: string; name: string; repoUrl: string | null; gitHost: string | null; gitApiBase: string | null; defaultBranch: string }) {
    const prev: ProjectState = (await readState(p.id)) ?? { status: { state: "green" as const, detail: "", at: "" }, open: {} };
    const state: ProjectState = { status: prev.status, open: { ...prev.open }, judged: { ...prev.judged }, reruns: { ...prev.reruns }, hiccups: { ...prev.hiccups }, gaps: [...(prev.gaps ?? [])], ...(prev.commentMark !== undefined ? { commentMark: prev.commentMark } : {}), ...(prev.low !== undefined ? { low: prev.low } : {}), ...(prev.seen ? { seen: prev.seen } : {}), ...(prev.latestPublish ? { latestPublish: prev.latestPublish } : {}), ...(prev.latestDailyInstall ? { latestDailyInstall: prev.latestDailyInstall } : {}), ...(prev.dailyInstallSeenAt ? { dailyInstallSeenAt: prev.dailyInstallSeenAt } : {}), ...(prev.cancelledReleaseTicketId ? { cancelledReleaseTicketId: prev.cancelledReleaseTicketId } : {}) };
    const stamp = now().toISOString();
    const setStatus = (s: MainCiStatus) => (state.status = { ...s, at: stamp });
    const addr = p.repoUrl ? parseRepoUrl(p.repoUrl) : null;
    if (!addr || p.gitHost !== "github" || !p.gitApiBase) {
      setStatus({ state: "no_github", detail: "This project's code isn't on GitHub, so there is no GitHub CI to watch." });
      return writeState(p.id, state);
    }
    const token = await deps.gitToken(p.companyId);
    if (!token) {
      setStatus({ state: "no_token", detail: "No git token is set for this company, so main's GitHub CI can't be read." });
      return writeState(p.id, state);
    }
    const cfg: GitHostConfig = { kind: p.gitHost as GitHostKind, apiBase: p.gitApiBase, owner: addr.owner, repo: addr.repo, companyId: p.companyId, projectId: p.id, tokenName: "GIT_TOKEN" };
    // The old single mark per workflow (before BOS-2468), carried over once: the lowest of them is the new mark.
    const oldSeen = state.low === undefined && state.seen ? Object.entries(state.seen).map(([w, k]) => ({ workflow: w, id: Number(k.split(":")[0]) })).filter((s) => s.id > 0) : [];
    if (oldSeen.length) state.low = Math.min(...oldSeen.map((s) => s.id));
    const judged = state.judged!;
    const reruns = state.reruns!;
    let fetched: WorkflowRun[] = [];
    // True when the pages read go back to the mark, or hold main's whole history.
    let reached = state.low === undefined;
    try {
      // not state: a per-pass local that drops a run that moved onto the next page while it was read.
      const ids = new Set<number>();
      for (let page = 1; page <= MAX_PAGES; page++) {
        const rows = await deps.gitHosts.workflowRuns(cfg, token, p.defaultBranch, PER_PAGE, page);
        for (const r of rows) if (!ids.has(r.id)) ids.add(r.id), fetched.push(r);
        if (rows.length < PER_PAGE || (state.low !== undefined && rows.some((r) => r.id <= state.low!))) {
          reached = true;
          break;
        }
        if (state.low === undefined) break;
      }
    } catch (err) {
      setStatus({ state: "unreadable", detail: `The token can't read main's CI runs (${(err as Error).message}).` });
      return writeState(p.id, state);
    }
    fetched = fetched.sort((a, b) => b.id - a.id);
    let runs = fetched.filter((r) => EVENTS.has(r.event));
    // BOS-2664: a quiet workflow (a manual Release) has no run in the pages, however many are read. When there is no mark
    // to page back to (first pass, or a gap), each workflow's own newest finished run is read too. Not part of `fetched`:
    // it must not pull the mark down to a run from long ago. `extra` lets those runs be read although below the mark.
    // not state: a per-pass local.
    const extra = new Set<number>();
    if (state.low === undefined || !reached) {
      try {
        const have = new Set(runs.filter((r) => r.status === "completed").map((r) => r.name));
        // BOS-4148: 100 a workflow, not the default 5: rehearsals share the Release's file and would crowd out its last real run.
        const quiet = (await deps.gitHosts.quietWorkflowRuns?.(cfg, token, p.defaultBranch, 100)) ?? [];
        const added = new Map<string, WorkflowRun>();
        for (const r of quiet.sort((a, b) => b.id - a.id)) if (EVENTS.has(r.event) && r.status === "completed" && !have.has(r.name) && !added.has(r.name)) added.set(r.name, r);
        for (const r of added.values()) extra.add(r.id);
        runs = [...runs, ...added.values()].sort((a, b) => b.id - a.id);
      } catch (err) {
        // Not fatal: the pages already read still count; the next pass has a mark, so this is the last chance only on a first pass or gap.
        deps.log?.(`main CI: couldn't read each workflow's newest run (${(err as Error).message})`);
      }
    }
    if (!runs.length) {
      setStatus({ state: "no_ci", detail: "No CI runs on main were found." });
      return writeState(p.id, state);
    }
    // BOS-4225: remember when the Daily install test workflow was first seen, even if its runs never reached the install step.
    if (!state.dailyInstallSeenAt && runs.some((r) => r.name === DAILY_INSTALL_WORKFLOW)) state.dailyInstallSeenAt = stamp;
    if (oldSeen.length) {
      // What the old mark had judged: each workflow's marked run and every run of it listed below.
      for (const s of oldSeen) for (const r of runs) if (r.name === s.workflow && r.id <= s.id && r.status === "completed") judged[r.id] = r.attempt;
      delete state.seen;
    }
    const oldest = fetched[fetched.length - 1]!;
    if (state.low === undefined) {
      // First pass with no record: only each workflow's newest finished run is read, as before; older finished runs
      // count as judged. A run still going is read when it finishes (BOS-2468).
      // not state: a per-pass local, each workflow's newest finished run id.
      const newestOf = new Map<string, number>();
      for (const r of runs) if (r.status === "completed" && !newestOf.has(r.name)) newestOf.set(r.name, r.id);
      for (const r of runs) if (r.status === "completed" && newestOf.get(r.name) !== r.id) judged[r.id] = r.attempt;
      state.low = oldest.id - 1;
    } else if (!reached) {
      // More runs since the last pass than the pages hold: the ones in between are never read. Said where the owner
      // and the CEO can see it, so a red among them has a recorded reason rather than silence.
      const gap: ReadGap = { afterId: state.low, beforeId: oldest.id, at: stamp };
      state.gaps = [...state.gaps!, gap].slice(-MAX_GAPS);
      deps.log?.(`main CI: runs on ${p.defaultBranch} after ${gap.afterId} and before ${gap.beforeId} were not read: more than ${MAX_PAGES * PER_PAGE} runs since the last pass`);
      await record(db, { companyId: p.companyId, kind: "main_ci_gap", summary: `Main's CI watcher couldn't read every run on ${p.defaultBranch} in ${p.name}: more than ${MAX_PAGES * PER_PAGE} runs since its last pass, so runs started before ${oldest.createdAt} that finished since were not checked.`, detail: gap, at: now() });
      state.low = oldest.id - 1;
    }
    const low = state.low!;

    // BOS-4342: per-pass caches for checking whether a failing run's commit is older than a fix already on main.
    // not state: a per-pass local.
    const compareCache = new Map<string, boolean | null>();
    let mainHeadPromise: Promise<string | null> | null = null;
    const readMainHead = () => {
      if (!mainHeadPromise) {
        mainHeadPromise =
          typeof deps.gitHosts.branchHead === "function"
            ? deps.gitHosts.branchHead(cfg, token, p.defaultBranch).catch(() => null)
            : Promise.resolve(null);
      }
      return mainHeadPromise;
    };
    const isCommitNewer = async (olderSha: string, newerSha: string, newerAtMs: number | null, olderAtMs: number | null): Promise<boolean> => {
      if (!olderSha || !newerSha || olderSha === newerSha) return false;
      const cacheKey = `${olderSha}...${newerSha}`;
      let ahead = compareCache.get(cacheKey);
      if (ahead === undefined) {
        if (typeof deps.gitHosts.compareDetail === "function") {
          try {
            const cmp = await deps.gitHosts.compareDetail(cfg, token, olderSha, newerSha);
            ahead = cmp.status ? cmp.status === "ahead" : cmp.commits.some((c) => c.sha === newerSha);
          } catch {
            ahead = null;
          }
        } else {
          ahead = null;
        }
        compareCache.set(cacheKey, ahead);
      }
      if (ahead !== null) return ahead;
      return newerAtMs !== null && olderAtMs !== null && newerAtMs > olderAtMs;
    };
    const hasNewerCommitOnMain = async (
      run: WorkflowRun,
      runCommitAt: number | null,
      latestMerged: { mergeCommit: string | null; mergedAt: Date | null; stateChangedAt: Date } | undefined,
    ): Promise<boolean> => {
      const mainHead = await readMainHead();
      if (mainHead) {
        if (mainHead === run.headSha) return false;
        const headNewer = await isCommitNewer(run.headSha, mainHead, null, null);
        if (headNewer) return true;
        if (compareCache.get(`${run.headSha}...${mainHead}`) === false) return false;
      }
      if (latestMerged?.mergeCommit) {
        const mergedAtMs = latestMerged.mergedAt?.getTime() ?? null;
        if (await isCommitNewer(run.headSha, latestMerged.mergeCommit, mergedAtMs, runCommitAt)) return true;
      }
      const newerRun = fetched.find((r) => r.id > run.id && r.headSha && r.headSha !== run.headSha);
      if (newerRun) {
        const newerAt = parseIsoMs(newerRun.headTimestamp) ?? parseIsoMs(newerRun.createdAt);
        if (await isCommitNewer(run.headSha, newerRun.headSha, newerAt, runCommitAt)) return true;
        if (compareCache.get(`${run.headSha}...${newerRun.headSha}`) === null && newerRun.event === "push" && (newerAt === null || runCommitAt === null || newerAt >= runCommitAt)) return true;
      }
      return false;
    };
    const fixedByNewerTicket = async (run: WorkflowRun, f: Failure): Promise<{ id: string; companyId: string; title: string } | null> => {
      if (!run.headSha) return null;
      const rows = await db
        .select({
          id: tickets.id,
          companyId: tickets.companyId,
          title: tickets.title,
          systemState: tickets.systemState,
          outcome: tickets.outcome,
          mergeCommit: tickets.mergeCommit,
          mergedAt: tickets.mergedAt,
          stateChangedAt: tickets.stateChangedAt,
        })
        .from(tickets)
        .where(and(eq(tickets.projectId, p.id), or(isNotNull(tickets.mergeCommit), eq(tickets.systemState, "done"))));
      const runMerged = rows.find((t) => t.mergeCommit === run.headSha);
      const runCommitAt = runMerged?.mergedAt?.getTime() ?? parseIsoMs(run.headTimestamp) ?? parseIsoMs(run.createdAt);
      const runCreatedAt = parseIsoMs(run.createdAt);
      const candidates = rows
        .filter((t) => t.outcome !== "cancelled" && matchesFailureCheck(t.title, f))
        .sort((a, b) => (b.mergedAt?.getTime() ?? b.stateChangedAt.getTime()) - (a.mergedAt?.getTime() ?? a.stateChangedAt.getTime()));
      if (!candidates.length) return null;
      for (const t of candidates) {
        if (!t.mergeCommit) continue;
        const fixAt = (t.mergedAt ?? (t.systemState === "done" ? t.stateChangedAt : null))?.getTime() ?? null;
        if (await isCommitNewer(run.headSha, t.mergeCommit, fixAt, runCommitAt)) return t;
      }
      const doneCandidates = candidates.filter((t) => !t.mergeCommit && t.systemState === "done");
      if (!doneCandidates.length) return null;
      const latestMerged = rows
        .filter((t) => !!t.mergeCommit && t.mergeCommit !== run.headSha)
        .sort((a, b) => (b.mergedAt?.getTime() ?? 0) - (a.mergedAt?.getTime() ?? 0))[0];
      for (const t of doneCandidates) {
        const doneAt = t.stateChangedAt.getTime();
        if (runCommitAt === null || doneAt <= runCommitAt) continue;
        if (run.event !== "workflow_run" && runCreatedAt !== null && doneAt <= runCreatedAt) continue;
        if (await hasNewerCommitOnMain(run, runCommitAt, latestMerged)) return t;
      }
      return null;
    };

    // The newest finished run of each workflow is what main looks like now.
    const latest = new Map<string, WorkflowRun>();
    for (const r of runs) if (r.status === "completed" && !latest.has(r.name)) latest.set(r.name, r);
    let failing = 0;
    const hiccupWorkflows: string[] = [];
    for (const [workflow, newest] of latest) {
      let newestFailed = BAD.has(String(newest.conclusion)) || Object.values(state.open).some((o) => o.workflow === workflow && o.runs.includes(newest.url));
      if (newestFailed) failing++;
      let newestFound: Failure[] | null = null;
      // Every finished run not judged yet, in the order they finished: a newer run that finished first (green,
      // cancelled or skipped) must not hide an older red one (BOS-1703, BOS-2468). A re-run (a new attempt) of a run
      // still on the pages is read again.
      const pending = runs
        .filter((r) => r.name === workflow && r.status === "completed" && judged[r.id] !== r.attempt && (r.id > low || judged[r.id] !== undefined || extra.has(r.id)))
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id - b.id);
      // Left in the log so the next missed run can be told apart: not polled, not finished, or read and judged.
      if (pending.length) deps.log?.(`main CI: ${workflow}: reading ${pending.map((r) => `${r.id}:${r.conclusion}`).join(", ")} (mark ${low})`);
      for (const run of pending) {
      const bad = BAD.has(String(run.conclusion));
      const hiccup = HICCUP.has(String(run.conclusion));
      if (!bad && !hiccup && run.conclusion !== "success") {
        // Skipped or neutral: says nothing either way.
        judged[run.id] = run.attempt;
        continue;
      }
      // BOS-4148: a rehearsal that found nothing to rehearse ends green with its release job skipped. That says nothing
      // either way, so an earlier red rehearsal stays open. BOS-4139: the same for a daily install test whose machines
      // were skipped (nothing new on the website), which would otherwise call a broken install command fixed.
      const dailyRun = workflow === DAILY_INSTALL_WORKFLOW;
      const testingJob = isRehearsalWorkflow(workflow) ? /^release$/ : dailyRun ? DAILY_INSTALL_JOB : null;
      // A red daily install run is judged by what its jobs did too: it may have tested nothing.
      let jobs: WorkflowJob[] | undefined;
      if (testingJob && (run.conclusion === "success" || dailyRun)) {
        try {
          jobs = await deps.gitHosts.runJobs(cfg, token, run.id);
        } catch (err) {
          deps.log?.(`main CI: couldn't read run ${run.id}: ${(err as Error).message}`);
          break;
        }
      }
      const gatePassed = !!jobs?.some((j) => DAILY_GATE_JOB.test(j.name) && j.conclusion === "success");
      // Every machine must have run the page's commands and passed; one that could not run proves nothing about the other.
      const installs = jobs?.filter((j) => testingJob?.test(j.name) && j.conclusion !== "skipped") ?? [];
      const installPassed = installs.length > 0 && (run.conclusion === "success" || installs.every((j) => j.steps.some((s) => s.name === DAILY_INSTALL_STEP && s.conclusion === "success")));
      if (run.conclusion === "success" && testingJob) {
        if (!installs.length) {
          if (dailyRun && gatePassed) await clearFailures(state, workflow, run, (o) => DAILY_GATE_JOB.test(o.job ?? ""));
          judged[run.id] = run.attempt;
          if (run.id === newest.id && !newestFailed && Object.values(state.open).some((o) => o.workflow === workflow)) {
            newestFailed = true;
            failing++;
          }
          continue;
        }
      }
      let found: Failure[] = [];
      if (bad || hiccup) {
        try {
          found = await failuresOf(cfg, token, run, jobs);
        } catch (err) {
          // Try again next pass: the run isn't marked seen.
          deps.log?.(`main CI: couldn't read run ${run.id}: ${(err as Error).message}`);
          // Stop here: newer pending runs of this workflow wait too, so the order is kept and nothing is marked seen past the unread run.
          break;
        }
        // BOS-3969: a cancelled or startup-failed run with no failing job/step (and no timeout-minutes cut-off) is not
        // a code fault. Never open a "fix the code" ticket or clear existing open failures; auto-re-run only automated
        // push runs once, and open a plain-English hiccup/workflow ticket when a re-run is refused/capped or a non-push
        // workflow hits startup_failure (e.g. broken YAML in release.yml or publish.yml).
        if (hiccup && !found.length) {
          const superseded = runs.some((r) => r.name === workflow && r.id > run.id);
          const canAutoRerun = AUTO_RERUN_EVENTS.has(run.event);
          const count = reruns[run.id] ?? 0;
          const capped = count >= MAX_HICCUP_RERUNS || run.attempt > 1;
          if (run.conclusion === "cancelled" && isReleaseWorkflow(workflow, run.path)) {
            // BOS-4159: a cancelled Release run (even if superseded by a later press) always leaves one line of record.
            const summary = `GitHub hiccup on ${p.defaultBranch} in ${p.name}: "${workflow}" (${run.event}) was cancelled with no failing job (${run.url}); recorded one line for the release.`;
            deps.log?.(`main CI: ${summary}`);
            await record(db, { companyId: p.companyId, kind: "main_ci_hiccup", summary, detail: { runId: run.id, workflow, event: run.event, conclusion: run.conclusion, url: run.url, action: "cancelled_release_recorded" }, at: now() });
            await recordCancelledRelease(p, state, run);
          } else if (superseded) {
            deps.log?.(`main CI: ${workflow}: run ${run.id} ended as ${run.conclusion} with no failing job (superseded by a newer run); skipping`);
          } else if (!canAutoRerun) {
            if (run.conclusion === "startup_failure") {
              const reason = `${run.event} runs are not auto-re-run`;
              const summary = `GitHub hiccup on ${p.defaultBranch} in ${p.name}: "${workflow}" (${run.event}) ended as startup_failure with no jobs (${run.url}); not auto-re-running, opened a ticket.`;
              deps.log?.(`main CI: ${summary}`);
              await record(db, { companyId: p.companyId, kind: "main_ci_hiccup", summary, detail: { runId: run.id, workflow, event: run.event, conclusion: run.conclusion, url: run.url, action: "startup_failure_non_push" }, at: now() });
              await openHiccupTicket(p, state, run, workflow, reason);
            } else {
              const summary = `GitHub hiccup on ${p.defaultBranch} in ${p.name}: "${workflow}" (${run.event}) was cancelled with no failing job (${run.url}); not auto-re-running a non-push run.`;
              deps.log?.(`main CI: ${summary}`);
              await record(db, { companyId: p.companyId, kind: "main_ci_hiccup", summary, detail: { runId: run.id, workflow, event: run.event, conclusion: run.conclusion, url: run.url, action: "skipped_non_push" }, at: now() });
            }
          } else if (capped) {
            const reason = "already re-run once and still ended with no failing job";
            const summary = `GitHub hiccup on ${p.defaultBranch} in ${p.name}: "${workflow}" ended as ${run.conclusion} with no failing job (${run.url}); already re-run once, not re-running again.`;
            deps.log?.(`main CI: ${summary}`);
            await record(db, { companyId: p.companyId, kind: "main_ci_hiccup", summary, detail: { runId: run.id, workflow, event: run.event, conclusion: run.conclusion, url: run.url, action: "capped" }, at: now() });
            await openHiccupTicket(p, state, run, workflow, reason);
          } else if (typeof deps.gitHosts.rerunRun === "function") {
            const actionsToken = await deps.gitCiToken?.(p.companyId);
            // BOS-4238: a refusal of the second account's token as suspended, blocked or revoked pauses it and is never answered with GIT_TOKEN.
            const answer = await rerunRunWith(deps.gitHosts, { cfg, token, ...(actionsToken ? { actionsToken, pause: ciPauseGate(db, p.companyId) } : {}), companyId: p.companyId, projectId: p.id }, run.id);
            const got = answer.ok;
            if (!answer.ok && answer.paused) {
              const summary = `GitHub hiccup on ${p.defaultBranch} in ${p.name}: "${workflow}" ended as ${run.conclusion} with no failing job (${run.url}); ${CI_PAUSED} (GitHub refused the second account's token: ${answer.said ?? answer.why}), so no re-run was asked for with either token. Re-run it on GitHub by hand if it matters.`;
              deps.log?.(`main CI: ${summary}`);
              await record(db, { companyId: p.companyId, kind: "main_ci_hiccup", summary, detail: { runId: run.id, workflow, event: run.event, conclusion: run.conclusion, url: run.url, action: "rerun_paused" }, at: now() });
              judged[run.id] = run.attempt;
              await writeState(p.id, state);
              continue;
            }
            reruns[run.id] = count + 1;
            const summary = got
              ? `GitHub hiccup on ${p.defaultBranch} in ${p.name}: "${workflow}" ended as ${run.conclusion} with no failing job (${run.url}); requested a re-run.`
              : `GitHub hiccup on ${p.defaultBranch} in ${p.name}: "${workflow}" ended as ${run.conclusion} with no failing job (${run.url}); GitHub refused the re-run (a manual re-run is needed).`;
            deps.log?.(`main CI: ${summary}`);
            await record(db, { companyId: p.companyId, kind: "main_ci_hiccup", summary, detail: { runId: run.id, workflow, event: run.event, conclusion: run.conclusion, url: run.url, action: got ? "rerun_requested" : "rerun_refused" }, at: now() });
            if (!got) await openHiccupTicket(p, state, run, workflow, "GitHub refused the automatic re-run");
          } else {
            const summary = `GitHub hiccup on ${p.defaultBranch} in ${p.name}: "${workflow}" ended as ${run.conclusion} with no failing job (${run.url}).`;
            deps.log?.(`main CI: ${summary}`);
            await record(db, { companyId: p.companyId, kind: "main_ci_hiccup", summary, detail: { runId: run.id, workflow, event: run.event, conclusion: run.conclusion, url: run.url, action: "recorded" }, at: now() });
            if (run.conclusion === "startup_failure") await openHiccupTicket(p, state, run, workflow, "automatic re-run is unavailable");
          }
          judged[run.id] = run.attempt;
          await writeState(p.id, state);
          continue;
        }
        if (bad && !found.length) found = [{ key: keyOf(workflow, "(run)", "(no failing job found)"), workflow, job: "(run)", step: "(no failing job found)", jobUrl: run.url, lines: [] }];
        if (run.id === newest.id && found.length && !newestFailed) {
          newestFailed = true;
          failing++;
        }
        if (run.id === newest.id) newestFound = found;
      }
      const isFailure = bad || found.length > 0;
      // BOS-4139: the newest run that really tested the website, for server_status (a green one too, so "passed at <time>" shows).
      const broken = found.filter(testsTheWebsite);
      if (dailyRun && (broken.length || installPassed) && run.id >= (state.latestDailyInstall?.runId ?? 0)) {
        state.latestDailyInstall = {
          runId: run.id,
          ...(run.runNumber ? { runNumber: run.runNumber } : {}),
          conclusion: !broken.length ? "success" : bad ? String(run.conclusion) : "failure",
          createdAt: run.createdAt,
          headSha: run.headSha,
          url: run.url,
          failedSteps: [...new Map(broken.map((f) => [f.key, { job: f.job, step: f.step }])).values()],
        };
      }
      const current = new Set(found.map((f) => f.key));
      // Failures this workflow no longer shows: green again. A daily install run clears only what it got past.
      await clearFailures(state, workflow, run, (o, key) => !current.has(key) && (!dailyRun || (DAILY_GATE_JOB.test(o.job ?? "") ? gatePassed : installPassed)));
      if (!isFailure && state.hiccups) {
        for (const [key, h] of Object.entries(state.hiccups)) {
          if (h.workflow !== workflow) continue;
          if (await ticketOpen(h.ticketId)) {
            const [t] = await db.select({ companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, h.ticketId));
            if (t) await say(t.companyId, h.ticketId, `Main's CI is green again for this: "${workflow}" passed (${run.url}). You can close this ticket.`);
          }
          delete state.hiccups[key];
        }
      }
      for (const f of found) {
        const known = state.open[f.key];
        if (known && (await ticketOpen(known.ticketId))) {
          // BOS-3247: an open shared-check fault for this workflow, job and step takes main's failure as one more finding.
          if (isFailure && deps.joinFault) await deps.joinFault({ companyId: p.companyId, mainKey: f.key, url: run.url, line: `Main's CI failed at ${f.job} → ${f.step}.` }).catch((err: Error) => deps.log?.(`main CI: joining a check fault failed: ${err.message}`));
          if (!known.runs.includes(run.url)) {
            known.runs.push(run.url);
            const [t] = await db.select({ companyId: tickets.companyId }).from(tickets).where(eq(tickets.id, known.ticketId));
            if (t) await say(t.companyId, known.ticketId, `Failed again on main: ${run.url} (${f.job} → ${f.step}).`);
          }
          continue;
        }
        if (known) delete state.open[f.key];
        // BOS-4139: the daily install test is about the live website, so it is named for what a visitor loses, but only when
        // the page's commands really ran and failed. Any other red step is the test's own fault, and not urgent.
        const daily = f.workflow === DAILY_INSTALL_WORKFLOW;
        const testFault = daily && !testsTheWebsite(f);
        const heading = !daily ? "Main's CI is failing" : testFault ? "The daily install test could not run cleanly" : "The website's install command fails its daily test";
        const title = `${heading}: ${daily ? "" : `${f.workflow} / `}${f.job} / ${f.step}`.slice(0, 200);
        // A ticket opened by hand for this same failure counts: don't open a second one (BOS-1703).
        // (Tickets this watcher opened carry its closing line in the body; one it called green earlier is not "by hand", so a second break opens a fresh one.)
        const [byHand] = (await db.select({ id: tickets.id, title: tickets.title, body: tickets.body }).from(tickets).where(and(eq(tickets.projectId, p.id), ne(tickets.systemState, "done"))))
          .filter((t) => !(t.body ?? "").includes("Boss Man opens one ticket for each failing step") && t.title.toLowerCase().includes(heading.toLowerCase()) &&t.title.toLowerCase().includes(f.job.toLowerCase()) && t.title.toLowerCase().includes(f.step.toLowerCase()));
        if (byHand) {
          if (isFailure && deps.joinFault) await deps.joinFault({ companyId: p.companyId, mainKey: f.key, url: run.url, line: `Main's CI failed at ${f.job} → ${f.step}.` }).catch((err: Error) => deps.log?.(`main CI: joining a check fault failed: ${err.message}`));
          state.open[f.key] = { ticketId: byHand.id, workflow, runs: [run.url], job: f.job, step: f.step, ...(run.path ? { path: run.path } : {}) };
          continue;
        }
        // BOS-4342: don't open a new ticket for a run on a commit older than a merged or done fix for the same check;
        // add a note to that fix ticket instead so an already-fixed run never wakes an urgent infra run.
        const fixedBy = await fixedByNewerTicket(run, f);
        if (fixedBy) {
          const alreadyNoted = (await db.select({ text: ticketMessages.text }).from(ticketMessages).where(eq(ticketMessages.ticketId, fixedBy.id))).some((m) => m.text.includes(run.url));
          if (!alreadyNoted) {
            await say(
              fixedBy.companyId,
              fixedBy.id,
              `Skipped opening a new ticket for an older failed run on ${p.defaultBranch} (${run.headSha.slice(0, 8)}, before this fix): ${run.url} (${f.job} → ${f.step}).`,
            );
          }
          deps.log?.(`main CI: ${workflow}: skipped opening a new ticket for ${f.job} → ${f.step} on ${run.headSha.slice(0, 8)} (already fixed by ticket ${fixedBy.id})`);
          continue;
        }
        // BOS-3247: an open shared-check fault for this workflow, job and step takes main's failure as one more finding.
        if (isFailure && deps.joinFault) await deps.joinFault({ companyId: p.companyId, mainKey: f.key, url: run.url, line: `Main's CI failed at ${f.job} → ${f.step}.` }).catch((err: Error) => deps.log?.(`main CI: joining a check fault failed: ${err.message}`));
        // BOS-1688: where main was is not what broke it (a scheduled run fails wherever main happens to be). The
        // ticket names both ends of the range and only calls a commit a suspect if it changed the failing job's files.
        const { first, green } = streak(runs, run);
        // BOS-4139: no suspect commits for the daily install test: it fails when the page, a release or GitHub changes, wherever main is.
        const blame = daily ? { suspects: [], others: [], note: null } : await suspectsOf(cfg, token, f, first, green);
        const top = blame.suspects[0];
        // BOS-4159: Release and Publish images failures go to the Release Manager (else CEO), never main's newest merger.
        // BOS-4139: the daily install test always goes to the CEO (breaker handles it), so it never takes the release path.
        const who = !daily && isReleaseOrPublishWorkflow(workflow, run.path)
          ? await (async () => {
              const ro = await releaseOwner(p.companyId, workflow);
              const ticketTitle = await ticketOfCommit(p.id, top?.sha ?? first.headSha);
              return { agentId: ro.agentId, ticketTitle, byCeo: !ro.isReleaseManager, lead: null };
            })()
          : await breaker(p.id, p.companyId, top?.sha ?? first.headSha, f.workflow);
        const suspectLines = await Promise.all(
          blame.suspects.map(async (s, i) => {
            const from = await ticketOfCommit(p.id, s.sha);
            return `  ${i + 1}. ${short(s.sha, s.message)}: ${s.reason}${from ? ` (ticket "${from}")` : ""}`;
          }),
        );
        const body = testFault
          ? [
              `The daily install test in ${p.name} failed at a step that does not run the page's commands, or lost its machine. This does not say the website's install command is broken.`,
              "",
              `- Run: ${run.url} (${run.event}, ${run.createdAt})`,
              `- Job: ${f.job}${f.jobUrl ? ` (${f.jobUrl})` : ""}`,
              `- Step: ${f.step}`,
              "- Likely causes: a GitHub fault (checkout, the cache, a lost machine), the Docker mirror, or a fault in the test itself. The next run tries again.",
              "",
              "Error lines (secrets redacted):",
              "```",
              ...f.lines,
              "```",
              "",
              NEVER_WEAKEN,
              "",
              "Boss Man opens one ticket for each failing step and adds later failed runs here. It says here when a later run gets past this.",
            ].join("\n")
          : daily
          ? [
              `The daily install test failed in ${p.name}: a visitor who pastes the install command from the live website would not end up with a running Boss Man.`,
              "",
              `- Run: ${run.url} (${run.event}, ${run.createdAt})`,
              `- Job: ${f.job}${f.jobUrl ? ` (${f.jobUrl})` : ""}`,
              `- Step: ${f.step}`,
              `- What it does: it reads the live install guide, runs each install command exactly as the page shows it on a clean machine and checks that Boss Man answers /api/health. This is about the live website and the newest release, not about the commit main was at (${short(run.headSha, run.headMessage)}).`,
              `- Where to look: the run's artifacts (live-install-amd64 and live-install-arm64): result.json says why, output-N.log is the full output of command N.`,
              "- Likely causes: the page shows a command that cannot work (a download that is a 404, a placeholder), the newest release lacks a file the command needs, GitHub changed, or an image or dependency moved.",
              "",
              "Error lines (secrets redacted):",
              "```",
              ...f.lines,
              "```",
              "",
              NEVER_WEAKEN,
              "",
              "Boss Man opens one ticket for each failing step and adds later failed runs here. It says here when the test passes again.",
            ].join("\n")
          : [
          `GitHub CI is failing on ${p.defaultBranch} in ${p.name}.`,
          "",
          `- Run: ${run.url} (${run.event}, ${run.createdAt})`,
          `- Workflow: ${f.workflow}`,
          `- Job: ${f.job}${f.jobUrl ? ` (${f.jobUrl})` : ""}`,
          `- Step: ${f.step}`,
          `- Main was at ${short(run.headSha, run.headMessage)} when this run failed. That is where main was, not what broke it.`,
          ...(first.id !== run.id ? [`- It has failed since main was at ${short(first.headSha, first.headMessage)} (${first.url}).`] : []),
          green ? `- Last green run of "${f.workflow}": main at ${short(green.headSha, green.headMessage)} (${green.url}).` : `- Last green run: none in reach.`,
          ...(top
            ? [`- Suspects (commits since the last green run that changed the failing job's files), most likely first:`, ...suspectLines]
            : [`- No suspect: no commit since the last green run changed a file the error lines name${first.path ? " or the workflow file" : ""}. Don't undo a commit for this.`]),
          ...(blame.others.length ? [`- Also since the last green run (didn't touch those files): ${blame.others.slice(0, 10).map((o) => short(o.sha, o.message)).join("; ")}${blame.others.length > 10 ? ` and ${blame.others.length - 10} more` : ""}.`] : []),
          ...(blame.note ? [`- ${blame.note}`] : []),
          who.ticketTitle
            ? top
              ? `- The top suspect came from the ticket "${who.ticketTitle}".`
              : `- Main's commit at the first failure came from the ticket "${who.ticketTitle}" (that alone doesn't make it the cause).`
            : "- Boss Man couldn't tell which ticket that commit came from.",
          ...(who.lead ? [`- Lead: ${who.lead} merged that ticket (background lane, so this went to the CEO to give to a foreground agent).`] : []),
          "",
          "Error lines (secrets redacted):",
          "```",
          ...f.lines,
          "```",
          "",
          NEVER_WEAKEN,
          "",
          "Boss Man opens one ticket for each failing step and adds later failed runs here. It says here when main is green again.",
        ].join("\n");
        const t = await deps.createTicket(p.id, { title, body, assigneeAgentId: who.agentId, urgent: !testFault, keptBySystem: !testFault, risk: "medium", state: "ready" });
        // R40: what this red covers. One tree read per ticket opened; a failed read leaves the scope unknown (holds all).
        const named = namedFiles(f.lines);
        const tree = named.length ? await Promise.resolve().then(() => deps.gitHosts.treePaths(cfg, token, run.headSha)).catch(() => null) : null;
        const scope = redScope(named, run.path ?? null, tree);
        state.open[f.key] = { ticketId: t.id, workflow, runs: [run.url], mainAt: run.headSha, lastGreen: green?.headSha ?? null, suspects: blame.suspects, job: f.job, step: f.step, named, scope, ...(run.path ? { path: run.path } : {}) };
        // Saved at once: if a later ticket in this pass fails, the next pass must not open this one again.
        await writeState(p.id, state);
        await record(db, { companyId: p.companyId, ticketId: t.id, kind: "main_ci_failure", summary: `Opened for a failing step on ${p.defaultBranch}`, at: now() });
        // BOS-2632: a failed wake is logged, not retried: the urgent ticket just opened and assigned is itself the backstop
        // (its assignment and the missed-work sweep wake the agent on it).
        const notify = deps.notify;
        const agentId = who.agentId;
        if (agentId && notify) await tellOnce(`main CI ticket ${t.id}`, () => notify(agentId, { ticketId: t.id, reason: "main CI failed", note: `${daily ? heading : "Main's CI failed"} at ${f.job} → ${f.step}. ${NEVER_WEAKEN}`, priority: 2 }), deps.log);
        await wakeWatchers(db, deps.notify, "github_main_failed", `${f.job} → ${f.step} on ${p.defaultBranch}, ticket ${t.id}`, { exceptTicketId: t.id }).catch(() => undefined);
      }
      // BOS-4159: when a Release run fails and an open ticket is blocked on an owner card for that Release press,
      // post the failing step, its error lines and the run link on that ticket and wake its assignee.
      if (isFailure && isReleaseWorkflow(workflow, run.path) && found.length) {
        const mainCiTicketIds = new Set(found.map((f) => state.open[f.key]?.ticketId).filter((id): id is string => !!id));
        const runLabel = run.runNumber ? `Release run #${run.runNumber}` : `Release run ${run.id}`;
        const stepBlocks = found.map((f) => [
          `- Failing step: ${f.job} → ${f.step}${f.jobUrl ? ` (${f.jobUrl})` : ""}`,
          ...(f.lines.length ? ["```", ...f.lines, "```"] : []),
        ].join("\n"));
        const msg = [`${runLabel} failed on ${p.defaultBranch}: ${run.url}`, "", ...stepBlocks].join("\n");
        const stepSummary = found.map((f) => `${f.job} → ${f.step}`).join("; ");
        await tellPressWaiters(p.companyId, run.id, msg, `${runLabel} failed at ${stepSummary} (${run.url}). Error lines are posted on this ticket.`, mainCiTicketIds);
      }
      // BOS-2795: the website republish is the "site" job of the Install test workflow (BOS-2787). A workflow can't
      // message Boss Man, so a failed run of that job tells the Release Manager here, once per run attempt (the run is
      // marked judged below). The main-CI ticket above is still opened; this only adds the wake, on that ticket.
      const siteFailure = isFailure ? found.find((f) => f.workflow === SITE_WORKFLOW && f.job === SITE_JOB) : undefined;
      const siteTicket = siteFailure ? state.open[siteFailure.key]?.ticketId : undefined;
      if (siteFailure && siteTicket && deps.notify) {
        const rm = await findReleaseManager(db, p.companyId);
        const notify = deps.notify;
        if (rm) {
          await tellOnce(`website republish failed ${run.id}`, () => notify(rm.id, { ticketId: siteTicket, reason: "main CI failed", note: `The website republish FAILED after an install test (${run.url}): the old page is still live. Read the failed step and the release notes' "Website republish FAILED" line, fix the cause or republish by hand with scripts/publish-site.sh, and say in the release log what you did.`, priority: 2 }), deps.log);
          await say(p.companyId, siteTicket, `Told the Release Manager (${rm.name}) that the website republish failed: ${run.url}.`);
        }
      }
      judged[run.id] = run.attempt;
      }
      // BOS-4139: most daily install runs test nothing, so a failure still open after them means the website is still broken.
      if (workflow === DAILY_INSTALL_WORKFLOW && !newestFailed && Object.values(state.open).some((o) => o.workflow === workflow)) {
        newestFailed = true;
        failing++;
      }
      if (!newestFailed && HICCUP.has(String(newest.conclusion)) && !runs.some((r) => r.name === workflow && r.id > newest.id)) hiccupWorkflows.push(workflow);
      // BOS-4159: record the newest finished Publish images run so Release card raisers see a failure before raising.
      if (isPublishWorkflow(workflow, newest.path)) {
        if (newest.conclusion === "success") {
          state.latestPublish = {
            runId: newest.id,
            ...(newest.runNumber ? { runNumber: newest.runNumber } : {}),
            conclusion: "success",
            createdAt: newest.createdAt,
            headSha: newest.headSha,
            url: newest.url,
            failedSteps: [],
          };
        } else if (newestFailed) {
          const steps =
            newestFound?.length
              ? newestFound.map((f) => ({ job: f.job, step: f.step }))
              : state.latestPublish?.runId === newest.id && state.latestPublish.failedSteps.length
                ? state.latestPublish.failedSteps
                : Object.values(state.open)
                    .filter((o) => o.workflow === workflow && o.runs.includes(newest.url))
                    .map((o) => ({ job: o.job ?? "(job)", step: o.step ?? "(step)" }));
          state.latestPublish = {
            runId: newest.id,
            ...(newest.runNumber ? { runNumber: newest.runNumber } : {}),
            conclusion: String(newest.conclusion ?? "failure"),
            createdAt: newest.createdAt,
            headSha: newest.headSha,
            url: newest.url,
            failedSteps: steps,
          };
        }
      }
    }
    // BOS-4154: failures the workflows reported on the commit, for runs the pass above couldn't read (deleted before it ran).
    // Not fatal: the runs read above still count, and the mark stays, so the next pass reads the comments again.
    try {
      await readFailureReports(p, cfg, token, state, runs);
    } catch (err) {
      deps.log?.(`main CI: couldn't read the failure reports on ${p.defaultBranch}: ${(err as Error).message}`);
    }
    // Move the mark up to just below the oldest run not judged yet (still going, or its jobs couldn't be read), so
    // the next pass pages back to it however many runs start meanwhile. A run stuck unfinished for a day stops holding it.
    const holding = runs.filter((r) => r.id > low && judged[r.id] !== r.attempt && !(r.status !== "completed" && now().getTime() - Date.parse(r.createdAt) > STUCK_MS));
    state.low = holding.length ? Math.min(...holding.map((r) => r.id)) - 1 : Math.max(low, fetched[0]!.id);
    // Only runs still on the pages can come round again (a re-run); older entries are dropped.
    for (const id of Object.keys(judged)) if (Number(id) < oldest.id) delete judged[id];
    for (const id of Object.keys(reruns)) if (Number(id) < oldest.id) delete reruns[id];
    const shownGap = [...state.gaps!].reverse().find((g) => now().getTime() - Date.parse(g.at) < GAP_SHOWN_MS);
    const gapNote = shownGap ? ` Some runs on ${p.defaultBranch} weren't checked (more than ${MAX_PAGES * PER_PAGE} runs between two passes, ${shownGap.at.slice(0, 16).replace("T", " ")} UTC).` : "";
    const hiccupNote = hiccupWorkflows.length ? ` Latest ${hiccupWorkflows.join(", ")} run ended as a GitHub hiccup (cancelled or startup failure) with no failing job.` : "";
    setStatus(failing ? { state: "failing", detail: `Main's CI is failing in ${failing} workflow${failing === 1 ? "" : "s"}.${hiccupNote}${gapNote}` } : { state: "green", detail: `Main's CI is green.${hiccupNote}${gapNote}` });
    await writeState(p.id, state);
  }

  return {
    isOn,
    async setOn(on: boolean) {
      await db.insert(settings).values({ key: MAIN_CI_SWITCH, value: on ? "on" : "off" }).onConflictDoUpdate({ target: settings.key, set: { value: on ? "on" : "off" } });
      return on;
    },
    /**
     * The ranked suspects on an open main-CI ticket (BOS-1688), for R40's quarantine-or-revert wake: offer a revert
     * only when this is non-empty. Null when the ticket isn't an open main-CI failure or predates the suspect list.
     */
    async suspectsFor(projectId: string, ticketId: string): Promise<Suspect[] | null> {
      const s = await readState(projectId);
      const o = Object.values(s?.open ?? {}).find((x) => x.ticketId === ticketId);
      return o?.suspects ?? null;
    },
    /** Every project's current line, for Settings: the one plain statement per project. */
    async statuses(): Promise<Array<{ projectId: string; project: string; status: (MainCiStatus & { at?: string }) }>> {
      const rows = await db.select({ id: projects.id, name: projects.name, repoUrl: projects.repoUrl }).from(projects).where(and(isNull(projects.archivedAt)));
      const on = await isOn();
      const out = [];
      for (const p of rows) {
        if (!p.repoUrl) continue;
        const s = await readState(p.id);
        out.push({ projectId: p.id, project: p.name, status: on ? (s?.status ?? { state: "no_ci" as const, detail: "Not checked yet." }) : { state: "off" as const } });
      }
      return out;
    },
    /** One pass over every project that has a repo. A failure on one project never stops the rest. */
    async run(): Promise<{ checked: number }> {
      if (!(await isOn())) return { checked: 0 };
      const rows = await db
        .select({ id: projects.id, companyId: projects.companyId, name: projects.name, repoUrl: projects.repoUrl, gitHost: projects.gitHost, gitApiBase: projects.gitApiBase, defaultBranch: projects.defaultBranch })
        .from(projects)
        .where(isNull(projects.archivedAt));
      let checked = 0;
      for (const p of rows) {
        if (!p.repoUrl) continue;
        try {
          await watchProject(p);
          checked++;
        } catch (err) {
          deps.log?.(`main CI watch failed for ${p.name}: ${(err as Error).message}`);
        }
      }
      return { checked };
    },
  };
}
