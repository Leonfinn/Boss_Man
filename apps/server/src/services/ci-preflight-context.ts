// BOS-4243: what GitHub's CI before review (ci-preflight.ts) is given to push and read a branch, moved out of app.ts so a test
// can drive the real decision. The first question is the project's GitHub CI setting: a project set to "before a release only"
// or "off" gets no context at all, and start, needsHold and reviewRefusal all read that as "not used here": nothing is pushed,
// the move to review is not held and no GitHub run is waited for.
import { eq } from "drizzle-orm";
import { parseRepoUrl, usesGithubCi, type MergeResult } from "@boss-man/shared";
import type { Db } from "../db/client.js";
import { projects, runners as runnersTable } from "../db/schema.js";
import type { PreflightContext } from "./ci-preflight.js";
import type { runnersService } from "./runners.js";

export type PreflightContextDeps = {
  db: Db;
  runners: Pick<ReturnType<typeof runnersService>, "can" | "request">;
  /** The company's GIT_TOKEN for a pull request's push (secrets.resolveCompanyEnv). */
  token: (companyId: string) => Promise<string | undefined>;
  /** The owner's private-details list, as the runner applies it before the push (null: none set or none readable). */
  scanList: () => Promise<unknown>;
  /** Whether the owner has set a private-details list at all (a list that is set but unreadable stops the push). */
  scanListIsSet: () => Promise<boolean>;
  mergeWaitMs: number;
};

type Ticket = { id: string; companyId: string; projectId: string };

export function preflightContext(deps: PreflightContextDeps): (t: Ticket) => Promise<PreflightContext | null> {
  const { db, runners } = deps;
  return async (t) => {
    const [p] = await db.select({ repoUrl: projects.repoUrl, gitHost: projects.gitHost, gitApiBase: projects.gitApiBase, defaultBranch: projects.defaultBranch, githubCi: projects.githubCi }).from(projects).where(eq(projects.id, t.projectId));
    const repo = p?.repoUrl ? parseRepoUrl(p.repoUrl) : null;
    if (!p || p.gitHost !== "github" || !p.gitApiBase || !repo) return null;
    // BOS-4243: a project set to "before a release only" or "off" gets no GitHub CI before review.
    if (!usesGithubCi(p.githubCi)) return null;
    const [runner] = await db.select({ id: runnersTable.id }).from(runnersTable).where(eq(runnersTable.companyId, t.companyId));
    // "ci-publish-scan": only a runner that applies the owner's private-details list before the push gets the early run;
    // an older one pushes unscanned (or without the list), and the push can't be undone (the sha stays readable).
    if (!runner || !runners.can(runner.id, "ci-publish") || !runners.can(runner.id, "ci-publish-scan")) return null;
    const token = await deps.token(t.companyId);
    if (!token) return null;
    const mainWorkflows = runners.can(runner.id, "ci-publish-main-workflows");
    const merge = (phase: "prepare" | "publish" | "unpublish", extra: Record<string, unknown> = {}) =>
      runners.request<MergeResult>(runner.id, (requestId) => ({ type: "workspace.merge", requestId, projectId: t.projectId, ticketId: t.id, target: p.defaultBranch, message: phase === "prepare" ? "GitHub CI before review" : phase === "publish" ? "publish for CI" : "unpublish", phase, ...extra }) as never, deps.mergeWaitMs);
    return {
      target: { cfg: { kind: "github" as const, apiBase: p.gitApiBase, owner: repo.owner, repo: repo.repo }, token },
      prepare: () => merge("prepare"),
      publish: async (commit, needsMainWorkflows) => {
        // Read again at send time: the runner may have reconnected without the feature since the context was built.
        const canSwap = runners.can(runner.id, "ci-publish-main-workflows");
        if (needsMainWorkflows && !canSwap) throw new Error("Not pushed to GitHub: this branch edits workflow files and the runner can't push main's workflow files instead.");
        const scanList = await deps.scanList();
        // A list that is set but can't be read is not skipped: the push can't be taken back.
        if (!scanList && (await deps.scanListIsSet().catch(() => true))) throw new Error("Not pushed to GitHub: the owner's private-details list couldn't be read, so the scan before the push couldn't run in full. Saving the list again in Settings fixes it.");
        // BOS-2300: the early run always pushes main's workflow files (the branch's are the same unless it edits them), so an
        // edit to a workflow never reaches GitHub before review. Only a runner that says so honours the field.
        return merge("publish", { commit, ...(scanList ? { scanList } : {}), ...(canSwap ? { mainWorkflows: true } : {}) });
      },
      mainWorkflows,
      unpublish: () => merge("unpublish"),
    };
  };
}
