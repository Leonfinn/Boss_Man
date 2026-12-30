// Starter rules (BOS-3259, from the BOS-3229 spec): the habits that came from real failures, shipped as built-in
// guidance every agent reads, like the four built-in rules (built-in-rules.ts). They are not the company's own
// standing rules, so they don't use its 6,000-character rules box and the owner doesn't have to write them.
// Generic wording only: no company, agent, ticket-number or script names, so they hold for any company and repo.
import { HOW_TO_RUN_CHECK, HOW_TO_WAIT } from "./agent-howto.js";
import { BUILT_IN_RULES } from "./built-in-rules.js";
import { DEFAULT_TOGGLES, type PurposeToggles } from "./purpose.js";

/** For every company: stopgaps, waiting, owner steps outside the product, outside services, finishing first. */
export const STARTER_RULES_ALL: readonly string[] = [
  "- A stopgap (a temporary fix, a workaround, a manual step standing in for the real fix) is never harmless to call. Say it is a stopgap on the ticket, and put \"remove the stopgap\" in the owner steps of the real fix so it is not forgotten.",
  `- In progress is only for work you are doing right now. ${HOW_TO_WAIT}`,
  "- A step you give the owner on something outside this product (a third-party website, a host tool, an image) must say \"confirmed on <kind of host>, <date>\" if you saw it work there, or \"not yet confirmed\" if you did not. Never word it as if you had checked it.",
  "- When you send something to an outside service (a push notice, an email, a sitemap, a webhook), its reply (204, accepted, pending) proves it received the request, not that it worked. Close the work only on a reading of the result; until then keep the ticket Blocked with a scheduled check.",
  "- Finish before you start: keep at most 2 tickets in progress at once, and finish or hand over what you hold before you take up more.",
];

/** With the Code purpose only (the company's codeRules toggle): scratch copies, branches, gate faults, checks. */
const SCRATCH_COPIES_RULE =
  "- Scratch copies of a repository: make a plain clone (git clone --shared <your checkout> /tmp/<a name that includes your own>) and delete it when you are done. Never use git worktree add: it breaks a repository that several agents share.";

export const STARTER_RULES_CODE: readonly string[] = [
  SCRATCH_COPIES_RULE,
  "- Branches: start from the project's main branch, never from another ticket's branch. Once a change is approved, do not merge main in or rebase unless the merge gate reports a clash, because a new head resets the reviews. If main itself is failing, tell the CEO.",
  "- Gate faults: if the merge check or CI fails in tests your branch does not touch, leave your branch as it is and move the ticket back to review so the CEO can retry. Do not chase another change's failure.",
  `- Checks: ${HOW_TO_RUN_CHECK}`,
];

/**
 * BOS-3722: the code rules a reviewer's wake carries. A reviewer works in a copy of the branch and gives a verdict: it commits
 * nothing, requests no check, moves no ticket to review and never retries the gate, so only the scratch-copy rule applies.
 */
export const STARTER_RULES_CODE_REVIEWER: readonly string[] = [SCRATCH_COPIES_RULE];

/**
 * Every line a run's prompt carries as built-in guidance for a company: the four safety rules, the generic starter
 * rules, and the code rules when the company's toggles have them on (only the ones a reviewer can use on a review wake).
 * A company with no purpose reads the default toggles, so it gets the generic rules and no code rules.
 */
export function builtInRulesFor(toggles?: Partial<PurposeToggles> | null, reviewing = false): string[] {
  const codeRules = toggles?.codeRules ?? DEFAULT_TOGGLES.codeRules;
  return [...BUILT_IN_RULES, ...STARTER_RULES_ALL, ...(codeRules ? (reviewing ? STARTER_RULES_CODE_REVIEWER : STARTER_RULES_CODE) : [])];
}

/**
 * The starter lessons (P4): four process lessons every new project brief starts with in its Lessons section, so a
 * second project doesn't relearn them. Each is one line of at most 240 characters, the size a lesson may be.
 */
export const STARTER_LESSONS: readonly string[] = [
  "Before review, list every screen, card, command and message the change touches and check each one, not only the one you were asked about.",
  "A criterion that can only be checked after a future event (a release, a week of use) gets its own check ticket that waits on the build; the build closes once it is merged and live.",
  "A criterion that needs the owner's own logged-in view of a third party's screen is an owner check: ask on a card with exact steps, and never mark it passed from your own session.",
  "Never mark a criterion \"fail by design\". If it cannot be met, change the criterion on the ticket with a reason, or send the work back.",
];
