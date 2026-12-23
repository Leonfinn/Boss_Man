// Release window (BOS-3211, RCA-012 G4). Since BOS-3203 a Release can only tag a commit whose .github/workflows/ files
// match main's (GitHub answers 403 otherwise), so a workflow-file merge that lands after the Release Manager's
// "Docs checked up to <sha>" record makes that record unusable until a new one is written. Morph's replay of 20-30 Nov:
// the weekly run would still be refused about 2 weeks in 3.
//
// The window opens when main's CHANGELOG.md names a new docs-check sha, and closes when a Release run that started after
// it has ended (any conclusion: a refusal, a release and "nothing to release" all end it), or RELEASE_WINDOW_LIMIT_MS after
// it opened, whichever comes first. A run still going at the limit keeps it open until that run ends: its release step
// would be refused by a workflow change that lands mid-run. While it is open the merge gate holds approved tickets whose
// diff touches the workflow folder (mergeHolds, kind "release_window"), with their approvals kept; the release sweep starts
// them again once it closes. Nothing else is held.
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
import { REHEARSAL_RUN_NAME, type GitHostConfig, type WorkflowRun, type gitHostService } from "./git-hosts.js";

/** Where the record line lives, as scripts/release-docs-gate.sh reads it. */
export const CHANGELOG_PATH = "CHANGELOG.md";
/** The line itself (release-docs-gate.sh docs_checked_sha): exactly one per file, or there is no record. */
const RECORD_LINE = /^<!-- Docs checked up to ([0-9a-f]{7,40}) -->$/;
/** GitHub's workflow folder: a change here makes main's workflows differ from a checked commit's. */
export const WORKFLOW_DIR = ".github/workflows/";
/** The Release workflow's file (the owner's Release button and the weekly run). */
export const RELEASE_WORKFLOW_FILE = "release.yml";
/** The longest a window stays open with no Release run ending in it (the ticket's "e.g. 36 h"): a weekly run is due within a day of the Monday check. */
export const RELEASE_WINDOW_LIMIT_MS = 36 * 3_600_000;
/** At the limit with a Release run still going: look again this much later (the run's jobs have their own timeouts). */
const RUN_GOING_EXTEND_MS = 15 * 60_000;

export const releaseWindowKey = (projectId: string) => `release_window:${projectId}`;

export type ReleaseWindowOpen = { record: string; openedAt: string; closesBy: string; /** A Release run still going at the limit kept it open. */ runGoing?: { id: number; url: string } };
export type ReleaseWindowClosed = { record: string; openedAt: string; closedAt: string; why: "release_ended" | "time_limit"; run?: { id: number; url: string; conclusion: string | null } };
export type ReleaseWindowState = {
  /** The sha the record line named at the last reading; null when main had no single record line. */
  record: string | null;
  /** CHANGELOG.md has been read at least once: before that there is no baseline to compare a record with. */
  seen: boolean;
  checkedAt: string;
  open: ReleaseWindowOpen | null;
  last?: ReleaseWindowClosed;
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

/** Whether a ticket's files touch the workflow folder. Unknown files (null) count as touching: a wrong merge costs a refused release. */
export function touchesWorkflows(files: string[] | null): boolean {
  return !files || files.some((f) => f.startsWith(WORKFLOW_DIR));
}

/**
 * One step of the window (pure). `record` is what main names now (undefined: CHANGELOG.md couldn't be read, so nothing opens
 * or re-bases); `runs` the Release runs read now (null: unreadable, so only the time limit can close it).
 */
export function stepWindow(prev: ReleaseWindowState | null, input: { record: string | null | undefined; runs: WorkflowRun[] | null; now: Date; limitMs?: number }): { state: ReleaseWindowState; opened?: ReleaseWindowOpen; closed?: ReleaseWindowClosed } {
  const now = input.now;
  const stamp = now.toISOString();
  const limit = input.limitMs ?? RELEASE_WINDOW_LIMIT_MS;
  let open = prev?.open ?? null;
  let last = prev?.last;
  let closed: ReleaseWindowClosed | undefined;
  let opened: ReleaseWindowOpen | undefined;
  const record = input.record === undefined ? (prev?.record ?? null) : input.record;
  // A new record replaces any window still open: the newer check is the one the next Release reads.
  // The first reading only sets the baseline: when that line landed, and whether a Release has run since, can't be told.
  if (input.record && prev?.seen && input.record !== prev.record) {
    opened = { record: input.record, openedAt: stamp, closesBy: new Date(now.getTime() + limit).toISOString() };
    open = opened;
  }
  if (open && !opened) {
    const since = Date.parse(open.openedAt);
    // A rehearsal (BOS-4148) runs from the Release's file but releases nothing, so it neither closes nor extends the window.
    const after = (input.runs ?? []).filter((r) => r.name !== REHEARSAL_RUN_NAME && Date.parse(r.createdAt) >= since);
    const ended = after.filter((r) => r.status === "completed").sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))[0];
    const going = after.find((r) => r.status !== "completed");
    if (ended) {
      closed = { record: open.record, openedAt: open.openedAt, closedAt: stamp, why: "release_ended", run: { id: ended.id, url: ended.url, conclusion: ended.conclusion } };
    } else if (now.getTime() >= Date.parse(open.closesBy)) {
      if (going) open = { ...open, closesBy: new Date(now.getTime() + RUN_GOING_EXTEND_MS).toISOString(), runGoing: { id: going.id, url: going.url } };
      else closed = { record: open.record, openedAt: open.openedAt, closedAt: stamp, why: "time_limit" };
    }
    if (closed) {
      last = closed;
      open = null;
    }
  }
  const seen = !!prev?.seen || input.record !== undefined;
  return { state: { record, seen, checkedAt: stamp, open, ...(last ? { last } : {}) }, ...(opened ? { opened } : {}), ...(closed ? { closed } : {}) };
}

export async function readWindowState(db: Db, projectId: string): Promise<ReleaseWindowState | null> {
  const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, releaseWindowKey(projectId)));
  return (row?.value as ReleaseWindowState | undefined) ?? null;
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

/** The one wording every screen uses for an open window, e.g. "release window (closes when the next Release run ends, or at 3 Dec 22:00 UTC)". */
export function windowLabel(w: ReleaseWindowOpen): string {
  return `release window (${windowCloses(w)})`;
}

/** When it closes, in words: "closes when the next Release run ends, or at 3 Dec 22:00 UTC". */
export function windowCloses(w: ReleaseWindowOpen): string {
  return w.runGoing ? "closes when the Release run going now ends" : `closes when the next Release run ends, or at ${hhmm(w.closesBy)}`;
}

/** Why it is open, for the Merges tab and server_status. */
export function windowWhy(w: ReleaseWindowOpen): string {
  return `The docs check up to ${w.record.slice(0, 12)} reached main at ${hhmm(w.openedAt)}. A Release can only use it while main's workflow files stay as they are, so approved changes to ${WORKFLOW_DIR} wait until the next Release run ends.`;
}

export type WindowHold = { record: string; closesBy: string; label: string };

/** BOS-3211: whether the release window holds this ticket's merge now: open on its project and its files touch the workflow folder. */
export async function releaseWindowHold(db: Db, ticketId: string, now: Date = new Date()): Promise<WindowHold | null> {
  const [t] = await db.select({ projectId: tickets.projectId, files: tickets.diffFiles }).from(tickets).where(eq(tickets.id, ticketId));
  if (!t) return null;
  const w = await openReleaseWindow(db, t.projectId, now);
  if (!w) return null;
  const files = t.files.length && t.files.length < 2000 ? t.files : null;
  return touchesWorkflows(files) ? { record: w.record, closesBy: w.closesBy, label: windowLabel(w) } : null;
}

/** For server_status and the Merges tab: each of the company's projects with an open window. */
export async function companyReleaseWindows(db: Db, companyId: string, now: Date = new Date()): Promise<Array<{ projectId: string; project: string; record: string; openedAt: string; closesBy: string; label: string; closes: string; why: string }>> {
  const rows = await db.select({ id: projects.id, name: projects.name }).from(projects).where(and(eq(projects.companyId, companyId), isNull(projects.archivedAt)));
  const out = [];
  for (const p of rows) {
    const w = await openReleaseWindow(db, p.id, now);
    if (w) out.push({ projectId: p.id, project: p.name, record: w.record, openedAt: w.openedAt, closesBy: w.closesBy, label: windowLabel(w), closes: windowCloses(w), why: windowWhy(w) });
  }
  return out;
}

type Project = { id: string; companyId: string; name: string; repoUrl: string | null; gitHost: string | null; gitApiBase: string | null; defaultBranch: string };

export function releaseWindowService(
  db: Db,
  deps: {
    gitHosts: Pick<ReturnType<typeof gitHostService>, "fileText" | "runsOfWorkflow">;
    gitToken: (companyId: string) => Promise<string | undefined>;
    /** Starts held merges again (review.releaseHolds) once a window closes. */
    onClosed?: () => Promise<unknown>;
    now?: () => Date;
    log?: (msg: string) => void;
  },
) {
  const now = deps.now ?? (() => new Date());

  async function pass(p: Project): Promise<{ opened?: ReleaseWindowOpen; closed?: ReleaseWindowClosed }> {
    const addr = p.repoUrl ? parseRepoUrl(p.repoUrl) : null;
    if (!addr || p.gitHost !== "github" || !p.gitApiBase) return {};
    const token = await deps.gitToken(p.companyId);
    if (!token) return {};
    const cfg: GitHostConfig = { kind: p.gitHost as GitHostKind, apiBase: p.gitApiBase, owner: addr.owner, repo: addr.repo, companyId: p.companyId, projectId: p.id, tokenName: "GIT_TOKEN" };
    const prev = await readWindowState(db, p.id);
    const text = await deps.gitHosts.fileText(cfg, token, CHANGELOG_PATH, p.defaultBranch).catch(() => null);
    // Unreadable: undefined, so nothing opens or re-bases on a failed read. A readable file with no single line: null.
    const rec = text === null ? undefined : docsRecordOf(text);
    // 100, the most one page holds: a day of pushes can put dozens of rehearsals in front of the real run.
    const runs = prev?.open ? await deps.gitHosts.runsOfWorkflow(cfg, token, RELEASE_WORKFLOW_FILE, p.defaultBranch, 100).catch(() => null) : null;
    const step = stepWindow(prev, { record: rec, runs, now: now() });
    await db.insert(settings).values({ key: releaseWindowKey(p.id), value: step.state }).onConflictDoUpdate({ target: settings.key, set: { value: step.state } });
    if (step.opened) {
      await record(db, { companyId: p.companyId, kind: "release_window_opened", summary: `Release window opened in ${p.name}: the docs check up to ${step.opened.record.slice(0, 12)} is on main, so approved changes to ${WORKFLOW_DIR} wait until the next Release run ends (at the latest ${hhmm(step.opened.closesBy)}).`, detail: { projectId: p.id, ...step.opened } });
    }
    if (step.closed) {
      const how = step.closed.why === "release_ended" ? `the Release run ${step.closed.run?.url ?? ""} ended (${step.closed.run?.conclusion ?? "no conclusion"})` : `${Math.round(RELEASE_WINDOW_LIMIT_MS / 3_600_000)} hours passed with no Release run`;
      await record(db, { companyId: p.companyId, kind: "release_window_closed", summary: `Release window closed in ${p.name}: ${how}. Held workflow changes merge by themselves now.`, detail: { projectId: p.id, ...step.closed } });
    }
    return { ...(step.opened ? { opened: step.opened } : {}), ...(step.closed ? { closed: step.closed } : {}) };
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
