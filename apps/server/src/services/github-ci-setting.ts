// BOS-4243: what happens when the owner changes a project's GitHub CI setting (projects.github_ci).
// The setting itself is read at the two places Boss Man pushes a bossman-ci/* branch: the merge gate (merge-ci-step.ts) and
// GitHub CI before review (the ci-preflight context in app.ts). This file is the one-off side of a change:
//   - tickets held for a pre-review GitHub run that will no longer start are released (ci-preflight releaseProject);
//   - the open GitHub CI cards of the project (token, billing, unreadable result) are closed, since GitHub is no longer asked;
//   - approved tickets that waited on those cards start their merge again under the new setting;
//   - the owner gets one note that says what no longer happens and what the check worker does instead.
// Moving back to "every merge" changes nothing here: the next merge simply waits for GitHub again, as before.
import { DEFAULT_GITHUB_CI, GITHUB_CI_LABELS, gatesMerges, githubCiMode, runsBeforeReview, type GithubCiMode } from "@boss-man/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { settings } from "../db/schema.js";
import { record } from "./activity.js";
import { clearOwnerTodo } from "./decisions.js";
import { serverIsGoLive } from "./go-live-wait.js";
import type { NotifyInput } from "./notifications.js";
import { clearPauseDates } from "./review-holds.js";

/**
 * BOS-4370: the value for a project nobody has chosen one for (new, imported, or reset): what the removed company switch
 * would have given it. Its row is no longer writable, so a server that had it on keeps waiting on GitHub.
 */
export async function unchosenGithubCi(db: Db, companyId: string): Promise<GithubCiMode> {
  const [old] = await db.select({ value: settings.value }).from(settings).where(eq(settings.key, "wait_for_ci"));
  if (old?.value === true) return "every_merge";
  return (await serverIsGoLive(db, companyId)) ? "review_only" : DEFAULT_GITHUB_CI;
}

export type GithubCiChangeDeps = {
  /** ci-preflight's releaseProject: tickets held for a pre-review run that will not start. */
  releasePreflight: (projectId: string, reason: string) => Promise<string[]>;
  /** review's startCiWaiters: approved tickets that waited on an open GitHub CI card. */
  startCiWaiters: (projectId: string) => Promise<void>;
  /** review's releaseHolds: starts the merges whose hold has nothing left to wait for (a pause's date was just ended). */
  releaseHolds: () => Promise<unknown>;
  notify: (n: NotifyInput) => Promise<unknown>;
};

/** What the owner is told when a project moves to a value that does not gate merges, worded from the value it left. */
export function githubCiChangeText(projectName: string, from: GithubCiMode, to: GithubCiMode, preReview: boolean): { title: string; body: string } {
  const fullCheck = "Every merge now runs the project's full check on its own check worker instead (30 to 50 minutes each, and only as many at once as \"Checks at once\" allows, so merges queue behind each other).";
  const usualCheck = "The usual check for each ticket's risk decides instead (the full check only for high and critical work).";
  const instead = to === "before_release" ? fullCheck : usualCheck;
  const stillRuns = "GitHub still runs on the default branch after each merge, and a release still needs a green GitHub run on its commit.";
  let what: string[];
  if (gatesMerges(from)) {
    what = [
      to === "review_only" && preReview
        ? `Merges of ${projectName} no longer wait on GitHub, and Boss Man no longer sends it a copy of each merge first, so a refused or locked GitHub account stops no merge here. A branch that changes CI or image files still gets a GitHub run before review.`
        : `Merges and reviews of ${projectName} no longer wait on GitHub, and Boss Man no longer sends it a copy of the work first, so a refused or locked GitHub account stops nothing here.`,
      instead,
      stillRuns,
      "What GitHub's check covered and the check worker does not cover before a merge: Docker image builds, arm64, the tests that run inside the images, the check-worker image, install-from-images, the host steps, the tests that need a root user, the real-Postgres leader test.",
      "They are first tested on the default branch, and a red there becomes a fix-first ticket.",
    ];
  } else {
    const hadRun = preReview && runsBeforeReview(from);
    const hasRun = preReview && runsBeforeReview(to);
    what = [`Merges of ${projectName} did not wait on GitHub before and still don't.`];
    if (hasRun && !hadRun) what.push("A branch that changes CI or image files now gets a GitHub run before review.");
    if (hadRun && !hasRun) what.push("A branch that changes CI or image files no longer gets a GitHub run before review, so GitHub first tests it on the default branch after the merge, and a red there becomes a fix-first ticket.");
    what.push(to === "before_release" || from === "before_release" ? instead : "The usual check for each ticket's risk still decides a merge.");
    what.push(stillRuns);
  }
  what.push(`To go back, choose "${GITHUB_CI_LABELS[from].label}" under "GitHub CI" on the Projects page.`);
  return { title: `GitHub CI for ${projectName} is now "${GITHUB_CI_LABELS[to].label}"`, body: what.join(" ") };
}

export async function githubCiChanged(db: Db, deps: GithubCiChangeDeps, p: { id: string; companyId: string; name: string }, from: string | null | undefined, to: string): Promise<void> {
  const was = githubCiMode(from);
  const now = githubCiMode(to);
  if (was === now) return;
  await record(db, { companyId: p.companyId, kind: "settings", summary: `GitHub CI for project ${p.name} changed from "${GITHUB_CI_LABELS[was].label}" to "${GITHUB_CI_LABELS[now].label}"` });
  if (gatesMerges(now)) return;
  if (!runsBeforeReview(now)) {
    const why = `This project's GitHub CI setting is "${GITHUB_CI_LABELS[now].label}", so no GitHub run is started before review.`;
    await deps.releasePreflight(p.id, why).catch(() => undefined);
  }
  for (const key of ["access", "billing", "error"]) {
    await clearOwnerTodo(db, `ci-${key}:${p.id}`, `The project's GitHub CI setting is now "${GITHUB_CI_LABELS[now].label}", so Boss Man no longer asks GitHub. Marked done.`).catch(() => undefined);
  }
  await deps.startCiWaiters(p.id).catch(() => undefined);
  // BOS-4238: while GitHub refuses the second account's token, approved tickets of the project sit in a dated "Passed, held"
  // (ensurePauseHold, up to 6 hours). The date goes now, and releaseHolds starts those merges on the new setting. Other
  // projects keep their pause: it is only this project that no longer asks GitHub.
  await clearPauseDates(db, p.companyId, p.id).catch(() => 0);
  await deps.releaseHolds().catch(() => undefined);
  const text = githubCiChangeText(p.name, was, now, await serverIsGoLive(db, p.companyId));
  await deps.notify({ companyId: p.companyId, level: "note", title: text.title, body: text.body, link: "#/projects" }).catch(() => undefined);
}
