// The usability gate (BOS-1571): a feature must deliver its value in real use, without the owner on
// hand, not just work once. The check worker passed five reviews and the owner's sign-off, yet went
// idle after every runner update until the owner hand-edited a file; nobody asked "what does the owner
// repeat, and how often?". These helpers decide which tickets carry that question, add it as a
// criterion, read a reviewer's "Real use:" walk-through, and flag wording that hands the owner a
// routine duty. Plain text matching on purpose: every refusal says exactly what to write.
import { criterionText, type Criterion } from "./acceptance.js";

/** The criterion every gated ticket carries. Checked before merge, like any plain criterion. */
export const USABILITY_CRITERION =
  "Usability gate: it delivers its value in real use without the owner on hand: day 1, after routine updates and restarts, and a week on. A step the owner must repeat routinely, or a feature that only works while someone watches it, fails.";

/** The label a reviewer's walk-through starts with. */
export const REAL_USE_LABEL = "Real use:";

/** A walk-through shorter than this ("Real use: fine") says nothing. */
export const REAL_USE_MIN_CHARS = 40;

/** What the walk-through covers, worded once for the refusals, the wake and the tool texts. The "comes in from
 * outside" clause is BOS-1933 (R53); the list that enforces it is apps/server/src/services/inbound-sources.ts. */
export const OUTGOING_LINE =
  "For anything Boss Man or a third party sends out because of this change (an email, a push, a page, a GitHub notice), say who finally receives it and what they see.";

export const REAL_USE_ASK =
  'walk the owner\'s life with it: day 1, after the next "Build and update runners" or server update, after a restart, a week on, and the owner away. Name every step the owner repeats and how often. For anything that comes in from outside (an alert, an issue, a message), say who reads it, who acts and who closes it where it came from. ' + OUTGOING_LINE + ' Walk it as a new owner: every Boss Man word on a screen is explained where it first appears (BOS-2709). A step they must repeat routinely, or one that only works while someone watches it, fails: request changes.';

/** The criteria cap (acceptanceCriteriaSchema). */
const MAX_CRITERIA = 10;

/** A usability-gate criterion, built in or written by hand ("USABILITY GATE (applies to this ticket too): …"). */
export const isUsabilityCriterion = (c: Criterion): boolean => /^\s*usability gate\b/i.test(criterionText(c));

/** BOS-3261: the criterion a feature's no-code ticket carries. It names no Boss Man screen or button, so it fits a document, a plan or a change to a machine. */
export const NO_CODE_USABILITY_CRITERION =
  "Usability gate: it delivers its value in real use without the owner on hand: day 1, after routine changes, and a week on. A result nobody can find or use, or one that goes stale unless someone keeps watching it, fails.";

/** BOS-3261: what a reviewer's walk-through of a no-code ticket covers; no Boss Man screen is named. */
export const NO_CODE_REAL_USE_ASK =
  "walk the owner's life with the result: day 1, after a routine change, and a week on. Say who reads or uses it, where it lives so they find it, what keeps it current, and who acts when it is wrong. A step they must repeat routinely, or one that only works while someone watches it, fails: request changes.";

export interface GateFields {
  featureId?: string | null;
  ownerSetup?: string | null;
  noCode?: boolean | null;
  /** BOS-3261: the company's "usability gate on tickets with no code" toggle, read by the caller. Only a feature's no-code tickets then carry the gate; unset means today's behaviour. */
  gateNoCode?: boolean | null;
}

/** A feature's ticket, or one with steps the owner does once it is live. A no-code ticket only when the company's toggle says so, and then only a feature's. */
export const needsUsabilityGate = (t: GateFields): boolean =>
  t.noCode ? !!t.gateNoCode && !!t.featureId : !!t.featureId || !!t.ownerSetup?.trim();

/** The criteria with the built-in usability criterion added where the ticket needs it and has none.
 * At the 10-criterion cap the list is returned unchanged; the review gate still applies (usabilityGated). */
export function withUsabilityCriterion(criteria: readonly Criterion[], t: GateFields): Criterion[] {
  if (!needsUsabilityGate(t) || criteria.some(isUsabilityCriterion) || criteria.length >= MAX_CRITERIA) return [...criteria];
  return [...criteria, t.noCode ? NO_CODE_USABILITY_CRITERION : USABILITY_CRITERION];
}

/** True when withUsabilityCriterion added the criterion (so a reply can say so). */
export const addsUsabilityCriterion = (criteria: readonly Criterion[], t: GateFields): boolean => withUsabilityCriterion(criteria, t).length > criteria.length;

/** Files the owner installs or runs from: compose files, deploy/, any Dockerfile, and install or setup docs. */
const INSTALL_SURFACE = [/(^|\/)docker-compose[^/]*\.ya?ml$/i, /(^|\/)compose[^/]*\.ya?ml$/i, /^deploy\//, /(^|\/)Dockerfile[^/]*$/, /^docs\/[^/]*(install|setup|host|worker|upgrad|updat|truenas|proxmox|self-deploy)[^/]*\.md$/i];

/** True when a change touches how the owner installs, runs or updates something. */
export const touchesInstallSurface = (paths: readonly string[]): boolean => paths.some((p) => INSTALL_SURFACE.some((re) => re.test(p)));

/** A ticket the review gate applies to: it carries a usability criterion (stored or due), or its change touches an install surface. */
export function usabilityGated(t: GateFields & { acceptanceCriteria?: readonly Criterion[] | null }, files: readonly string[] = []): boolean {
  return (t.acceptanceCriteria ?? []).some(isUsabilityCriterion) || needsUsabilityGate(t) || touchesInstallSurface(files);
}

const REAL_USE_HEADING = /^ {0,3}(#{1,6})[ \t]+(?:\d+[.)][ \t]+)?real[ -]use(?:[ \t]+walk[ -]?through)?(?:(?:[ \t]*\(|[ \t]+[—–-][ \t]).*)?[ \t#\r]*$/im;

/** The section under a "## Real use" heading, up to the next heading at its level or above. */
function underRealUseHeading(text: string): string {
  const h = REAL_USE_HEADING.exec(text);
  if (!h) return "";
  const rest = text.slice(h.index + h[0].length);
  const next = new RegExp(`^ {0,3}#{1,${h[1]!.length}}[ \\t]`, "m").exec(rest);
  return rest.slice(0, next?.index).replace(/\r\n/g, "\n").trim();
}

/** The walk-through after a "Real use:" label or under a "Real use" heading, or null when there is none or it is too short to say anything. */
export function realUseWalkthrough(text: string | null | undefined): string | null {
  const labelled = /\breal[ -]use\s*:\s*([\s\S]*)/i.exec(text ?? "")?.[1]?.trim() ?? "";
  const said = labelled.length >= REAL_USE_MIN_CHARS ? labelled : underRealUseHeading(text ?? "");
  return said.length >= REAL_USE_MIN_CHARS ? said : null;
}

/** Wording that hands the owner a routine duty: each one should say how often, or be automated. */
const RECURRING_DUTY: readonly RegExp[] = [
  /\b(after|on) (every|each) (update|upgrade|restart|rebuild|reboot|deploy|release|runner update)/i,
  /\beach time (you|the owner|the runner|a runner|the server|boss man) /i,
  /\buntil then\b[^.\n]{0,80}\b(idle|stopped|stops|won't|will not|doesn't|does not|can't|cannot|off)\b/i,
  /\bdo this soon\b/i,
  /\b(you|the owner) (must|need to|have to|should) [^.\n]{0,60}\b(every day|daily|weekly|every week|each day|regularly|again)\b/i,
  /\b(every day|daily|weekly|every week|each day|regularly)\b[^.\n]{0,40}\b(you|the owner) (must|need to|have to)\b/i,
  /\bremember to\b/i,
];

/** The lines of a text that read as a routine owner duty, each trimmed to 160 characters. */
export function recurringDutyHits(text: string | null | undefined): string[] {
  return (text ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && RECURRING_DUTY.some((re) => re.test(l)))
    .map((l) => (l.length > 160 ? `${l.slice(0, 157)}...` : l));
}

/** The added lines of a unified diff that read as a routine owner duty, with the file and new line number. */
export function recurringDutyInDiff(diff: string): Array<{ path: string; line: number; text: string }> {
  const out: Array<{ path: string; line: number; text: string }> = [];
  let path = "";
  let line = 0;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("+++ ")) {
      path = raw.slice(4).replace(/^b\//, "").trim();
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(raw);
    if (hunk) {
      line = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith("+")) {
      const hit = recurringDutyHits(raw.slice(1))[0];
      if (hit && path) out.push({ path, line, text: hit });
      line++;
    } else if (!raw.startsWith("-") && !raw.startsWith("\\")) line++;
  }
  return out;
}

/** submit_plan's refusal on a gated ticket whose plan has no walk-through. */
export const PLAN_REAL_USE_REFUSAL = `This ticket carries the usability gate, so its plan ends with a "${REAL_USE_LABEL} ..." walk-through (at least ${REAL_USE_MIN_CHARS} characters) the plan approver can read before any code is written: ${REAL_USE_ASK} Add it and call submit_plan again.`;

/** The line a plan card gets when a gated ticket's plan has no walk-through (ExitPlanMode can't be refused cleanly). */
export const PLAN_REAL_USE_MISSING = `This plan has no "${REAL_USE_LABEL}" walk-through (day 1, after routine updates and restarts, a week on). Send it back with Keep planning unless it plainly needs none.`;

/** The line instead, when the plan arrived cut short: its walk-through sits at the end, so it can't be called missing. */
export const PLAN_REAL_USE_CUT = `This plan is too long to show whole and its end is cut off, so its "${REAL_USE_LABEL}" walk-through could not be checked. Send it back with Keep planning and ask for a shorter plan.`;

/** Told to whoever's write added the criterion. */
export const USABILITY_ADDED_NOTE = `Usability gate added as its last acceptance criterion (built in for feature tickets and tickets with owner setup steps): report it pass or fail at review like the others, and a reviewer can't approve without a "${REAL_USE_LABEL}" walk-through.`;

/** The refusal a reviewer sees when approving a gated ticket without a walk-through. */
export const REAL_USE_REFUSAL = `This ticket must pass the usability gate before it merges. Add to your summary "${REAL_USE_LABEL} ..." (at least ${REAL_USE_MIN_CHARS} characters): ${REAL_USE_ASK} If nothing the owner runs, sees or repeats changes, say that in one line.`;

/** The refusal for a no-code ticket: the same rule, with a walk-through that names no Boss Man screen. */
export const NO_CODE_REAL_USE_REFUSAL = `This ticket must pass the usability gate before it is approved. Add to your summary "${REAL_USE_LABEL} ..." (at least ${REAL_USE_MIN_CHARS} characters): ${NO_CODE_REAL_USE_ASK}`;

/** BOS-2074: the ownerSteps value a reviewer gives when every owner setup step is needed and correct. */
export const OWNER_STEPS_OK = "all needed and correct";

/** One owner setup step a reviewer says is wrong or not needed. */
export type OwnerStepFlag = { step: string; why: string };

/** The refusal when a code or infra approval of a ticket with owner setup steps carries no verdict on them. */
export const OWNER_STEPS_MISSING = `This ticket has owner setup steps, so a code or infra approval must give a verdict on them: pass ownerSteps as "${OWNER_STEPS_OK}", or as a list of {step, why} for each step that is wrong, not needed, missing or unclear (then the verdict is changes_requested).`;

/** The refusal when an approval lists steps that are wrong. */
export const OWNER_STEPS_WRONG = "You listed owner setup steps that are wrong or not needed, so this can't be approved: submit changes_requested (the steps go to the author with your summary), or drop the list if you now think they are fine.";
