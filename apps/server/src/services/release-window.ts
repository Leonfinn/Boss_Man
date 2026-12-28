// Release window (BOS-3211, RCA-012 G4). Since BOS-3203 a Release can only tag a commit whose .github/workflows/ files
// match main's (GitHub answers 403 otherwise), so a workflow-file merge that lands after the Release Manager's
// "Docs checked up to <sha>" record makes that record unusable until a new one is written. Morph's replay of 20-30 Nov:
// the weekly run would still be refused about 2 weeks in 3.
//
// The window opens when main's CHANGELOG.md names a new docs-check sha, and closes when a Release run that started after
// it has ended (a refusal before tagging or a release that really ran end it), or RELEASE_WINDOW_LIMIT_MS after it opened,
// whichever comes first. BOS-4157: a run that failed after adding the version tags leaves a half-made release, which keeps
// the window open until a later Release run succeeds with its release job actually run or the limit passes (a new docs
// record carries it too). BOS-4737: a scheduled run that skips its release job ends green without releasing, so it never
// closes an open window (ordinary or half-made).
// A run still going at the limit keeps it open until that run ends: its release step would be refused by a workflow change
// that lands mid-run. While it is open the merge gate holds approved tickets whose diff touches the workflow folder or
// changes the "Docs checked up to" line in CHANGELOG.md (mergeHolds, kind "release_window"), with their approvals kept;
// the release sweep starts them again once it closes, unless the CEO/owner let one ticket through by hand. Nothing else is held.
//
// Generic by design: the repo, its host and default branch come from the project; the record line, the CHANGELOG path,
// the workflow folder and the Release workflow's file are the repo's own conventions (scripts/release-docs-gate.sh,
// .github/workflows/release.yml), never an owner's names. A project not on GitHub, or with no token, never opens one.
//
// State lives in the settings table (key release_window:<projectId>), never in memory: a restart or a second server reads
// the same window.
import { and, eq, isNull } from "drizzle-orm";
import { parseRepoUrl, type GitHostKind } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { projects, settings, tickets } from "../db/schema.js";
import { record } from "./activity.js";
import { GitHostError, REHEARSAL_RUN_NAME, type GitHostConfig, type WorkflowJob, type WorkflowRun, type gitHostService } from "./git-hosts.js";

/** Where the record line lives, as scripts/release-docs-gate.sh reads it. */
export const CHANGELOG_PATH = "CHANGELOG.md";
/** The line itself (release-docs-gate.sh docs_checked_sha): exactly one per file, or there is no record. */
const RECORD_LINE = /^<!-- Docs checked up to ([0-9a-f]{7,40}) -->$/;
/** The newest image label in CHANGELOG.md (scripts/changelog-label.sh): "**In image 0.1.0-beta.5**". */
const IMAGE_VERSION_LINE = /^\*\*In image ([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?)\*\*$/;
/** A semver-shaped release version inside a workflow run's title/name, when present. */
const RUN_VERSION_RE = /\b([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?)\b/;
/** The step in release.yml that adds the version tags to images; a failure after this ran leaves a half-made release. */
const TAG_STEP_RE = /\badd the version\b.*\btags?\b/i;
/** GitHub's workflow folder: a change here makes main's workflows differ from a checked commit's. */
export const WORKFLOW_DIR = ".github/workflows/";
/** The Release workflow's file (the owner's Release button and the weekly run). */
export const RELEASE_WORKFLOW_FILE = "release.yml";
/** The longest a window stays open with no Release run ending in it (the ticket's "e.g. 36 h"): a weekly run is due within a day of the Monday check. */
export const RELEASE_WINDOW_LIMIT_MS = 36 * 3_600_000;
/** At the limit with a Release run still going: look again this much later (the run's jobs have their own timeouts). */
const RUN_GOING_EXTEND_MS = 15 * 60_000;

export const releaseWindowKey = (projectId: string) => `release_window:${projectId}`;
export const releaseWindowTicketKey = (ticketId: string) => `release_window_ticket:${ticketId}`;

/** BOS-4157 (RCA-013 class C): a Release run failed after putting the version tags on the images, so resuming it needs main's workflows and docs record unchanged. */
export type ReleaseWindowHalfMade = { runId: number; url: string; version: string | null; failedAt: string };
export type ReleaseWindowOpen = {
  record: string;
  openedAt: string;
  closesBy: string;
  /** A Release run still going at the limit kept it open. */
  runGoing?: { id: number; url: string };
  /** A Release run failed after tagging images: stays open until a Release run finishes the release (or the 36-hour limit passes). */
  halfMade?: ReleaseWindowHalfMade;
};
export type ReleaseWindowClosed = {
  record: string;
  openedAt: string;
  closedAt: string;
  why: "release_ended" | "time_limit";
  run?: { id: number; url: string; conclusion: string | null };
  /** Closed at the time limit while a half-made release was still waiting to be finished. */
  halfMade?: ReleaseWindowHalfMade;
};
export type ReleaseWindowState = {
  /** The sha the record line named at the last reading; null when main had no single record line. */
  record: string | null;
  /** CHANGELOG.md has been read at least once: before that there is no baseline to compare a record with. */
  seen: boolean;
  checkedAt: string;
  open: ReleaseWindowOpen | null;
  last?: ReleaseWindowClosed;
};
export type ReleaseWindowTicketState = {
  /** True when the ticket's branch diff changes the "Docs checked up to" line in CHANGELOG.md (BOS-4157). */
  docsRecord?: boolean;
  /** BOS-4157: CEO/owner override letting this one ticket through the window opened at `openedAt`. */
  override?: { by: string; agentId: string | null; reason: string; at: string; openedAt: string };
};

/** The sha main's record line names, or null with none or more than one (release-docs-gate.sh refuses both). */
export function docsRecordOf(text: string | null): string | null {
  if (!text) return null;
  const found = text.split(/\r?\n/).flatMap((l) => {
    const m = RECORD_LINE.exec(l);
    return m ? [m[1]!] : [];
  });
  return found.length === 1 ? found[0]! : null;
}

/** The newest "**In image <version>**" label in CHANGELOG.md (outside the leading HTML comment), or null. */
export function changelogVersionOf(text: string | null): string | null {
  if (!text) return null;
  const stripped = text.replace(/<!--[\s\S]*?-->/g, "");
  for (const line of stripped.split(/\r?\n/)) {
    const m = IMAGE_VERSION_LINE.exec(line.trim());
    if (m) return m[1]!;
  }
  return null;
}

/** Whether a ticket's files touch the workflow folder. Unknown files (null) count as touching: a wrong merge costs a refused release. */
export function touchesWorkflows(files: string[] | null): boolean {
  return !files || files.some((f) => f.startsWith(WORKFLOW_DIR));
}

/**
 * BOS-4157: whether a branch's unified diff changes the "Docs checked up to" line in CHANGELOG.md.
 * Inspects only the CHANGELOG.md section so tests or docs mentioning the comment elsewhere never trigger it.
 * When CHANGELOG.md is in `files` but the diff was truncated before reaching it, fails closed (returns true).
 */
export function diffChangesDocsRecord(diff: string | undefined, files: string[], truncated = false): boolean {
  if (!files.includes(CHANGELOG_PATH)) return false;
  if (!diff) return truncated;
  let inChangelog = false;
  let sawChangelog = false;
  for (const raw of diff.split(/\r?\n/)) {
    if (raw.startsWith("diff --git ")) {
      inChangelog = raw === `diff --git a/${CHANGELOG_PATH} b/${CHANGELOG_PATH}`;
      if (inChangelog) sawChangelog = true;
      continue;
    }
    if (!inChangelog) continue;
    if ((raw.startsWith("+") && !raw.startsWith("+++")) || (raw.startsWith("-") && !raw.startsWith("---"))) {
      if (RECORD_LINE.test(raw.slice(1))) return true;
    }
  }
  return !sawChangelog && truncated;
}

/**
 * BOS-4157: whether a failed/cancelled Release run's jobs show that the version-tagging step already ran
 * (succeeded, or stopped mid-step so at least one registry may carry the version tags). Returns null when jobs couldn't be read.
 */
export function runTaggedImages(jobs: WorkflowJob[] | null): boolean | null {
  if (!jobs) return null;
  for (const job of jobs) {
    for (const step of job.steps) {
      if (TAG_STEP_RE.test(step.name) && step.status === "completed" && step.conclusion !== null && step.conclusion !== "skipped") {
        return true;
      }
    }
  }
  return false;
}

/**
 * BOS-4157: whether a successful Release run really ran its "release" job. A scheduled run that skips (released too
 * recently, no green commit, nothing new) ends green with the release job skipped, so it does not close an open window
 * (ordinary or half-made, BOS-4737). Returns null when jobs couldn't be read (fail-safe: keep the window open).
 */
export function runReleased(jobs: WorkflowJob[] | null): boolean | null {
  if (!jobs) return null;
  return jobs.some((job) => job.name === "release" && job.conclusion !== "skipped");
}

const versionOfRun = (r: WorkflowRun, fallback?: string | null): string | null => {
  const m = RUN_VERSION_RE.exec(r.name);
  return m ? m[1]! : (fallback ?? null);
};

/**
 * One step of the window (pure). `record` is what main names now (undefined: CHANGELOG.md couldn't be read, so nothing opens
 * or re-bases); `runs` the Release runs read now (null: unreadable, so only the time limit can close it).
 * `taggedRuns` maps each completed non-success run id to whether its tagging step ran (true = half-made release, keeps the
 * window open; false = refused before tagging, closes as today unless a half-made release is already open; null = unreadable,
 * fail-safe keep open). `releaseRuns` maps each completed successful run id to whether its "release" job ran (true = it
 * finished the release and closes the window; false = skipped, so it never closes an open window; null/missing = unreadable,
 * fail-safe keep open).
 */
export function stepWindow(
  prev: ReleaseWindowState | null,
  input: { record: string | null | undefined; runs: WorkflowRun[] | null; now: Date; limitMs?: number; taggedRuns?: Record<number, boolean | null>; releaseRuns?: Record<number, boolean | null>; version?: string | null },
): { state: ReleaseWindowState; opened?: ReleaseWindowOpen; closed?: ReleaseWindowClosed; halfMade?: ReleaseWindowHalfMade } {
  const now = input.now;
  const stamp = now.toISOString();
  const limit = input.limitMs ?? RELEASE_WINDOW_LIMIT_MS;
  let open = prev?.open ?? null;
  let last = prev?.last;
  let closed: ReleaseWindowClosed | undefined;
  let opened: ReleaseWindowOpen | undefined;
  let halfMadeNow: ReleaseWindowHalfMade | undefined;
  const record = input.record === undefined ? (prev?.record ?? null) : input.record;
  // A new record replaces any window still open: the newer check is the one the next Release reads.
  // The first reading only sets the baseline: when that line landed, and whether a Release has run since, can't be told.
  if (input.record && prev?.seen && input.record !== prev.record) {
    // A half-made release is not forgotten when a new docs record lands: resuming it still needs the old record's
    // workflows and docs to stay as they are until a Release run finishes the release (or the limit passes).
    opened = { record: input.record, openedAt: stamp, closesBy: new Date(now.getTime() + limit).toISOString(), ...(prev.open?.halfMade ? { halfMade: prev.open.halfMade } : {}) };
    open = opened;
  }
  if (open && !opened) {
    const since = Date.parse(open.openedAt);
    // A rehearsal (BOS-4148) runs from the Release's file but releases nothing, so it neither closes nor extends the window.
    const after = (input.runs ?? []).filter((r) => r.name !== REHEARSAL_RUN_NAME && Date.parse(r.createdAt) >= since);
    const completed = after.filter((r) => r.status === "completed").sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt));
    const going = after.find((r) => r.status !== "completed");
    const previousHalfRunId = open.halfMade?.runId;
    let halfMade = open.halfMade;
    for (const r of completed) {
      if (r.conclusion === "success") {
        // Only a success whose "release" job really ran closes the window (BOS-4737): a scheduled run that skipped the
        // release ends green and says nothing, so it neither closes an ordinary window nor finishes a half-made release.
        const ran = input.releaseRuns?.[r.id] ?? null;
        if (ran === true) {
          closed = { record: open.record, openedAt: open.openedAt, closedAt: stamp, why: "release_ended", run: { id: r.id, url: r.url, conclusion: r.conclusion } };
          break;
        }
        continue;
      }
      const tagged = input.taggedRuns ? input.taggedRuns[r.id] : false;
      if (tagged === true) {
        halfMade = { runId: r.id, url: r.url, version: versionOfRun(r, input.version ?? halfMade?.version ?? null), failedAt: r.updatedAt };
      } else if (tagged === false) {
        // A run refused before any tag was added closes a normal window as today, but cannot close an already half-made release.
        if (!halfMade) {
          closed = { record: open.record, openedAt: open.openedAt, closedAt: stamp, why: "release_ended", run: { id: r.id, url: r.url, conclusion: r.conclusion } };
          break;
        }
      }
      // tagged === null (jobs unreadable): fail-safe, keep open until a later pass reads them or a run succeeds / time limit passes.
    }
    if (!closed) {
      if (halfMade && halfMade !== open.halfMade) open = { ...open, halfMade };
      // Announce only the final half-made run, once: the loop can pass through older runs on every sweep.
      if (halfMade && halfMade.runId !== previousHalfRunId) halfMadeNow = halfMade;
      if (now.getTime() >= Date.parse(open.closesBy)) {
        if (going) open = { ...open, closesBy: new Date(now.getTime() + RUN_GOING_EXTEND_MS).toISOString(), runGoing: { id: going.id, url: going.url } };
        else closed = { record: open.record, openedAt: open.openedAt, closedAt: stamp, why: "time_limit", ...(halfMade ? { halfMade } : {}) };
      } else if (going && open.runGoing?.id !== going.id) {
        open = { ...open, runGoing: { id: going.id, url: going.url } };
      } else if (!going && open.runGoing) {
        const { runGoing: _drop, ...rest } = open;
        open = rest;
      }
    }
    if (closed) {
      last = closed;
      open = null;
      halfMadeNow = undefined;
    }
  }
  const seen = !!prev?.seen || input.record !== undefined;
  return { state: { record, seen, checkedAt: stamp, open, ...(last ? { last } : {}) }, ...(opened ? { opened } : {}), ...(closed ? { closed } : {}), ...(halfMadeNow ? { halfMade: halfMadeNow } : {}) };
}

export async function readWindowState(db: Db, projectId: string): Promise<ReleaseWindowState | null> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, releaseWindowKey(projectId)));
  return (row?.value as ReleaseWindowState | undefined) ?? null;
}

export async function readTicketWindowState(db: Db, ticketId: string): Promise<ReleaseWindowTicketState | null> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, releaseWindowTicketKey(ticketId)));
  return (row?.value as ReleaseWindowTicketState | undefined) ?? null;
}

/** BOS-4157: remember whether this ticket's branch diff changes the "Docs checked up to" line in CHANGELOG.md. */
export async function recordDocsRecordChange(db: Db, ticketId: string, docsRecord: boolean): Promise<void> {
  const prev = await readTicketWindowState(db, ticketId);
  if (prev?.docsRecord === docsRecord) return;
  if (!docsRecord && !prev?.override) {
    if (prev) await db.delete(settings).where(eq(settings.key, releaseWindowTicketKey(ticketId)));
    return;
  }
  const next: ReleaseWindowTicketState = { ...(prev ?? {}), docsRecord };
  await db.insert(settings).values({ key: releaseWindowTicketKey(ticketId), value: next }).onConflictDoUpdate({ target: settings.key, set: { value: next } });
}

/** BOS-4157: record that the CEO (or owner) let this one ticket past the currently open release window, with a reason. */
export async function overrideReleaseWindow(
  db: Db,
  ticketId: string,
  input: { by: string; agentId: string | null; reason: string; openedAt: string; now?: Date },
): Promise<void> {
  const prev = await readTicketWindowState(db, ticketId);
  const next: ReleaseWindowTicketState = {
    ...(prev ?? {}),
    override: { by: input.by, agentId: input.agentId, reason: input.reason, at: (input.now ?? new Date()).toISOString(), openedAt: input.openedAt },
  };
  await db.insert(settings).values({ key: releaseWindowTicketKey(ticketId), value: next }).onConflictDoUpdate({ target: settings.key, set: { value: next } });
}

/** The project's open window, or null. Past its closesBy it is closed even when no pass ran (GitHub unreachable, server down). */
export async function openReleaseWindow(db: Db, projectId: string, now: Date = new Date()): Promise<ReleaseWindowOpen | null> {
  const s = await readWindowState(db, projectId);
  if (!s?.open) return null;
  return now.getTime() < Date.parse(s.open.closesBy) ? s.open : null;
}

const hhmm = (iso: string) => {
  const d = new Date(iso);
  return `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")} UTC`;
};

/** The one wording every screen uses for an open window, e.g. "release window (closes when a Release run releases or is refused, or at 3 Dec 22:00 UTC)". */
export function windowLabel(w: ReleaseWindowOpen): string {
  return `release window (${windowCloses(w)})`;
}

/** When it closes, in words: "closes when a Release run releases or is refused, or at 3 Dec 22:00 UTC". A skipped green run leaves it open; a half-made release waits for a Release run to finish the release. */
export function windowCloses(w: ReleaseWindowOpen): string {
  if (w.halfMade) {
    const ofVersion = w.halfMade.version ? ` of ${w.halfMade.version}` : "";
    const going = w.runGoing ? " (a Release run is going now)" : "";
    return `a half-made release${ofVersion} is waiting to be finished${going}; closes when a Release run finishes the release, or at ${hhmm(w.closesBy)}`;
  }
  if (w.runGoing) return `closes when the Release run going now releases or is refused, or at ${hhmm(w.closesBy)}`;
  return `closes when a Release run releases or is refused, or at ${hhmm(w.closesBy)}`;
}

/** The closing sentence that follows `windowWhy` on the Merges tab (BOS-4881): never repeats the half-made release opening and always reads as its own sentence. */
export function windowClosesSentence(w: ReleaseWindowOpen): string {
  const at = hhmm(w.closesBy);
  if (w.halfMade) {
    const going = w.runGoing ? "A Release run is going now. " : "";
    return `${going}It closes when a Release run finishes the release, or at ${at}.`;
  }
  if (w.runGoing) return `It closes when the Release run going now releases or is refused, or at ${at}.`;
  return `It closes when a Release run releases or is refused, or at ${at}.`;
}

/** Why it is open, for the Merges tab and server_status. */
export function windowWhy(w: ReleaseWindowOpen): string {
  if (w.halfMade) {
    const ofVersion = w.halfMade.version ? ` of ${w.halfMade.version}` : "";
    return `A half-made release${ofVersion} is waiting to be finished: its Release run failed after adding the version tags to the images, so approved changes to ${WORKFLOW_DIR} and the docs-check line in ${CHANGELOG_PATH} wait until a Release run finishes the release (record ${w.record.slice(0, 12)}).`;
  }
  return `The docs check up to ${w.record.slice(0, 12)} reached main at ${hhmm(w.openedAt)}. A Release can only use it while main's workflow files and the docs-check line in ${CHANGELOG_PATH} stay as they are, so approved changes to ${WORKFLOW_DIR} and that line wait until a Release run releases or is refused.`;
}

export type WindowHold = {
  record: string;
  openedAt: string;
  closesBy: string;
  label: string;
  because: "workflows" | "docs_record";
  halfMade?: ReleaseWindowHalfMade;
};

/**
 * BOS-3211 / BOS-4157: whether the release window holds this ticket's merge now: open on its project, not overridden
 * for this window by the CEO, and its branch changes workflow files or the "Docs checked up to" line in CHANGELOG.md.
 */
export async function releaseWindowHold(db: Db, ticketId: string, now: Date = new Date()): Promise<WindowHold | null> {
  const [t] = await db.select({ projectId: tickets.projectId, files: tickets.diffFiles }).from(tickets).where(eq(tickets.id, ticketId));
  if (!t) return null;
  const w = await openReleaseWindow(db, t.projectId, now);
  if (!w) return null;
  const ts = await readTicketWindowState(db, ticketId);
  if (ts?.override && ts.override.openedAt === w.openedAt) return null;
  const files = t.files.length && t.files.length < 2000 ? t.files : null;
  const base = { record: w.record, openedAt: w.openedAt, closesBy: w.closesBy, label: windowLabel(w), ...(w.halfMade ? { halfMade: w.halfMade } : {}) };
  if (touchesWorkflows(files)) return { ...base, because: "workflows" };
  if (files?.includes(CHANGELOG_PATH) && ts?.docsRecord) return { ...base, because: "docs_record" };
  return null;
}

/** For server_status and the Merges tab: each of the company's projects with an open window. */
export async function companyReleaseWindows(db: Db, companyId: string, now: Date = new Date()): Promise<Array<{ projectId: string; project: string; record: string; openedAt: string; closesBy: string; label: string; closes: string; why: string }>> {
  const rows = await db.select({ id: projects.id, name: projects.name }).from(projects).where(and(eq(projects.companyId, companyId), isNull(projects.archivedAt)));
  const out = [];
  for (const p of rows) {
    const w = await openReleaseWindow(db, p.id, now);
    if (w) out.push({ projectId: p.id, project: p.name, record: w.record, openedAt: w.openedAt, closesBy: w.closesBy, label: windowLabel(w), closes: windowClosesSentence(w), why: windowWhy(w) });
  }
  return out;
}

type Project = { id: string; companyId: string; name: string; repoUrl: string | null; gitHost: string | null; gitApiBase: string | null; defaultBranch: string };

export function releaseWindowService(
  db: Db,
  deps: {
    gitHosts: Pick<ReturnType<typeof gitHostService>, "fileText" | "runsOfWorkflow"> & Partial<Pick<ReturnType<typeof gitHostService>, "runJobs">>;
    gitToken: (companyId: string) => Promise<string | undefined>;
    /** Starts held merges again (review.releaseHolds) once a window closes. */
    onClosed?: () => Promise<unknown>;
    now?: () => Date;
    log?: (msg: string) => void;
  },
) {
  const now = deps.now ?? (() => new Date());

  async function pass(p: Project): Promise<{ opened?: ReleaseWindowOpen; closed?: ReleaseWindowClosed; halfMade?: ReleaseWindowHalfMade }> {
    const addr = p.repoUrl ? parseRepoUrl(p.repoUrl) : null;
    if (!addr || p.gitHost !== "github" || !p.gitApiBase) return {};
    const token = await deps.gitToken(p.companyId);
    if (!token) return {};
    const cfg: GitHostConfig = { kind: p.gitHost as GitHostKind, apiBase: p.gitApiBase, owner: addr.owner, repo: addr.repo, companyId: p.companyId, projectId: p.id, tokenName: "GIT_TOKEN" };
    const prev = await readWindowState(db, p.id);
    const text = await deps.gitHosts.fileText(cfg, token, CHANGELOG_PATH, p.defaultBranch).catch(() => null);
    // Unreadable: undefined, so nothing opens or re-bases on a failed read. A readable file with no single line: null.
    const rec = text === null ? undefined : docsRecordOf(text);
    const version = changelogVersionOf(text);
    const wouldOpen = !!(rec && prev?.seen && rec !== prev.record);
    let runs: WorkflowRun[] | null = null;
    let noWorkflow = false;
    if (prev?.open || wouldOpen) {
      try {
        // 100, the most one page holds: a day of pushes can put dozens of rehearsals in front of the real run.
        runs = await deps.gitHosts.runsOfWorkflow(cfg, token, RELEASE_WORKFLOW_FILE, p.defaultBranch, 100);
      } catch (err) {
        if (err instanceof GitHostError && err.status === 404) noWorkflow = true;
      }
    }
    // BOS-4157: a repo with no Release workflow never opens a release window, even if CHANGELOG.md carries a record line.
    if (noWorkflow && !prev?.open) {
      const state: ReleaseWindowState = { record: rec ?? prev?.record ?? null, seen: !!prev?.seen || rec !== undefined, checkedAt: now().toISOString(), open: null, ...(prev?.last ? { last: prev.last } : {}) };
      await db.insert(settings).values({ key: releaseWindowKey(p.id), value: state }).onConflictDoUpdate({ target: settings.key, set: { value: state } });
      return {};
    }
    let taggedRuns: Record<number, boolean | null> | undefined;
    let releaseRuns: Record<number, boolean | null> | undefined;
    if (prev?.open && runs && deps.gitHosts.runJobs) {
      const since = Date.parse(prev.open.openedAt);
      const done = runs.filter((r) => r.name !== REHEARSAL_RUN_NAME && Date.parse(r.createdAt) >= since && r.status === "completed");
      if (done.length) {
        taggedRuns = {};
        releaseRuns = {};
        for (const r of done) {
          const jobs = await deps.gitHosts.runJobs(cfg, token, r.id).catch(() => null);
          if (r.conclusion === "success") releaseRuns[r.id] = runReleased(jobs);
          else taggedRuns[r.id] = runTaggedImages(jobs);
        }
      }
    }
    const step = stepWindow(prev, { record: rec, runs, now: now(), ...(taggedRuns ? { taggedRuns } : {}), ...(releaseRuns ? { releaseRuns } : {}), version });
    await db.insert(settings).values({ key: releaseWindowKey(p.id), value: step.state }).onConflictDoUpdate({ target: settings.key, set: { value: step.state } });
    if (step.opened) {
      await record(db, { companyId: p.companyId, kind: "release_window_opened", summary: `Release window opened in ${p.name}: the docs check up to ${step.opened.record.slice(0, 12)} is on main, so approved changes to ${WORKFLOW_DIR} and the docs-check line in ${CHANGELOG_PATH} wait until a Release run releases or is refused (at the latest ${hhmm(step.opened.closesBy)}).`, detail: { projectId: p.id, ...step.opened } });
    }
    if (step.halfMade) {
      const ofVersion = step.halfMade.version ? ` of ${step.halfMade.version}` : "";
      await record(db, { companyId: p.companyId, kind: "release_window_half_made", summary: `Release window kept open in ${p.name}: a half-made release${ofVersion} is waiting to be finished (run ${step.halfMade.url} failed after adding the version tags). Approved changes to ${WORKFLOW_DIR} and the docs-check line in ${CHANGELOG_PATH} stay held until a Release run finishes the release.`, detail: { projectId: p.id, ...step.halfMade } });
    }
    if (step.closed) {
      const hours = Math.round(RELEASE_WINDOW_LIMIT_MS / 3_600_000);
      const how =
        step.closed.why === "release_ended"
          ? `the Release run ${step.closed.run?.url ?? ""} ended (${step.closed.run?.conclusion ?? "no conclusion"})`
          : step.closed.halfMade
            ? `${hours} hours passed and the half-made release${step.closed.halfMade.version ? ` of ${step.closed.halfMade.version}` : ""} was not finished`
            : `${hours} hours passed with no Release run`;
      await record(db, { companyId: p.companyId, kind: "release_window_closed", summary: `Release window closed in ${p.name}: ${how}. Held workflow and docs-record changes merge by themselves now.`, detail: { projectId: p.id, ...step.closed } });
    }
    return { ...(step.opened ? { opened: step.opened } : {}), ...(step.closed ? { closed: step.closed } : {}), ...(step.halfMade ? { halfMade: step.halfMade } : {}) };
  }

  async function projectsOf(projectId?: string): Promise<Project[]> {
    const rows = await db
      .select({ id: projects.id, companyId: projects.companyId, name: projects.name, repoUrl: projects.repoUrl, gitHost: projects.gitHost, gitApiBase: projects.gitApiBase, defaultBranch: projects.defaultBranch, archivedAt: projects.archivedAt })
      .from(projects)
      .where(projectId ? eq(projects.id, projectId) : isNull(projects.archivedAt));
    return rows.filter((r) => !r.archivedAt && r.repoUrl);
  }

  return {
    /** One pass over every project with a repo (or just `projectId`). A failure on one project never stops the rest. */
    async run(projectId?: string): Promise<{ checked: number; opened: number; closed: number }> {
      const out = { checked: 0, opened: 0, closed: 0 };
      for (const p of await projectsOf(projectId)) {
        try {
          const r = await pass(p);
          out.checked++;
          if (r.opened) out.opened++;
          if (r.closed) out.closed++;
        } catch (err) {
          deps.log?.(`release window: ${p.name}: ${(err as Error).message}`);
        }
      }
      if (out.closed && deps.onClosed) await deps.onClosed().catch(() => undefined);
      return out;
    },
  };
}
