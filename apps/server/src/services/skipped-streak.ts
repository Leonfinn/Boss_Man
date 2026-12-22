/**
 * `skipped-streak` (DR-085, BOS-3246, case D4): a step that is meant to check something and says "skipped" three times in a row
 * has stopped checking, and says so green. Staging smoke said "skipped" on every deploy for three days and nobody read it.
 *
 * Not "every skipped step": a quick check prints `SKIP related tests` on any big branch by design, and the smoke's `agent_run`
 * and `production` checks skip by design too. So the steps watched are a short list (WATCHED_SKIPS), each with who owns it.
 * Sources: the staging deploy records (the smoke outcome text deploys.ts writes) and the jobs of a GitHub workflow's last runs.
 */
import { and, desc, eq, gte, inArray, like, sql } from "drizzle-orm";
import { parseRepoUrl, type GitHostKind } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { deployTargets, deploys, projects } from "../db/schema.js";
import type { GitHostConfig, gitHostService } from "./git-hosts.js";
import type { AdapterDetector, Candidate } from "./ledger-types.js";

/** How many results in a row, newest first, must all be "skipped". */
export const SKIP_STREAK = 3;

export type WatchedSkip =
  | { step: string; source: "staging"; check: string | null; owner: "infra" }
  | { step: string; source: "workflow-job"; file: string; job: string; owner: "release-manager" };

export const WATCHED_SKIPS: WatchedSkip[] = [
  // The whole run: the host says smoke=skipped (no account file, no script) or deploys.ts says "not run".
  { step: "staging smoke", source: "staging", check: null, owner: "infra" },
  // The checks that need the smoke account: skipped when no account file is set up. agent_run and production are skipped by design.
  { step: "staging smoke: signin", source: "staging", check: "signin", owner: "infra" },
  { step: "staging smoke: ticket", source: "staging", check: "ticket", owner: "infra" },
  { step: "staging smoke: runner", source: "staging", check: "runner", owner: "infra" },
  // The weekly Release's `release` job is skipped when `resolve` says to skip (no green commit, a refused version): the run
  // is green and nothing was released. Three scheduled runs in a row means three weeks without a release.
  { step: "weekly Release job", source: "workflow-job", file: "release.yml", job: "release", owner: "release-manager" },
];

export type SmokeResult = { run: string; checks: Record<string, string> };

/**
 * Reads the smoke part of a staging deploy's outcome (deploys.ts syncHostStaging writes `Smoke checks: <run> (<name> <result>[ (why)]; ...).`).
 * Null when the outcome has no smoke part (the deploy failed before the smoke, or is not a staging one). A test builds the text
 * with deploys.ts's own `checksLine` shape, so a change to that text fails it here and not silently.
 */
export function parseSmokeOutcome(outcome: string | null): SmokeResult | null {
  if (!outcome) return null;
  const m = /Smoke checks: (not run|[a-z]+)(?: \((.*)\))?\./s.exec(outcome);
  if (!m) return null;
  const checks: Record<string, string> = {};
  const inner = m[2] ?? "";
  for (const c of inner.matchAll(/(?:^|; )([a-z_]+) (pass|fail|skipped)(?= \(|; |$)/g)) checks[c[1]!] = c[2]!;
  return { run: m[1]!, checks };
}

/** Whether one result counts as the step having been skipped. A missing check is not a skip (the step did not exist yet). */
function skipped(r: SmokeResult, check: string | null): boolean {
  if (check === null) return r.run === "skipped" || r.run === "not run";
  return r.checks[check] === "skipped";
}

type Project = { id: string; companyId: string; name: string; repoUrl: string | null; gitHost: string | null; gitApiBase: string | null; defaultBranch: string };

export function skippedStreakService(db: Db, deps: { gitHosts: ReturnType<typeof gitHostService>; gitToken: (companyId: string) => Promise<string | undefined>; log?: (m: string) => void }): AdapterDetector & { everyMs: number } {
  // shortcut: the newest scheduled runs' skipped-job names per project and each finished run's job list; lost on restart, harmless because a restart reads them again.
  const runCache = new Map<string, { at: number; runs: Array<{ id: number; createdAt: string }> }>();
  const jobCache = new Map<number, string[]>();
  const RUN_CACHE_MS = 30 * 60_000;

  /** The last SKIP_STREAK finished staging smoke results of a company, newest first. */
  async function stagingResults(companyId: string): Promise<Array<{ at: Date; r: SmokeResult }>> {
    const rows = await db
      .select({ at: deploys.finishedAt, outcome: deploys.outcome })
      .from(deploys)
      .innerJoin(deployTargets, eq(deployTargets.id, deploys.targetId))
      .where(and(eq(deploys.companyId, companyId), inArray(deploys.status, ["succeeded", "failed"]), sql`${deployTargets.rules}->>'hostStaging' = 'true'`, like(deploys.outcome, "%Smoke checks:%")))
      .orderBy(desc(deploys.finishedAt))
      .limit(SKIP_STREAK);
    return rows.flatMap((x) => {
      const r = parseSmokeOutcome(x.outcome);
      return r && x.at ? [{ at: x.at, r }] : [];
    });
  }

  async function resolve(p: Project): Promise<{ cfg: GitHostConfig; token: string } | null> {
    const addr = p.repoUrl ? parseRepoUrl(p.repoUrl) : null;
    if (!addr || p.gitHost !== "github" || !p.gitApiBase) return null;
    const token = await deps.gitToken(p.companyId);
    return token ? { cfg: { kind: p.gitHost as GitHostKind, apiBase: p.gitApiBase, owner: addr.owner, repo: addr.repo }, token } : null;
  }

  /** The skipped job names of the last SKIP_STREAK finished scheduled runs of a workflow, newest first, or null when fewer ran. */
  async function workflowSkips(p: Project, file: string, t: Date): Promise<{ runs: Array<{ at: string; skipped: string[] }> } | null> {
    const r = await resolve(p);
    if (!r) return null;
    const key = `${p.id}:${file}`;
    let hit = runCache.get(key);
    if (!hit || t.getTime() - hit.at > RUN_CACHE_MS) {
      const all = await deps.gitHosts.runsOfWorkflow(r.cfg, r.token, file, p.defaultBranch, 20);
      hit = { at: t.getTime(), runs: all.filter((x) => x.event === "schedule" && x.status === "completed").slice(0, SKIP_STREAK).map((x) => ({ id: x.id, createdAt: x.createdAt })) };
      runCache.set(key, hit);
    }
    if (hit.runs.length < SKIP_STREAK) return null;
    const out: Array<{ at: string; skipped: string[] }> = [];
    for (const run of hit.runs) {
      let names = jobCache.get(run.id);
      if (!names) {
        names = (await deps.gitHosts.runJobs(r.cfg, r.token, run.id)).filter((j) => j.conclusion === "skipped").map((j) => j.name);
        jobCache.set(run.id, names);
        if (jobCache.size > 200) jobCache.delete(jobCache.keys().next().value as number);
      }
      out.push({ at: run.createdAt, skipped: names });
    }
    return { runs: out };
  }

  async function allProjects(): Promise<Project[]> {
    return db.select({ id: projects.id, companyId: projects.companyId, name: projects.name, repoUrl: projects.repoUrl, gitHost: projects.gitHost, gitApiBase: projects.gitApiBase, defaultBranch: projects.defaultBranch }).from(projects).where(sql`${projects.archivedAt} is null`);
  }

  return {
    // The staging records are in the database and cheap; the GitHub read is cached. A pass every 10 minutes is plenty for a streak of three.
    everyMs: 10 * 60_000,

    async find(t: Date): Promise<Candidate[]> {
      const out: Candidate[] = [];
      for (const w of WATCHED_SKIPS) {
        try {
          if (w.source === "staging") {
            const companies = await db.selectDistinct({ id: deploys.companyId }).from(deploys).innerJoin(deployTargets, eq(deployTargets.id, deploys.targetId)).where(and(sql`${deployTargets.rules}->>'hostStaging' = 'true'`, gte(deploys.createdAt, new Date(t.getTime() - 30 * 86_400_000))));
            for (const c of companies) {
              const res = await stagingResults(c.id);
              if (res.length < SKIP_STREAK || !res.every((x) => skipped(x.r, w.check))) continue;
              out.push({ companyId: c.id, subject: w.step, ref: { step: w.step, source: w.source, check: w.check, owner: w.owner, runs: SKIP_STREAK, since: res[res.length - 1]!.at.toISOString() }, startedAt: res[res.length - 1]!.at, dueAt: res[0]!.at });
            }
          } else {
            for (const p of await allProjects()) {
              const s = await workflowSkips(p, w.file, t).catch(() => null); // a project with no such workflow answers 404: not a finding
              if (!s || !s.runs.every((r) => r.skipped.includes(w.job))) continue;
              const since = s.runs[s.runs.length - 1]!.at;
              out.push({ companyId: p.companyId, subject: `${w.step}:${p.id}`, ref: { step: w.step, source: w.source, file: w.file, job: w.job, owner: w.owner, projectId: p.id, runs: SKIP_STREAK, since }, startedAt: new Date(since), dueAt: new Date(s.runs[0]!.at) });
            }
          }
        } catch (err) {
          deps.log?.(`skipped-streak check of "${w.step}" failed: ${(err as Error).message}`);
        }
      }
      return out;
    },

    /** Over when the newest results are no longer all skipped. Unreadable (GitHub down): left open. */
    async met(_subject, ref, companyId, t): Promise<string | null> {
      const step = WATCHED_SKIPS.find((w) => w.step === ref.step);
      if (!step) return "that step is no longer watched";
      if (step.source === "staging") {
        const res = await stagingResults(companyId);
        return res.length >= SKIP_STREAK && res.every((x) => skipped(x.r, step.check)) ? null : "the staging smoke has run without skipping it since";
      }
      const [p] = await db.select({ id: projects.id, companyId: projects.companyId, name: projects.name, repoUrl: projects.repoUrl, gitHost: projects.gitHost, gitApiBase: projects.gitApiBase, defaultBranch: projects.defaultBranch }).from(projects).where(and(eq(projects.id, String(ref.projectId ?? "")), eq(projects.companyId, companyId)));
      if (!p) return "the project is gone";
      const s = await workflowSkips(p, step.file, t).catch(() => undefined);
      if (s === undefined) return null;
      return s && s.runs.every((r) => r.skipped.includes(step.job)) ? null : "a later scheduled run did not skip that job";
    },
  };
}
