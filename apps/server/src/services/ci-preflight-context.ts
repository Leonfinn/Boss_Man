// BOS-4243: what GitHub's CI before review (ci-preflight.ts) is given to push and read a branch, moved out of app.ts so a test
// can drive the real decision. The first question is the project's GitHub CI setting: a project set to "before a release only"
// or "off" gets no context at all, and start, needsHold and reviewRefusal all read that as "not used here": nothing is pushed,
// the move to review is not held and no GitHub run is waited for.
import { eq } from "drizzle-orm";
import { parseRepoUrl, runsBeforeReview, type MergeResult } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { projects, runners as runnersTable } from "../db/schema.js";
import { preflightTarget, type PreflightContext } from "./ci-preflight.js";
import { ciPauseGate } from "./ci-token-pause.js";
import { classifyGitPushError, type GithubCallsService } from "./github-calls.js";
import { parseGitPushRateLimitUntil, type GithubRateLimitGate } from "./github-rate-limit.js";
import { publishCiBranch, unpublishCiBranch, type CiMergeRequest, type GithubWriteLimiter } from "./github-write-limiter.js";
import type { runnersService } from "./runners.js";

export type PreflightContextDeps = {
  db: Db;
  runners: Pick<ReturnType<typeof runnersService>, "can" | "request">;
  /** The company's secrets for a pull request's push (secrets.resolveCompanyEnv): GIT_TOKEN, and GIT_CI_TOKEN when set. */
  env: (companyId: string) => Promise<Record<string, string | undefined>>;
  /** BOS-4245: counts each push and branch delete per hour and per token name (never the value). */
  githubCalls: Pick<GithubCallsService, "record">;
  /** The owner's private-details list, as the runner applies it before the push (null: none set or none readable). */
  scanList: () => Promise<unknown>;
  /** Whether the owner has set a private-details list at all (a list that is set but unreadable stops the push). */
  scanListIsSet: () => Promise<boolean>;
  mergeWaitMs: number;
  /** BOS-4319: a push or branch delete waits while GitHub's rate-limit refusal for the repository is active, and a new refusal is recorded. */
  githubRateLimit?: Pick<GithubRateLimitGate, "wait" | "record">;
  /** BOS-4241: every push and branch delete goes through the hourly GitHub write limiter (per token name). */
  githubWrites?: GithubWriteLimiter;
  now?: () => Date;
};

type Ticket = { id: string; companyId: string; projectId: string };

export function preflightContext(deps: PreflightContextDeps): (t: Ticket) => Promise<PreflightContext | null> {
  const { db, runners } = deps;
  return async (t) => {
    const [p] = await db.select({ repoUrl: projects.repoUrl, gitHost: projects.gitHost, gitApiBase: projects.gitApiBase, defaultBranch: projects.defaultBranch, githubCi: projects.githubCi }).from(projects).where(eq(projects.id, t.projectId));
    const repo = p?.repoUrl ? parseRepoUrl(p.repoUrl) : null;
    if (!p || p.gitHost !== "github" || !p.gitApiBase || !repo) return null;
    // BOS-4243, BOS-4370: only "Every merge" and "Only before review of CI and image changes" get a GitHub run before review.
    if (!runsBeforeReview(p.githubCi)) return null;
    const [runner] = await db.select({ id: runnersTable.id }).from(runnersTable).where(eq(runnersTable.companyId, t.companyId));
    // "ci-publish-scan": only a runner that applies the owner's private-details list before the push gets the early run;
    // an older one pushes unscanned (or without the list), and the push can't be undone (the sha stays readable).
    if (!runner || !runners.can(runner.id, "ci-publish") || !runners.can(runner.id, "ci-publish-scan")) return null;
    const env = await deps.env(t.companyId);
    const token = env.GIT_TOKEN;
    if (!token) return null;
    const pushTokenName = env.GIT_CI_TOKEN ? "GIT_CI_TOKEN" : "GIT_TOKEN";
    const repoName = `${repo.owner}/${repo.repo}`;
    const count = (kind: "push" | "branch_delete", result: "ok" | "refused" | "rate_limited") =>
      deps.githubCalls.record({ companyId: t.companyId, projectId: t.projectId, tokenName: pushTokenName, kind, result }).catch(() => undefined);
    // BOS-4319: a refusal for going over GitHub's rate limit is remembered per repository; both tokens then wait until GitHub's named time.
    const refused = async (msg: string, kind: "push" | "branch_delete") => {
      const result = classifyGitPushError(msg);
      await count(kind, result);
      if (result === "rate_limited") {
        await deps.githubRateLimit?.record({ repo: repoName, companyId: t.companyId, projectId: t.projectId, tokenName: pushTokenName, until: parseGitPushRateLimitUntil(msg, deps.now?.()), status: /\b429\b/.test(msg) ? 429 : 403, said: msg }).catch(() => undefined);
      }
    };
    const mainWorkflows = runners.can(runner.id, "ci-publish-main-workflows");
    const send = (build: (requestId: string) => CiMergeRequest) => runners.request<MergeResult>(runner.id, build as never, deps.mergeWaitMs);
    // BOS-4241 / BOS-4318: prepare writes nothing to GitHub; publish and unpublish go through publishCiBranch/unpublishCiBranch (hourly + per-repo 4/min push cap).
    const writeMeta = { token: pushTokenName, companyId: t.companyId, projectId: t.projectId, repo: repoName } as const;
    const where = { projectId: t.projectId, ticketId: t.id, target: p.defaultBranch };
    return {
      // BOS-4255: re-runs here use the second account's token alone (GIT_CI_TOKEN), with the merge's pause, never the owner's GIT_TOKEN.
      target: {
        ...preflightTarget({ kind: "github" as const, apiBase: p.gitApiBase, owner: repo.owner, repo: repo.repo, companyId: t.companyId, projectId: t.projectId, tokenName: "GIT_TOKEN" }, { token, ...(env.GIT_CI_TOKEN ? { ciToken: env.GIT_CI_TOKEN } : {}) }, ciPauseGate(db, t.companyId)),
        companyId: t.companyId,
        projectId: t.projectId,
      },
      prepare: () => send((requestId) => ({ type: "workspace.merge", requestId, ...where, message: "GitHub CI before review", phase: "prepare" })),
      publish: async (commit, needsMainWorkflows, push) => {
        // Read again at send time: the runner may have reconnected without the feature since the context was built.
        const canSwap = runners.can(runner.id, "ci-publish-main-workflows");
        if (needsMainWorkflows && !canSwap) throw new Error("Not pushed to GitHub: this branch edits workflow files and the runner can't push main's workflow files instead.");
        const scanList = await deps.scanList();
        // A list that is set but can't be read is not skipped: the push can't be taken back.
        if (!scanList && (await deps.scanListIsSet().catch(() => true))) throw new Error("Not pushed to GitHub: the owner's private-details list couldn't be read, so the scan before the push couldn't run in full. Saving the list again in Settings fixes it.");
        // BOS-2300: the early run always pushes main's workflow files (the branch's are the same unless it edits them), so an
        // edit to a workflow never reaches GitHub before review. Only a runner that says so honours the field.
        // BOS-4423: both waits (GitHub's own rate-limit refusal, then the hourly write budget) end at once when the run's push is cancelled.
        await deps.githubRateLimit?.wait(repoName, push?.signal ? { signal: push.signal } : undefined);
        try {
          const res = await publishCiBranch(deps.githubWrites, { ...writeMeta, ...(push?.signal ? { signal: push.signal } : {}), ...(push?.onWait ? { onWait: push.onWait } : {}) }, send, { ...where, commit, ...(scanList ? { scanList: scanList as string } : {}), ...(canSwap ? { mainWorkflows: true } : {}) });
          if (res.status === "published" && res.hasWorkflows) await count("push", "ok");
          return res;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/couldn't push/i.test(msg)) await refused(msg, "push");
          throw err;
        }
      },
      mainWorkflows,
      unpublish: async () => {
        await deps.githubRateLimit?.wait(repoName).catch(() => undefined);
        try {
          const res = await unpublishCiBranch(deps.githubWrites, writeMeta, send, where);
          if (res.status === "unpublished") await count("branch_delete", "ok");
          return res;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/couldn't delete/i.test(msg)) await refused(msg, "branch_delete");
          throw err;
        }
      },
    };
  };
}
