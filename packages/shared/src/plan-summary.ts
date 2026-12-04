// The plain-words summary every plan card carries (BOS-3339, DR-086). On 2 Dec the owner had to ask what
// plan card dcda1062 meant, because the card showed only the ticket's title and the raw plan. The planner now
// opens the plan with a "For the owner:" paragraph of 1 to 3 plain sentences: what the change does for the
// owner, and what they would notice. One function reads it, so submit_plan and the ExitPlanMode path refuse
// the same way, and the card shows the same words the planner wrote.
import { settledFactRefusal } from "./settled-facts.js";

/** The label the summary paragraph starts with. */
export const OWNER_SUMMARY_LABEL = "For the owner:";

export const OWNER_SUMMARY_MAX_SENTENCES = 3;
export const OWNER_SUMMARY_MAX_CHARS = 450;
/** "It helps." says nothing. */
export const OWNER_SUMMARY_MIN_CHARS = 30;

export type OwnerSummaryResult = { ok: true; summary: string } | { ok: false; problem: string };

// "For the owner:", "**For the owner:** text", "## For the owner" (the text then follows on the next lines).
const LABEL = /^[ \t]*(?:#{1,6}[ \t]*)?(?:[*_]{1,2})?for the owner(?![\w'’])(?:[*_]{1,2})?[ \t]*:?[ \t]*(?:[*_]{1,2})?[ \t]*(.*)$/im;

/** The paragraph after the label, joined to one line with list markers dropped; null when there is no label. */
function paragraphAfterLabel(plan: string): string | null {
  const lines = plan.split(/\r?\n/);
  const at = lines.findIndex((l) => LABEL.test(l));
  if (at < 0) return null;
  const first = LABEL.exec(lines[at]!)![1]!.trim();
  const parts: string[] = first ? [first] : [];
  for (const raw of lines.slice(at + 1)) {
    const l = raw.trim();
    if (!l) {
      if (parts.length) break; // a blank line ends the paragraph; one before any text is skipped
      continue;
    }
    if (/^#{1,6}\s/.test(l) || /^\d+[.)]\s/.test(l) || OUTCOME.test(l)) break; // the next heading, the plan's numbered steps, or the Outcome line (BOS-3491)
    parts.push(l.replace(/^[-*•]\s+/, ""));
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();

/** The sentences of a paragraph: a full stop, question or exclamation mark followed by a capital or digit starts the next. */
function sentencesOf(text: string): string[] {
  return text.split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/).map((s) => s.trim()).filter(Boolean);
}

/** The first piece of engineer wording in a text (a code span, a file path, a code identifier), or null. */
function engineerWording(text: string): string | null {
  const patterns: RegExp[] = [
    /`[^`]*`/, // a code span
    /\b[\w.-]+(?:\/[\w.-]+){2,}\b/, // a path: apps/server/src (but "and/or" is plain words)
    /\b(?:apps|packages|docs|scripts|src|deploy|test|tests)\/[\w.-]+/, // a path from a repo folder
    /\b[\w-]+\.(?:tsx?|jsx?|mjs|cjs|json|sh|md|sql|ya?ml|css|html|toml)\b/i, // a file name
    /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/, // snake_case: a table, column or tool name
    /\b[a-z]+(?:[A-Z][a-z0-9]+)+\b/, // camelCase: a function or field name
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) return m[0];
  }
  return null;
}

/**
 * Reads the owner summary from a plan and judges it. `title` is the ticket's title when the plan is for a ticket:
 * a summary that only repeats it is refused. A problem is one plain sentence the planner can act on.
 */
export function ownerSummaryOf(plan: string | null | undefined, title?: string | null): OwnerSummaryResult {
  const para = paragraphAfterLabel(plan ?? "");
  if (para === null) return { ok: false, problem: `the plan has no "${OWNER_SUMMARY_LABEL}" paragraph` };
  if (!para) return { ok: false, problem: `the "${OWNER_SUMMARY_LABEL}" paragraph is empty` };
  const s = words(para);
  const t = words(title ?? "");
  if (t && (s === t || ` ${t} `.includes(` ${s} `) || (s.includes(t) && s.length - t.length < 20))) {
    return { ok: false, problem: `the "${OWNER_SUMMARY_LABEL}" paragraph only repeats the ticket's title; say what the change does for the owner` };
  }
  if (para.length < OWNER_SUMMARY_MIN_CHARS) return { ok: false, problem: `the "${OWNER_SUMMARY_LABEL}" paragraph is too short to say anything (at least ${OWNER_SUMMARY_MIN_CHARS} characters)` };
  const n = sentencesOf(para).length;
  if (n > OWNER_SUMMARY_MAX_SENTENCES || para.length > OWNER_SUMMARY_MAX_CHARS) {
    return { ok: false, problem: `the "${OWNER_SUMMARY_LABEL}" paragraph is too long (${n} sentence${n === 1 ? "" : "s"}, ${para.length} characters; the most is ${OWNER_SUMMARY_MAX_SENTENCES} sentences and ${OWNER_SUMMARY_MAX_CHARS} characters)` };
  }
  const code = engineerWording(para);
  if (code) return { ok: false, problem: `the "${OWNER_SUMMARY_LABEL}" paragraph uses engineer wording ("${code}"): no file names, paths, code words or table names` };
  const settled = settledFactRefusal([para]);
  if (settled) return { ok: false, problem: `the "${OWNER_SUMMARY_LABEL}" paragraph uses wording the owner has ruled out. ${settled.replace(/^This card uses wording the owner has ruled out\. /, "").replace(/ Rewrite it and raise the card again\.$/, "")}` };
  return { ok: true, summary: para };
}

// BOS-3491 (BOS-3489 proposal 2): the outcome-first-design skill puts an "Outcome check" block straight after the
// "For the owner:" paragraph, and its first line is "Outcome: When this works, the owner …". The plan doors refuse a
// plan with no such line. This catches a missing record only; whether the outcome is a good one is for plan review.
// It runs only when a plan is presented, so plans already stored on tickets or cards are never re-read or refused.

/** The skill whose block the Outcome line opens. */
export const OUTCOME_SKILL = "outcome-first-design";
/** The label the line starts with. */
export const OUTCOME_LABEL = "Outcome:";
/** The first two lines of the skill's Outcome check block, shown in the refusal so the planner can copy them. */
export const OUTCOME_BLOCK_FIRST_LINES = ["## Outcome check", "Outcome: When this works, the owner …"] as const;

// "Outcome: …", "**Outcome:** …", "- Outcome: …", "### Outcome: …". Not "Outcome check" (the block's heading) and not
// "Outcomes:", "Outcome-first", or "outcome" in the middle of a sentence. The text after the label is group 1.
const OUTCOME = /^[ \t]*(?:#{1,6}[ \t]*|[-*•][ \t]+)?(?:[*_]{1,2})?outcome[ \t]*(?:[*_]{1,2})?[ \t]*:[ \t]*(?:[*_]{1,2})?[ \t]*(.*)$/i;

/** The text of the plan's first "Outcome:" line; "" when the line is there but empty, null when there is none. */
export function outcomeLineOf(plan: string | null | undefined): string | null {
  for (const line of (plan ?? "").split(/\r?\n/)) {
    const m = OUTCOME.exec(line);
    if (m) return m[1]!.replace(/[*_]+$/, "").trim();
  }
  return null;
}

/**
 * What both plan-raise paths use: the summary to put on the card, or the refusal the agent reads. `again` says how
 * to present the plan once more ("call submit_plan again", "present the plan again with ExitPlanMode"). `missing`
 * says which part was wanting, so the plan door can record it in plain words.
 */
export function planSummaryCheck(plan: string | null | undefined, title: string | null | undefined, again: string): { ok: true; summary: string } | { ok: false; refusal: string; missing: "summary" | "outcome" } {
  const r = ownerSummaryOf(plan, title);
  if (!r.ok) return { ok: false, missing: "summary", refusal: `The plan can't go on a card yet: ${r.problem}. Start the plan with a paragraph that begins "${OWNER_SUMMARY_LABEL}" and says, in 1 to ${OWNER_SUMMARY_MAX_SENTENCES} plain sentences, what this change does for the owner and what they would notice. The owner reads it first, so no file names, code words or ticket jargon, and not the ticket's title. Then ${again}.` };
  const outcome = outcomeLineOf(plan);
  if (!outcome) {
    const problem = outcome === null ? `the plan has no line starting "${OUTCOME_LABEL}"` : `the "${OUTCOME_LABEL}" line is empty`;
    return { ok: false, missing: "outcome", refusal: `The plan can't go on a card yet: ${problem}. Follow the ${OUTCOME_SKILL} skill: straight after the "${OWNER_SUMMARY_LABEL}" paragraph, put its Outcome check block, which starts:\n${OUTCOME_BLOCK_FIRST_LINES.join("\n")}\nFor a change the owner does not see, one line is enough: "${OUTCOME_LABEL} no visible change", and name what gets easier. Then ${again}.` };
  }
  return { ok: true, summary: r.summary };
}
