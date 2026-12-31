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
/** BOS-4428: stated way through for a watch ticket or a one-line fix that has only one design. */
export const SINGLE_DESIGN_LABEL = "Single design:";
/** BOS-4428: reminder shown to whoever approves a plan (CEO, named approver, or owner). */
export const PLAN_OUTCOME_APPROVER_CHECK =
  "Check the Outcome line before approving: if it names a card, message, alert or manual button in place of the problem being gone, send the plan back with Keep planning.";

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

// BOS-4428: a plan on a plan-first ticket must compare at least two designs, unless it is a watch ticket,
// a one-line fix, or an internal refactor ("Outcome: no visible change").
const NO_VISIBLE_CHANGE = /^no\s+visible\s+change\b/i;
const SINGLE_DESIGN_LINE = /^[ \t]*(?:#{1,6}[ \t]*|[-*•][ \t]+)?(?:[*_]{1,2})?single\s+design(?:[*_]{1,2})?[ \t]*:[ \t]*(?:[*_]{1,2})?[ \t]*(.+)$/im;
const SINGLE_DESIGN_ALLOWED_REASON = /\b(?:watch(?:\s+ticket)?|one[- ]line|single[- ]line|no\s+(?:code|repo)\s+change)\b/i;
const WATCH_TICKET_TEXT = /\bwatch\s+ticket\b/i;
const ONE_LINE_FIX_TEXT = /\b(?:one|single)[- ]line\s+(?:fix|change|edit|patch)\b/i;
const ONE_LINE_HEADING = /^#{1,6}\s+.*\b(?:change|fix)\s*\(\s*(?:one|single)[- ]line\b/im;

const DESIGN_TABLE_HEADER = /\b(?:design|option|candidate|alternative|approach)s?\b/i;
const TABLE_SEP = /^\|?[\t ]*:?-{2,}:?[\t ]*(?:\|[\t ]*:?-{2,}:?[\t ]*)+\|?$/;
const LABELLED_CANDIDATE = /\b(design|option|candidate|alternative|approach)\s*\(?([A-Z]|[1-9])\)?(?=\s*[:—–(]|\s+\()/gi;
const COMPARISON_HEADING = /^#{1,6}\s+(?:.*\b(?:designs|options|candidates|alternatives|approaches|trade-?offs)\b|.*\btwo\s+(?:designs|options|candidates|alternatives|approaches)\b)/i;
const EVALUATION_WORD = /\b(?:chosen|rejected|selected|picked|instead|fail|pass)\b/i;
const REJECTED_ALT_PHRASE = /\b(?:rejected\s+(?:alternative|design|option|approach)|alternative\s+considered|considered\s+and\s+rejected|why\s+not\s+(?:design|option|approach)\b)\b/i;

function hasDesignComparisonTable(lines: string[]): boolean {
  for (let i = 0; i + 3 < lines.length; i++) {
    const header = lines[i]!.trim();
    const sep = lines[i + 1]!.trim();
    if (!header.includes("|") || !DESIGN_TABLE_HEADER.test(header) || !TABLE_SEP.test(sep)) continue;
    let rows = 0;
    for (let j = i + 2; j < lines.length; j++) {
      const row = lines[j]!.trim();
      if (!row.includes("|")) break;
      const cells = row.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      if (cells.some(Boolean)) rows++;
    }
    if (rows >= 2) return true;
  }
  return false;
}

function hasTwoLabelledCandidates(plan: string): boolean {
  const byKind = new Map<string, Set<string>>();
  for (const m of plan.matchAll(LABELLED_CANDIDATE)) {
    const kind = m[1]!.toLowerCase();
    const id = m[2]!.toLowerCase();
    const set = byKind.get(kind) ?? new Set<string>();
    set.add(id);
    byKind.set(kind, set);
    if (set.size >= 2) return true;
  }
  return false;
}

function hasComparisonHeadingItems(lines: string[]): boolean {
  for (let i = 0; i < lines.length; i++) {
    if (!COMPARISON_HEADING.test(lines[i]!.trim())) continue;
    let items = 0;
    let evaluated = false;
    for (let j = i + 1; j < lines.length; j++) {
      const raw = lines[j]!;
      if (/^#{1,6}\s/.test(raw.trim())) break;
      // Top-level numbered or bulleted items directly under the comparison heading.
      if (/^[ \t]{0,2}(?:\d+[.)]|[-*•])\s+\S/.test(raw)) {
        items++;
        if (EVALUATION_WORD.test(raw)) evaluated = true;
      } else if (EVALUATION_WORD.test(raw)) {
        evaluated = true;
      }
    }
    if (items >= 2 && evaluated) return true;
  }
  return false;
}

export type PlanDesignResult =
  | { ok: true; via: "compared" | "watch" | "one_line" | "no_visible_change" }
  | { ok: false };

/**
 * BOS-4428: whether a plan compares at least two designs, or uses a stated way through
 * (watch ticket, one-line fix, or "Outcome: no visible change").
 */
export function planDesignCheck(plan: string | null | undefined, opts?: { isWatch?: boolean }): PlanDesignResult {
  const text = plan ?? "";
  if (opts?.isWatch) return { ok: true, via: "watch" };
  const outcome = outcomeLineOf(text);
  if (outcome && NO_VISIBLE_CHANGE.test(outcome)) return { ok: true, via: "no_visible_change" };
  const single = SINGLE_DESIGN_LINE.exec(text);
  if (single && SINGLE_DESIGN_ALLOWED_REASON.test(single[1]!)) {
    return { ok: true, via: /\bwatch\b/i.test(single[1]!) ? "watch" : "one_line" };
  }
  if (WATCH_TICKET_TEXT.test(text)) return { ok: true, via: "watch" };
  if (ONE_LINE_FIX_TEXT.test(text) || ONE_LINE_HEADING.test(text)) return { ok: true, via: "one_line" };
  const lines = text.split(/\r?\n/);
  if (hasDesignComparisonTable(lines) || hasTwoLabelledCandidates(text) || hasComparisonHeadingItems(lines) || REJECTED_ALT_PHRASE.test(text)) {
    return { ok: true, via: "compared" };
  }
  return { ok: false };
}

// BOS-4428: flag an Outcome sentence that describes a report (a card, alert, warning, error message,
// or manual button to press) in place of the problem being gone.
const AUTOMATIC_FALLBACK = /\b(?:either\b[^.!?;]{0,90}\bautomatically\b[^.!?;]{0,40}\bor\b|\bautomatic\b[^.!?;]{0,60}\brecovery\b[^.!?;]{0,50},?\s*or\b)/i;
const NEGATED_REPORT = /\b(?:no|never|not|without|stops?\s+(?:receiving|getting|seeing|sending)|instead\s+of)\s+(?:a\s+|an\s+|any\s+|more\s+|false[- ]alarm\s+|stray\s+)?(?:["“][^"”]{1,80}["”]\s+)?(?:card|alert|warning|notice|message|email|error|line|banner)\b/i;
const CARD_AS_OUTCOME = /\b(?:(?:a|an|one)\s+(?:ceo|owner|decision|alert)\s+card|(?:raises?|sends?|gets?|receives?)\s+(?:a|an|one)\s+(?:ceo\s+|owner\s+|decision\s+|alert\s+)?card)\b/i;
const ALERT_OR_MESSAGE_AS_OUTCOME = /\b(?:sees?|gets?|receives?|shown|raises?|sends?)\b[^.!?;]{0,80}\b(?:(?:ceo|owner|decision|alert)\s+card|alert|warning|notice|error\s+message|banner)\b/i;
const QUOTED_FAILURE = /\b(?:sees?|shows?|displays?|gets?|reads?)\b[^.!?;]{0,80}["“]([^"”]{4,140})["”]/i;
const FAILURE_WORDS_IN_QUOTE = /\b(?:isn['’]t|is\s+not|aren['’]t|can['’]t|cannot|not\s+installed|not\s+counted|not\s+measurable|no\s+price|unknown|failed|error|missing|unavailable|broken|pick\s+[a-z0-9]|check\s+manually|add\s+it)\b/i;
const MANUAL_BUTTON_OUTCOME = /\b(?:button\s+to\s+(?:press|click)|presses?\s+(?:it|the\s+button)|clicks?\s+(?:it|the\s+button)\s+to|asks?\s+(?:the\s+owner|them)\s+to|tells?\s+(?:the\s+owner|them)\s+to)\b/i;

/**
 * BOS-4428: returns a plain-words warning when the Outcome line looks like a report (a card, alert,
 * error message, or manual button-press) in place of the problem being gone, or null when clean.
 */
export function outcomeReportWarning(outcome: string | null | undefined): string | null {
  const text = (outcome ?? "").trim();
  if (!text || NO_VISIBLE_CHANGE.test(text)) return null;
  const reasons: string[] = [];
  if (CARD_AS_OUTCOME.test(text)) reasons.push("it names a card as the outcome");
  const quoted = QUOTED_FAILURE.exec(text);
  if (quoted && FAILURE_WORDS_IN_QUOTE.test(quoted[1]!)) {
    const beforeQuote = text.slice(Math.max(0, quoted.index - 20), quoted.index + quoted[0].indexOf(quoted[1]!));
    if (!/\b(?:no|never|without)\s*["“]?$/i.test(beforeQuote.trim())) {
      reasons.push(`it has the owner see a failure message ("${quoted[1]!.slice(0, 80)}")`);
    }
  }
  if (MANUAL_BUTTON_OUTCOME.test(text)) {
    reasons.push("it leaves the owner pressing a button or acting by hand");
  }
  if (!reasons.length && ALERT_OR_MESSAGE_AS_OUTCOME.test(text) && !AUTOMATIC_FALLBACK.test(text) && !NEGATED_REPORT.test(text)) {
    reasons.push("it names a message, warning or alert as the outcome");
  }
  if (!reasons.length) return null;
  return `Check the Outcome line before approving: ${reasons.join(" and ")}. Does this remove the problem, or only report it?`;
}

/** The one-line Why for a plan card, from the same checks both plan-raise paths run (BOS-3855). */
export function planRecommendedWhy(opts: { missingWalkthrough?: boolean; outcomeWarning?: string | null }): string {
  if (opts.missingWalkthrough) return "the plan doesn't say how this works in real use (day 1, after updates, a week on)";
  if (opts.outcomeWarning) return "the plan covers what Boss Man checks for, but read the warning above first. It has not judged the plan itself.";
  return "Boss Man's plan checks found nothing missing. It has not judged the plan itself.";
}

/**
 * What both plan-raise paths use: the summary to put on the card, or the refusal the agent reads. `again` says how
 * to present the plan once more ("call submit_plan again", "present the plan again with ExitPlanMode"). `missing`
 * says which part was wanting, so the plan door can record it in plain words.
 */
export function planSummaryCheck(
  plan: string | null | undefined,
  title: string | null | undefined,
  again: string,
  opts?: { isWatch?: boolean },
): { ok: true; summary: string; outcome: string; outcomeWarning: string | null } | { ok: false; refusal: string; missing: "summary" | "outcome" | "designs" } {
  const r = ownerSummaryOf(plan, title);
  if (!r.ok) return { ok: false, missing: "summary", refusal: `The plan can't go on a card yet: ${r.problem}. Start the plan with a paragraph that begins "${OWNER_SUMMARY_LABEL}" and says, in 1 to ${OWNER_SUMMARY_MAX_SENTENCES} plain sentences, what this change does for the owner and what they would notice. The owner reads it first, so no file names, code words or ticket jargon, and not the ticket's title. Then ${again}.` };
  const outcome = outcomeLineOf(plan);
  if (!outcome) {
    const problem = outcome === null ? `the plan has no line starting "${OUTCOME_LABEL}"` : `the "${OUTCOME_LABEL}" line is empty`;
    return { ok: false, missing: "outcome", refusal: `The plan can't go on a card yet: ${problem}. Follow the ${OUTCOME_SKILL} skill: straight after the "${OWNER_SUMMARY_LABEL}" paragraph, put its Outcome check block, which starts:\n${OUTCOME_BLOCK_FIRST_LINES.join("\n")}\nFor a change the owner does not see, one line is enough: "${OUTCOME_LABEL} no visible change", and name what gets easier. Then ${again}.` };
  }
  const designs = planDesignCheck(plan, opts);
  if (!designs.ok) {
    return {
      ok: false,
      missing: "designs",
      refusal: `The plan can't go on a card yet: it compares fewer than two designs. Follow the ${OUTCOME_SKILL} skill: compare at least two candidate designs against the Outcome (for example, a table with a Design column and rows A and B, or labelled Design A and Design B). For a watch ticket or a one-line fix, add a line "${SINGLE_DESIGN_LABEL} watch ticket" or "${SINGLE_DESIGN_LABEL} one-line fix" (or use "${OUTCOME_LABEL} no visible change" for an internal refactor). Then ${again}.`,
    };
  }
  return { ok: true, summary: r.summary, outcome, outcomeWarning: outcomeReportWarning(outcome) };
}
