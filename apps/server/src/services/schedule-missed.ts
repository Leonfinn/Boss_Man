/**
 * `schedule-missed` (DR-085, BOS-3246, case D3): a GitHub workflow with a cron line on the default branch whose latest due time
 * passed 30 minutes ago with no `schedule` run since. The weekly Release's cron never fired once and an agent found it by
 * chance 15 minutes later; nothing read the cron against the runs.
 *
 * Plain HTTP to the git host through the same helpers main-ci.ts uses; no host paths. The cron lines come from the workflow
 * files on the default branch (not from a list kept here), so a new or changed schedule is watched with no edit.
 */
import { and, eq, isNull } from "drizzle-orm";
import { parseRepoUrl, type GitHostKind } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { projects, settings } from "../db/schema.js";
import type { GitHostConfig, gitHostService } from "./git-hosts.js";
import { cronLines, lastFire } from "./cron-last-fire.js";
import type { AdapterDetector, Candidate } from "./ledger-types.js";

/** How long after the cron time a scheduled run may still be waiting for GitHub to start it before it counts as missed. */
export const SCHEDULE_GRACE_MS = 30 * 60_000;
/** The cron lines of a project's workflow files are re-read this often (a tree and a few files; not every pass). */
const CRON_CACHE_MS = 60 * 60_000;
/** The settings row holding when each cron line was first seen (see firstSeenOf). */
export const FIRST_SEEN_KEY = "schedule_missed_first_seen";

type Project = { id: string; companyId: string; name: string; repoUrl: string | null; gitHost: string | null; gitApiBase: string | null; defaultBranch: string };

export function scheduleMissedService(db: Db, deps: { gitHosts: ReturnType<typeof gitHostService>; gitToken: (companyId: string) => Promise<string | undefined>; log?: (m: string) => void }): AdapterDetector & { cronsOf: (p: Project, cfg: GitHostConfig, token: string, t: Date) => Promise<Array<{ file: string; crons: string[] }>> } {
  // shortcut: the workflow files' cron lines per project, re-read hourly; lost on restart, harmless because a restart just reads them again.
  const cache = new Map<string, { at: number; files: Array<{ file: string; crons: string[] }> }>();

  async function resolve(p: Project): Promise<{ cfg: GitHostConfig; token: string } | null> {
    const addr = p.repoUrl ? parseRepoUrl(p.repoUrl) : null;
    if (!addr || p.gitHost !== "github" || !p.gitApiBase) return null;
    const token = await deps.gitToken(p.companyId);
    return token ? { cfg: { kind: p.gitHost as GitHostKind, apiBase: p.gitApiBase, owner: addr.owner, repo: addr.repo }, token } : null;
  }

  async function cronsOf(p: Project, cfg: GitHostConfig, token: string, t: Date) {
    const hit = cache.get(p.id);
    if (hit && t.getTime() - hit.at < CRON_CACHE_MS) return hit.files;
    const paths = (await deps.gitHosts.treePaths(cfg, token, p.defaultBranch)).filter((x) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(x));
    const files: Array<{ file: string; crons: string[] }> = [];
    for (const path of paths) {
      const text = await deps.gitHosts.fileText(cfg, token, path, p.defaultBranch);
      const crons = text ? cronLines(text) : [];
      if (crons.length) files.push({ file: path.slice(".github/workflows/".length), crons });
    }
    cache.set(p.id, { at: t.getTime(), files });
    return files;
  }

  /**
   * When each cron line of a project was first seen on the default branch, kept in the database so a restart does not start the
   * clock again (that would hide a miss already open). A line added or edited after its time today has no run to expect for that
   * time: GitHub only starts a schedule the file already had. Lines that are gone are dropped.
   */
  async function firstSeenOf(projectId: string, files: Array<{ file: string; crons: string[] }>, t: Date): Promise<Map<string, number>> {
    const [row] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, FIRST_SEEN_KEY));
    const all = (row?.value && typeof row.value === "object" ? (row.value as Record<string, string>) : {}) as Record<string, string>;
    const prefix = `${projectId}\n`;
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(all)) if (!k.startsWith(prefix)) next[k] = v;
    const mine = new Map<string, number>();
    for (const { file, crons } of files) {
      for (const c of crons) {
        const key = `${prefix}${file}\n${c}`;
        const at = typeof all[key] === "string" && !Number.isNaN(Date.parse(all[key]!)) ? all[key]! : t.toISOString();
        next[key] = at;
        mine.set(`${file}\n${c}`, Date.parse(at));
      }
    }
    if (JSON.stringify(next) !== JSON.stringify(all)) await db.insert(settings).values({ key: FIRST_SEEN_KEY, value: next }).onConflictDoUpdate({ target: settings.key, set: { value: next } });
    return mine;
  }

  /** The newest scheduled time of a workflow's lines at or before `t`, with the line that gave it; a line counts only for times after it was first seen. */
  const newest = (crons: string[], t: Date, seenAt?: (cron: string) => number) =>
    crons
      .map((c) => ({ cron: c, at: lastFire(c, t) }))
      .filter((x): x is { cron: string; at: Date } => !!x.at && (!seenAt || x.at.getTime() >= seenAt(x.cron)))
      .sort((a, b) => b.at.getTime() - a.at.getTime())[0] ?? null;

  const scheduleRunSince = async (cfg: GitHostConfig, token: string, file: string, branch: string, since: Date) =>
    (await deps.gitHosts.runsOfWorkflow(cfg, token, file, branch, 20)).some((r) => r.event === "schedule" && Date.parse(r.createdAt) >= since.getTime());

  return {
    cronsOf,
    // A cron is due once a day at most; reading GitHub for it every minute would be 25 calls a minute for nothing.
    everyMs: 10 * 60_000,

    async find(t: Date): Promise<Candidate[]> {
      const rows: Project[] = await db
        .select({ id: projects.id, companyId: projects.companyId, name: projects.name, repoUrl: projects.repoUrl, gitHost: projects.gitHost, gitApiBase: projects.gitApiBase, defaultBranch: projects.defaultBranch })
        .from(projects)
        .where(isNull(projects.archivedAt));
      const out: Candidate[] = [];
      for (const p of rows) {
        try {
          const r = await resolve(p);
          if (!r) continue;
          const files = await cronsOf(p, r.cfg, r.token, t);
          const seen = await firstSeenOf(p.id, files, t);
          for (const { file, crons } of files) {
            const due = newest(crons, t, (c) => seen.get(`${file}\n${c}`) ?? t.getTime());
            if (!due || t.getTime() - due.at.getTime() < SCHEDULE_GRACE_MS) continue;
            if (await scheduleRunSince(r.cfg, r.token, file, p.defaultBranch, due.at)) continue;
            out.push({ companyId: p.companyId, subject: `${p.id}:${file}`, ref: { projectId: p.id, project: p.name, file, cron: due.cron, fireAt: due.at.toISOString() }, startedAt: due.at, dueAt: new Date(due.at.getTime() + SCHEDULE_GRACE_MS) });
          }
        } catch (err) {
          deps.log?.(`schedule check failed for ${p.name}: ${(err as Error).message}`);
        }
      }
      return out;
    },

    /** Over when a scheduled run exists since that time, when the next scheduled time has come (a new episode, a new key), or when the workflow no longer has the line. */
    async met(_subject, ref, companyId, t): Promise<string | null> {
      const projectId = typeof ref.projectId === "string" ? ref.projectId : null;
      const file = typeof ref.file === "string" ? ref.file : null;
      const fireAt = typeof ref.fireAt === "string" ? new Date(ref.fireAt) : null;
      const cron = typeof ref.cron === "string" ? ref.cron : null;
      if (!projectId || !file || !fireAt || Number.isNaN(fireAt.getTime())) return "that schedule is not recorded";
      const [p] = await db.select({ id: projects.id, companyId: projects.companyId, name: projects.name, repoUrl: projects.repoUrl, gitHost: projects.gitHost, gitApiBase: projects.gitApiBase, defaultBranch: projects.defaultBranch }).from(projects).where(and(eq(projects.id, projectId), eq(projects.companyId, companyId)));
      if (!p) return "the project is gone";
      if (cron) {
        const next = lastFire(cron, t);
        if (next && next.getTime() > fireAt.getTime()) return "the next scheduled time has come";
      }
      const r = await resolve(p);
      if (!r) return null; // cannot read GitHub now: leave the card as it is
      try {
        return (await scheduleRunSince(r.cfg, r.token, file, p.defaultBranch, fireAt)) ? "a scheduled run has started" : null;
      } catch {
        return null;
      }
    },
  };
}
