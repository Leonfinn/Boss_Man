// Recommended setup (BOS-3265): the checklist an existing company gets in the Company group of Settings. Nothing here changes a
// company; these are the pure rules for what counts as "differs from the recommended setup", and the shapes the server
// and the screen share. The server applies each item only when the owner presses Apply.
import { AGENT_TEMPLATES, STARTER_TEMPLATE_LINES, type AgentTemplate } from "./agent-templates.js";

export type RecommendedKind = "purpose" | "team" | "lines" | "lessons" | "job" | "toggle" | "rule";

export type RecommendedItem = {
  /** Stable key the buttons send back: "team", "lines:<agent id>", "lessons:<project id>", "job:<key>", "toggle:<name>", "rule:<hash>". */
  key: string;
  kind: RecommendedKind;
  /** The row's heading, in plain words. */
  title: string;
  /** What pressing the button changes, in plain words. */
  what: string;
  /** The lines, roles or rules the change touches, shown under the row. */
  lines: string[];
  /** "todo": differs from the recommended setup; "applied": the owner pressed the button and can undo it. */
  status: "todo" | "applied";
  /** False while the button cannot work yet; `blockedBy` then says why in plain words. */
  canApply: boolean;
  blockedBy?: string;
  /** For the purpose row: the Settings anchor that picks one. */
  jumpTo?: string;
};

export type RecommendedSetup = { purpose: string | null; items: RecommendedItem[] };

const norm = (s: string) => s.trim().replace(/\s+/g, " ");

/**
 * The new lines of an agent's role template the agent does not have yet: the shared starter lines the template carries
 * (reviews first, prove the cause) and, when the company's code rules are on, the template's code lines. An agent's own
 * edits are never touched: only a line that is missing is offered, and it is added at the end (before a closing
 * "Hand off to:" line).
 */
export function missingTemplateLines(tpl: Pick<AgentTemplate, "instructions" | "codeLines">, current: string | null | undefined, codeRules: boolean): string[] {
  const have = new Set((current ?? "").split("\n").map(norm).filter(Boolean));
  const shared = tpl.instructions.split("\n").filter((l) => STARTER_TEMPLATE_LINES.includes(l));
  const wanted = [...shared, ...(codeRules ? (tpl.codeLines ?? []) : [])];
  const out: string[] = [];
  for (const l of wanted) if (!have.has(norm(l)) && !out.includes(l)) out.push(l);
  return out;
}

/** The instructions with the lines added at the end, before a closing "Hand off to:" line. */
export function withTemplateLines(current: string | null | undefined, lines: string[]): string {
  const rows = (current ?? "").replace(/\s+$/, "").split("\n");
  const last = rows.length && rows[rows.length - 1]!.startsWith("Hand off to:") ? rows.pop()! : null;
  return [...rows.filter((_, i, a) => !(a.length === 1 && a[0] === "")), ...lines, ...(last ? [last] : [])].join("\n");
}

/** The instructions with exactly these lines taken out again (the undo). Lines the agent has since changed are left alone. */
export function withoutTemplateLines(current: string | null | undefined, lines: string[]): string {
  const drop = new Set(lines.map(norm));
  return (current ?? "")
    .split("\n")
    .filter((l) => !drop.has(norm(l)))
    .join("\n");
}

export const templateById = (id: string | null | undefined) => (id ? AGENT_TEMPLATES.find((t) => t.id === id) : undefined);

const words = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9]{4,}/g) ?? []).map((w) => w.replace(/s$/, "")));

/**
 * The lines of the company's own standing rules that now say what a built-in guidance line already says: at least 5
 * distinctive words, and 70% of the shorter line's words found in the other. Returns each such line with the built-in
 * line it repeats. A line the owner wrote in their own words about something else is never matched.
 */
export function duplicateRuleLines(rulesText: string | null | undefined, builtIn: readonly string[]): Array<{ index: number; line: string; builtIn: string }> {
  const guidance = builtIn.map((b) => ({ b, w: words(b) })).filter((x) => x.w.size >= 5);
  const out: Array<{ index: number; line: string; builtIn: string }> = [];
  (rulesText ?? "").split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    const w = words(line);
    if (w.size < 5) return;
    for (const g of guidance) {
      let shared = 0;
      for (const x of w) if (g.w.has(x)) shared++;
      if (shared / Math.min(w.size, g.w.size) >= 0.7) {
        out.push({ index, line, builtIn: g.b });
        return;
      }
    }
  });
  return out;
}

const ruleLineWords = (line: string): string => norm(line);

/**
 * BOS-3864: the heading a "remove this rule" row reads, naming the rule line it removes, so four such rows are not
 * four identical "Remove a company rule…" headings. Long lines are cut so the heading stays one line's worth.
 */
export function duplicatedRuleTitle(line: string): string {
  const words = ruleLineWords(line).replace(/^-\s*/, "");
  const short = words.length > 90 ? `${words.slice(0, 87).replace(/\s+\S*$/, "")}…` : words;
  return `Remove the company rule “${short}”: built-in guidance now repeats it`;
}

/** A short stable key for a rule line (the row key), so the same line is the same row on every load. */
export function ruleKey(line: string): string {
  let h = 5381;
  for (const ch of norm(line)) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return `rule:${h.toString(36)}`;
}
