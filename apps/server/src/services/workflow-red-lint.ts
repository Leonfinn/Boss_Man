// R88 (BOS-4205): an owner card must not send the owner to a GitHub workflow that Boss Man already knows is failing.
// The pure half: given the open failures (read by ci-red-cards.ts from the main-CI watcher's record), which steps of a
// card send the owner to one of them. A step matches on a link to the workflow's file (an actions/workflows/<file> URL
// in the project's repo, or a .github/workflows/<file> path), or on the workflow's name in a step about GitHub.
// Kept free of database imports so card-check.ts stays pure.
// Cause (BOS-4137 cock-up, 11 Dec): the owner was sent to press Release while BOS-4143 held Release's failing step open.
import type { LintFinding } from "./steps.js";

/** One open failure of a workflow on main, as a card check reads it. `job`/`step` are null for a hiccup (no job ran). */
export type WorkflowRed = { ref: string; title: string; workflow: string; path: string | null; job: string | null; step: string | null; repo: { owner: string; repo: string } | null };

/** A workflow file in a step: `github.com/<owner>/<repo>/actions/workflows/<file>` or `.github/workflows/<file>`. */
const WORKFLOW_FILE = /(?:github\.com\/([\w.-]+)\/([\w.-]+)\/actions\/workflows\/|\.github\/workflows\/)([\w.-]+\.ya?ml)\b/gi;
/** A step about GitHub's Actions at all: the only steps matched by the workflow's name, and the cheap test before any read. */
export const GITHUB_WORDS = /\bgithub\b|\bactions?\b|\bworkflows?\b/i;

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const fileOf = (path: string) => path.split("/").pop()!.toLowerCase();
const stem = (file: string) => file.replace(/\.ya?ml$/i, "").toLowerCase();
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** Whether a workflow file named in a step is this red's workflow: by its recorded path, else (older entries) by name. */
function fileMatches(red: WorkflowRed, file: string): boolean {
  if (red.path) return fileOf(red.path) === file.toLowerCase();
  return stem(file) === slug(red.workflow);
}

/** The reds a step sends the owner to. */
function redsIn(step: string, reds: readonly WorkflowRed[]): WorkflowRed[] {
  // not state: a local of one call.
  const hit = new Set<WorkflowRed>();
  for (const m of step.matchAll(WORKFLOW_FILE)) {
    const [owner, repo, file] = [m[1], m[2], m[3]!];
    for (const r of reds) {
      // A link into another repo is not this project's workflow.
      if (owner && repo && r.repo && (owner.toLowerCase() !== r.repo.owner.toLowerCase() || repo.replace(/\.git$/i, "").toLowerCase() !== r.repo.repo.toLowerCase())) continue;
      if (fileMatches(r, file)) hit.add(r);
    }
  }
  if (GITHUB_WORDS.test(step)) {
    for (const r of reds) {
      if (hit.has(r)) continue;
      const name = escape(r.workflow.trim());
      if (!name) continue;
      // The name as written ("Release", "Publish images"), or in any case before "workflow" ("the release workflow"):
      // a lower-case "release" in passing ("the release notes") is not the workflow.
      if (new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(step) || new RegExp(`(?<![\\w-])${name}\\s+workflow\\b`, "i").test(step)) hit.add(r);
    }
  }
  return [...hit];
}

/** R88 findings for a card's steps: one per step and open failure ticket it sends the owner to. */
export function workflowRedFindings(steps: readonly string[], reds: readonly WorkflowRed[] | undefined): LintFinding[] {
  if (!reds?.length) return [];
  const out: LintFinding[] = [];
  steps.forEach((s, i) => {
    for (const r of redsIn(s, reds)) {
      const what = r.job && r.step ? `its failing step ${r.job} → ${r.step}` : "its last run, which failed before any job ran";
      out.push({
        step: i + 1,
        rule: "R88",
        problem: `sends the owner to the GitHub workflow "${r.workflow}", but ${r.ref} "${r.title}" is open for ${what}, and no run of that workflow has passed since, so the owner's press would be the next test of a known failure. Raise the card once a run of "${r.workflow}" passes (Boss Man records it on ${r.ref}) or ${r.ref} is closed`,
      });
    }
  });
  return out;
}
