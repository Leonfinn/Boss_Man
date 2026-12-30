// BOS-4243: a project's GitHub CI setting. Boss Man pushes a bossman-ci/* branch to the git host in two places: the merge
// gate (a GitHub run on the exact merge commit, DR-073) and the pre-review run that starts when a branch changes CI or
// image files (ci-preflight). This setting says, per project, whether either push happens at all.
// BOS-4370: it is the only control. The company-wide switch "Wait for GitHub CI before merging" is gone; a migration carried
// its value into each project's row, and `review_only` is what a project on "Every merge" with the switch off effectively was.
export const GITHUB_CI_MODES = ["every_merge", "review_only", "before_release", "off"] as const;
export type GithubCiMode = (typeof GITHUB_CI_MODES)[number];

/** What an unknown stored value counts as: no GitHub run. A new project's starting value comes from the server's unchosenGithubCi. */
export const DEFAULT_GITHUB_CI: GithubCiMode = "off";

/** Reads a stored value; anything unknown (a null from an old row, a value from a newer build) counts as the default. */
export function githubCiMode(value: string | null | undefined): GithubCiMode {
  return (GITHUB_CI_MODES as readonly string[]).includes(value ?? "") ? (value as GithubCiMode) : DEFAULT_GITHUB_CI;
}

/** Whether a merge pushes the merge commit to the git host and waits for GitHub's run on it (only "Every merge"). */
export const gatesMerges = (value: string | null | undefined): boolean => githubCiMode(value) === "every_merge";

/** Whether a branch that changes CI or image files gets a GitHub run before review ("Every merge" and "Only before review of CI and image changes"). */
export const runsBeforeReview = (value: string | null | undefined): boolean => {
  const m = githubCiMode(value);
  return m === "every_merge" || m === "review_only";
};

/** "Before a release only" runs the project's full check at the merge gate for every ticket, not only high and critical ones. */
export const fullCheckAtGate = (value: string | null | undefined): boolean => githubCiMode(value) === "before_release";

/**
 * Whether the merge gate runs the full check for every ticket because of this setting. The setting only exists for a GitHub
 * project (Settings hides it on any other host), so a project moved to Gitea keeps a stored "before a release only" that
 * nobody can see or change: it must not force the full check on every merge (BOS-4389).
 */
export const fullCheckAtGateOn = (gitHost: string | null | undefined, value: string | null | undefined): boolean => gitHost === "github" && fullCheckAtGate(value);

/** The words for each value, in one place so Settings, the ticket page, cards and tests agree. */
export const GITHUB_CI_LABELS: Record<GithubCiMode, { label: string; help: string }> = {
  every_merge: {
    label: "Every merge",
    help: "Before each merge Boss Man sends the work to GitHub and waits for its CI run. In the first company set up on this server, it also does so before review of a change to CI or image files.",
  },
  review_only: {
    label: "Only before review of CI and image changes",
    help: "Merges never wait on GitHub and Boss Man sends it no merge copy to run CI on. In the first company set up on this server, Boss Man still sends a branch that changes CI or image files to GitHub before review and waits for its run; in any other company this choice works the same as Off. The usual check for the ticket's risk decides the merge (the full check only for high and critical work); GitHub still runs on the default branch after the merge and before a release.",
  },
  before_release: {
    label: "Before a release only",
    help: "Merges and reviews never wait on GitHub and Boss Man sends it no copy of the work to run CI on first (the merged work still goes to the default branch). Every merge runs the project's full check on its own check worker instead (30 to 50 minutes each, and only as many at once as \"Checks at once\" allows, so merges queue behind each other); it needs the project's full check command to be filled in (the \"For high-risk work, also\" field). GitHub still runs on the default branch after the merge and before a release.",
  },
  off: {
    label: "Off",
    help: "Merges and reviews never wait on GitHub and Boss Man sends it no copy of the work to run CI on first (the merged work still goes to the default branch). The usual check for the ticket's risk decides (the full check only for high and critical work); GitHub still runs on the default branch after the merge and before a release.",
  },
};

/** The line the ticket page shows when a merge went ahead without GitHub's run because of this setting. */
export function githubCiNotUsedLine(value: string | null | undefined): string {
  const m = githubCiMode(value);
  return m === "every_merge"
    ? ""
    : `GitHub CI was not used for this merge: this project is set to "${GITHUB_CI_LABELS[m].label}".`;
}
