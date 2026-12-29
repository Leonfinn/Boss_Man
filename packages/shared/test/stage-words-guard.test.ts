import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { STAGE_STATES } from "../src/stage-words.js";
import { SYSTEM_STATES } from "../src/board.js";
import { APPS, REPO, SCAN_TEST_MS, SHARED, sourcesUnder } from "./owner-text-scan.js";

// BOS-3711: the guard for the one stage-to-words function (packages/shared/src/stage-words.ts). It scans apps/web/src,
// apps/server/src and packages/shared/src at test time. Ten separate tables turned a stored state into the owner's words
// ("Review" here, "In review" there), so a ticket read differently on different screens. ticketStage()/stateWords() are
// now the one source, and this guard fails a branch that adds a new table or prints the raw stored state.
//
// What counts as a mapping outside stage-words.ts:
// 1. an object literal inside which two or more of the seven stored states are keys mapped to a quoted WORD, capitalised
//    or lowercase ({ review: "Review", … } or { review: "in review", blocked: "blocked", in_progress: "in progress" });
// 2. an object literal pair { key: "blocked", label: "Blocked" } / label "blocked" (the filter/chart list shape, also
//    `state`/`words`);
// 3. a ternary chain that turns stored-state comparisons into stage words (state === "review" ? "in review" : …), on
//    one line or split over several;
// 4. a switch whose state cases return stage words (case "review": return "Review";), whatever the switch subject is
//    called;
// 5. a raw ticket state shown with `.replace` or `.replaceAll` of "_" with " " (regex or string form).
// It deliberately does not flag colour/tone values ({ review: "purple" }), an import code map whose values equal their
// keys ({ backlog: "backlog" }), or a sentence (empty-column hints): those are not the owner's stage words. A branch
// that calls stateWords()/boardLane()/ticketStage() is using the shared function, not a new mapping.
// Separate if-returns (`if (state === "review") return "Review"`) and `new Map([["review", "Review"], …])` are not
// covered.

/** One mapping hit in a source file. */
type MapHit = { file: string; line: number; keys: string[]; text: string };

const isStateKey = (k: string): boolean => (STAGE_STATES as readonly string[]).includes(k);
const KEY_VALUE = /(["']?)([A-Za-z_]+)\1\s*:\s*(["'`])([^"'`]*)\3/g;
/** A word-like stage value, capitalised or lowercase ("In review", "in review"), not a sentence or identifier. */
const STAGE_WORD = /^[A-Za-z][A-Za-z ,'-]*$/;
/** Tone/colour values are not stage words, so a colour map stays allowed. */
const COLOUR = new Set([
  "grey", "gray", "amber", "blue", "red", "purple", "green", "teal", "orange", "yellow", "pink",
  "white", "black", "slate", "zinc", "neutral", "rose", "cyan", "indigo", "violet",
]);
/** Is the quoted value wording rather than a colour, an empty string, or an import code equal to its own key? */
function isStageWording(key: string, value: string, excludeEqualKey: boolean): boolean {
  const v = value.trim();
  if (!STAGE_WORD.test(v)) return false;
  if (excludeEqualKey && v === key) return false;
  if (!v.includes(" ") && COLOUR.has(v.toLowerCase())) return false;
  return true;
}
/** { key: "review", label: "Review" } / { state: "blocked", words: "Blocked" }: the Features and Dashboard list shape. */
const KEY_LABEL = /(["']?)(key|state)\1\s*:\s*(["'])([A-Za-z_]+)\3[\s\S]{0,120}?(["']?)(label|words)\5\s*:\s*(["'`])([^"'`]+)\7/g;
/** state.replace(/_/g, " ") / state.replaceAll("_", " "): the raw stored state printed as words. */
const RAW_STATE_REPLACE = /\b(?:[A-Za-z_$][\w$]*\.)?(?:systemState|state)\s*\.(?:replace|replaceAll)\(\s*(?:\/_\s*\/g|["']_["'])\s*,\s*["'] ["']\s*\)/g;
/** The few allowed exceptions, each with why it is not a new stage-words table. */
const ALLOWED_STAGE_HITS: Array<{ file: string; text: string; why: string }> = [
  { file: "web/src/check-words.ts", text: 'state.replace(/_/g, " ")', why: "check job results (queued, running, passed, failed), not ticket states (BOS-3648)" },
  {
    file: "server/src/services/merge-queue.ts",
    text: "ternary (backlog, blocked, ready)",
    why: 'stalled-fix reason: a Ready or Backlog fix reads "not started" here (nobody is working on it), a separate phrase from the owner stage word (BOS-3711)',
  },
];
const isAllowedHit = (h: MapHit): boolean => ALLOWED_STAGE_HITS.some((a) => a.file === h.file && h.text === a.text);

/** A branch that calls the shared stage function is not a new mapping. */
const SHARED_CALL = /\b(?:stateWords|reviewStageWords|boardLane|ticketStage)\s*\(/;

/** A stage word in lowercase (or a short phrase naming one), mapped back to the stored state it stands for. */
const WORD_STATE: ReadonlyArray<readonly [string, string]> = [
  ["backlog", "backlog"],
  ["not started", "backlog"],
  ["ready", "ready"],
  ["in progress", "in_progress"],
  ["blocked", "blocked"],
  ["watching", "watching"],
  ["in review", "review"],
  ["review", "review"],
  ["done", "done"],
  ["cancelled", "cancelled"],
];
function stateForWord(raw: string): string | null {
  const v = raw.trim();
  if (!v || !STAGE_WORD.test(v)) return null;
  const w = v.toLowerCase().replace(/[.!?,;:]+$/g, "").trim();
  if (!w) return null;
  if (!w.includes(" ") && COLOUR.has(w)) return null;
  const exact = WORD_STATE.find(([k]) => k === w);
  if (exact) return exact[1];
  if (!w.includes(" ")) return null;
  for (const [k, state] of WORD_STATE) {
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[^a-z])${escaped}([^a-z]|$)`).test(w)) return state;
  }
  return null;
}

/** A glib word from one branch expression: string/template literal (not a shared-function call), else null. */
function branchWord(expr: string): string | null {
  let e = expr.trim();
  if (SHARED_CALL.test(e)) return null;
  while (e.startsWith("(") && e.endsWith(")")) e = e.slice(1, -1).trim();
  const str = e.match(/^(["'])([^"'`]*)\1$/s);
  if (str) return str[2]!;
  const tpl = e.match(/^`([^`]*)`$/s);
  if (tpl) {
    const body = tpl[1]!;
    return body.includes("${") ? body.slice(0, body.indexOf("${")) : body;
  }
  return null;
}

/** State comparisons in a condition, e.g. `t.state === "review" || s === "blocked"`. */
function stateKeysIn(condition: string): string[] {
  const keys: string[] = [];
  const fwd = /(?:[A-Za-z_$][\w$]*\.)?[A-Za-z_$][\w$]*\s*(?:===|!==|==|!=)\s*(["'])([A-Za-z_]+)\1/g;
  const rev = /(["'])([A-Za-z_]+)\1\s*(?:===|!==|==|!=)\s*(?:[A-Za-z_$][\w$]*\.)?[A-Za-z_$][\w$]*/g;
  for (const m of condition.matchAll(fwd)) if (isStateKey(m[2]!)) keys.push(m[2]!);
  for (const m of condition.matchAll(rev)) if (isStateKey(m[2]!)) keys.push(m[2]!);
  return keys;
}

/** Skip a quoted literal or template starting at `i`, returning the index after its closing quote. */
function skipLiteral(source: string, i: number): number {
  const q = source[i]!;
  let j = i + 1;
  while (j < source.length) {
    const ch = source[j]!;
    if (ch === "\\") {
      j += 2;
      continue;
    }
    if (ch === q) return j + 1;
    // A template's ${…} expression may contain any brackets and nested templates; skip it as part of the literal.
    if (q === "`" && ch === "$" && source[j + 1] === "{") {
      let depth = 1;
      j += 2;
      while (j < source.length && depth > 0) {
        const c = source[j]!;
        if (c === "'" || c === '"' || c === "`") {
          j = skipLiteral(source, j);
          continue;
        }
        if (c === "{") depth++;
        else if (c === "}") depth--;
        j++;
      }
      continue;
    }
    j++;
  }
  return j;
}

/** The literal words in a switch clause, after removing stateWords()/boardLane()/ticketStage() calls. */
function clauseWords(text: string): string[] {
  const cleaned = text.replace(/\b(?:stateWords|reviewStageWords|boardLane|ticketStage)\s*\([^)]*\)/g, " ");
  const words: string[] = [];
  for (const m of cleaned.matchAll(/(["'`])([^"'`]*)\1/g)) {
    const raw = m[2]!;
    const head = raw.includes("${") ? raw.slice(0, raw.indexOf("${")) : raw;
    if (head.trim()) words.push(head);
  }
  return words;
}

/** Blank out comments so a table in a comment is not read as code (same shape as owner-text-scan's codeOf). */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .split("\n")
    .map((line) => line.replace(/(^|[^:"'`])\/\/.*$/, (m, p: string) => p + " ".repeat(m.length - p.length)))
    .join("\n");
}

/** The index of the closing brace matching the `{` at `open`, skipping literals and comments. */
function closingBrace(source: string, open: number): number {
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipLiteral(source, i) - 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i);
      i = nl === -1 ? source.length : nl;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 1;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return i;
  }
  return source.length;
}

type ChainRead = { keys: string[]; words: string[]; start: number; qs: number[] };

/**
 * Read one ternary chain at `q` (the `?`), following a nested ternary in its alternate when that is another state
 * comparison, and return the state keys compared and the literal words its branches yield.
 */
function readTernary(source: string, q: number): ChainRead | null {
  const floor = Math.max(0, q - 800);
  let boundary = floor;
  for (let i = q - 1; i >= floor; i--) {
    if (source[i] === ";" || source[i] === "{" || source[i] === "}") {
      boundary = i + 1;
      break;
    }
  }
  const keys = stateKeysIn(source.slice(boundary, q));
  if (!keys.length) return null;
  // Find the `:` matching this `?`, accounting for brackets, literals and a nested ternary in the consequent.
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let nested = 0;
  let i = q + 1;
  let colon = -1;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i = skipLiteral(source, i);
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      const nl = source.indexOf("\n", i);
      i = nl === -1 ? source.length : nl;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === "?") {
      if (source[i + 1] !== "?" && source[i + 1] !== "." && source[i - 1] !== "?") nested++;
    } else if (ch === ":") {
      if (paren === 0 && bracket === 0 && brace === 0) {
        if (nested === 0) {
          colon = i;
          break;
        }
        nested--;
      }
    } else if (ch === "(") paren++;
    else if (ch === ")") {
      if (paren > 0) paren--;
      else if (bracket === 0 && brace === 0) break;
    } else if (ch === "[") bracket++;
    else if (ch === "]") {
      if (bracket > 0) bracket--;
      else if (paren === 0 && brace === 0) break;
    } else if (ch === "{") brace++;
    else if (ch === "}") {
      if (brace > 0) brace--;
      else if (paren === 0 && bracket === 0) break;
    }
    i++;
  }
  if (colon === -1) return null;
  const words: string[] = [];
  const cw = branchWord(source.slice(q + 1, colon));
  if (cw) words.push(cw);
  // Read the alternate expression up to its end; a nested state ternary continues the chain.
  const altStart = colon + 1;
  let altEnd = source.length;
  let altQ = -1;
  {
    let p = 0;
    let b = 0;
    let c = 0;
    let k = altStart;
    while (k < source.length) {
      const ch = source[k]!;
      if (ch === "'" || ch === '"' || ch === "`") {
        k = skipLiteral(source, k);
        continue;
      }
      if (ch === "/" && source[k + 1] === "/") {
        const nl = source.indexOf("\n", k);
        k = nl === -1 ? source.length : nl;
        continue;
      }
      if (ch === "/" && source[k + 1] === "*") {
        const end = source.indexOf("*/", k + 2);
        k = end === -1 ? source.length : end + 2;
        continue;
      }
      if (ch === "(") p++;
      else if (ch === ")") {
        if (p > 0) p--;
        else if (b === 0 && c === 0) {
          altEnd = k;
          break;
        }
      } else if (ch === "[") b++;
      else if (ch === "]") {
        if (b > 0) b--;
        else if (p === 0 && c === 0) {
          altEnd = k;
          break;
        }
      } else if (ch === "{") c++;
      else if (ch === "}") {
        if (c > 0) c--;
        else if (p === 0 && b === 0) {
          altEnd = k;
          break;
        }
      } else if (ch === ";" || ch === ",") {
        if (p === 0 && b === 0 && c === 0) {
          altEnd = k;
          break;
        }
      } else if (ch === "?" && p === 0 && b === 0 && c === 0 && source[k + 1] !== "?" && source[k + 1] !== "." && source[k - 1] !== "?") {
        altQ = k;
        break;
      }
      k++;
    }
  }
  if (altQ !== -1 && stateKeysIn(source.slice(altStart, altQ)).length) {
    const next = readTernary(source, altQ);
    if (next) {
      keys.push(...next.keys);
      words.push(...next.words);
      return { keys, words, start: boundary, qs: [q, ...next.qs] };
    }
  }
  const aw = branchWord(source.slice(altStart, altEnd));
  if (aw) words.push(aw);
  return { keys, words, start: boundary, qs: [q] };
}

/** Ternary chains whose comparisons and branch words name two or more stored states, e.g. review -> "in review". */
function ternaryHits(file: string, source: string, add: (at: number, keys: string[], text: string) => void): void {
  const consumed = new Set<number>();
  for (let i = 0; i < source.length; i++) {
    if (source[i] !== "?" || consumed.has(i)) continue;
    if (source[i + 1] === "?" || source[i + 1] === "." || source[i - 1] === "?") continue;
    const read = readTernary(source, i);
    if (!read) continue;
    for (const q of read.qs) consumed.add(q);
    const literalStates = read.words.map(stateForWord).filter((s): s is string => s !== null);
    const states = new Set([...read.keys, ...literalStates].filter(isStateKey));
    if (states.size < 2 || literalStates.length === 0) continue;
    const sorted = [...states].sort();
    add(read.start + source.slice(read.start, i).search(/\S/), sorted, `ternary (${sorted.join(", ")})`);
  }
}

/** Switches whose state cases return stage words, e.g. case "review": return "Review". */
function switchHits(file: string, source: string, add: (at: number, keys: string[], text: string) => void): void {
  for (const m of source.matchAll(/\bswitch\s*\(([\s\S]*?)\)\s*\{/g)) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const end = closingBrace(source, open);
    const body = source.slice(open + 1, end);
    const cases = [...body.matchAll(/\bcase\s+(["'])([A-Za-z_]+)\1\s*:/g)];
    const keys = new Set<string>();
    let wordCases = 0;
    cases.forEach((c, idx) => {
      const key = c[2]!;
      if (!isStateKey(key)) return;
      keys.add(key);
      const clauseStart = (c.index ?? 0) + c[0].length;
      const clauseEnd = idx + 1 < cases.length ? cases[idx + 1]!.index ?? body.length : body.length;
      const words = clauseWords(body.slice(clauseStart, clauseEnd)).map(stateForWord).filter((s): s is string => s !== null);
      if (words.length) wordCases++;
    });
    if (keys.size >= 2 && wordCases >= 1) {
      const sorted = [...keys].sort();
      add(m.index ?? 0, sorted, `switch (${sorted.join(", ")})`);
    }
  }
}

/**
 * Every mapping in a source string: brace-balanced object literals (so a multi-line table is one body) whose state keys
 * map to a capitalised quoted string, key/label list entries with a stored state, ternary chains and switch cases that
 * turn states into stage words, and raw state `.replace(/_/g, " ")` / `.replace("_", " ")`.
 */
export function stageMapHits(file: string, raw: string): MapHit[] {
  const source = stripComments(raw);
  const hits: MapHit[] = [];
  const lineAt = (at: number) => source.slice(0, at).split("\n").length;
  const add = (at: number, keys: string[], text: string) => {
    const line = lineAt(at);
    const sorted = [...new Set(keys)].sort();
    if (hits.some((h) => h.file === file && h.line === line && h.text === text)) return;
    hits.push({ file, line, keys: sorted, text });
  };
  const open: number[] = [];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === "{") open.push(i);
    else if (ch === "}" && open.length) {
      const start = open.pop()!;
      const body = source.slice(start + 1, i);
      const keys = new Set<string>();
      const found: Array<{ key: string; at: number }> = [];
      for (const m of body.matchAll(KEY_VALUE)) {
        const key = m[2]!;
        const value = m[4]!;
        if (isStateKey(key) && isStageWording(key, value, true)) {
          keys.add(key);
          found.push({ key, at: start + 1 + (m.index ?? 0) });
        }
      }
      if (keys.size >= 2) {
        const first = found.sort((a, b) => a.at - b.at)[0]!;
        const sorted = [...keys].sort();
        add(first.at, sorted, `{ ${sorted.join(", ")} }`);
      }
      // { key: "review", label: "Review" }: one entry per hit; the label must be a literal word.
      for (const m of body.matchAll(KEY_LABEL)) {
        const state = m[4]!;
        const label = m[8]!.trim();
        if (!isStateKey(state) || !isStageWording(state, label, false)) continue;
        add(start + 1 + (m.index ?? 0), [state], `{ ${m[2]}: "${state}", ${m[6]}: "${label}" }`);
      }
    }
  }
  ternaryHits(file, source, add);
  switchHits(file, source, add);
  for (const m of source.matchAll(RAW_STATE_REPLACE)) {
    add(m.index ?? 0, [], `state.replace(/_/g, " ")`);
  }
  return hits;
}

const describeHit = (h: MapHit) => `${h.file}:${h.line}: ${h.text}`;

/** The scanned sources: the web app, the server and shared, minus the one function that is allowed to hold the words. */
const files = () =>
  [
    ...sourcesUnder(join(APPS, "web/src"), APPS),
    ...sourcesUnder(join(APPS, "server/src"), APPS),
    ...sourcesUnder(SHARED, join(REPO, "packages")),
  ].filter((f) => f.file !== "shared/src/stage-words.ts");

describe("one stage-to-words function, guarded (BOS-3711)", () => {
  it("STAGE_STATES is the seven board states, so the guard watches the real list", () => {
    expect([...STAGE_STATES]).toEqual([...SYSTEM_STATES]);
  });

  it("catches a new capitalised state table, multi-line or inline", () => {
    expect(stageMapHits("web/src/x.tsx", 'const L = { backlog: "Backlog", review: "Review", done: "Done" };')).toHaveLength(1);
    const multi = `const L = {\n  backlog: "Backlog",\n  review: "Review",\n  done: "Done",\n};`;
    expect(stageMapHits("web/src/x.tsx", multi)).toHaveLength(1);
    expect(stageMapHits("server/src/x.ts", 'const l = ({ ready: "Ready", review: "In review" })[state];')).toHaveLength(1);
  });

  it("catches a new lowercase state table, multi-line or inline, and a lowercase key/label pair", () => {
    expect(stageMapHits("web/src/x.tsx", 'const L = { review: "in review", blocked: "blocked", in_progress: "in progress" };')).toHaveLength(1);
    const multi = `const L = {\n  backlog: "not started",\n  review: "in review",\n  done: "done",\n};`;
    expect(stageMapHits("web/src/x.tsx", multi)).toHaveLength(1);
    expect(stageMapHits("web/src/x.tsx", 'const F = [{ key: "blocked", label: "blocked" }];')).toHaveLength(1);
  });

  it("catches a key/label state list and a raw state.replace(/_/g, ' ')", () => {
    expect(stageMapHits("web/src/x.tsx", 'const F = [{ key: "blocked", label: "Blocked", match: () => true }, { key: "review", label: "Review" }];')).toHaveLength(2);
    expect(stageMapHits("web/src/x.tsx", 'const F = [{ key: "blocked", label: "Blocked" }];')).toHaveLength(1);
    expect(stageMapHits("server/src/x.ts", 'const row = { state: "review", words: "Review" };')).toHaveLength(1);
    expect(stageMapHits("web/src/x.tsx", 'const w = t.state.replace(/_/g, " ");')).toHaveLength(1);
    expect(stageMapHits("web/src/x.tsx", 'const w = systemState.replace(/_/g, " ");')).toHaveLength(1);
  });

  it("catches state-to-words ternaries, chained, split over lines, or with one comparison and two stage words", () => {
    expect(stageMapHits("web/src/x.tsx", 'const w = o.state === "review" ? "in review" : o.state === "blocked" ? "blocked" : "in progress";')).toHaveLength(1);
    expect(stageMapHits("server/src/x.ts", 'const w = t.state === "done" ? "Done" : t.state === "watching" ? "Watching" : null;')).toHaveLength(1);
    expect(stageMapHits("server/src/x.ts", 'const w = busy.systemState === "review" ? "in review" : "in progress";')).toHaveLength(1);
    expect(stageMapHits("web/src/x.tsx", 'const w = s === "backlog" ? "Backlog" : s === "ready" ? "Ready" : "Blocked";')).toHaveLength(1);
    const multiStart = `const w =
  t.state === "review"
    ? "In review"
    : t.state === "blocked"
      ? "Blocked"
      : "In progress";`;
    expect(stageMapHits("server/src/x.ts", multiStart)).toHaveLength(1);
    const multiEnd = `const w = t.state === "review" ?
  "In review" :
  t.state === "blocked" ?
    "Blocked" :
    "In progress";`;
    expect(stageMapHits("server/src/x.ts", multiEnd)).toHaveLength(1);
  });

  it("catches a state switch whatever its subject is called, and replace or replaceAll of a state", () => {
    const sw = `switch (t.state) {
  case "review":
    return "Review";
  case "blocked":
    return "Blocked";
  default:
    return t.state;
}`;
    expect(stageMapHits("server/src/x.ts", sw)).toHaveLength(1);
    const swAny = `switch (kind) {
  case "review":
    return "Review";
  case "blocked":
    return "Blocked";
}`;
    expect(stageMapHits("server/src/x.ts", swAny)).toHaveLength(1);
    expect(stageMapHits("server/src/x.ts", swAny.replace("kind", "stateOf(t)"))).toHaveLength(1);
    expect(stageMapHits("server/src/x.ts", 'const w = t.state.replace("_", " ");')).toHaveLength(1);
    expect(stageMapHits("web/src/x.tsx", 'const w = systemState.replace("_", " ");')).toHaveLength(1);
    expect(stageMapHits("server/src/x.ts", 'const w = t.state.replaceAll("_", " ");')).toHaveLength(1);
    expect(stageMapHits("web/src/x.tsx", 'const w = systemState.replaceAll(/_/g, " ");')).toHaveLength(1);
  });

  it("does not catch a ternary or switch that uses stateWords, colours, or non-stage labels", () => {
    expect(stageMapHits("server/src/x.ts", 'const w = t.state === "review" ? stateWords("review") : t.state === "blocked" ? stateWords("blocked") : "Silent";')).toEqual([]);
    expect(stageMapHits("web/src/x.tsx", 'const w = t.systemState === "review" ? "Written by" : "Assigned to";')).toEqual([]);
    expect(stageMapHits("web/src/x.tsx", 'const tone = state === "done" ? "green" : state === "blocked" ? "amber" : "";')).toEqual([]);
    const sw = `switch (t.state) {
  case "review":
    return reviewStageWords("review");
  case "blocked":
    return stateWords("blocked").toLowerCase();
}`;
    expect(stageMapHits("server/src/x.ts", sw)).toEqual([]);
  });

  it("does not catch one key, a colour map, an import code map, a word from stateWords, a sentence, or a comment", () => {
    expect(stageMapHits("web/src/x.tsx", 'const T = { review: "Review" };')).toEqual([]);
    expect(stageMapHits("web/src/x.tsx", 'const TONE = { backlog: "grey", ready: "amber", review: "purple", done: "green" };')).toEqual([]);
    expect(stageMapHits("web/src/x.tsx", 'const TONE = { backlog: "", ready: "amber", review: "purple" };')).toEqual([]);
    expect(stageMapHits("server/src/x.ts", 'const STATE = { backlog: "backlog", in_progress: "in_progress", done: "done" };')).toEqual([]);
    expect(stageMapHits("web/src/x.tsx", 'const HINT = { backlog: "Nothing waiting. Add a task to start.", done: "Nothing finished yet." };')).toEqual([]);
    expect(stageMapHits("web/src/x.tsx", 'const F = [{ key: "review", label: stateWords("review") }];')).toEqual([]);
    expect(stageMapHits("web/src/x.tsx", '// const L = { review: "Review", done: "Done" };\nconst a = 1;')).toEqual([]);
    expect(stageMapHits("web/src/x.tsx", '// const w = t.state.replace(/_/g, " ");\nconst a = 1;')).toEqual([]);
  });

  it("no other file holds a stage-to-words mapping or prints a raw state", () => {
    const rawHits = files().flatMap((f) => stageMapHits(f.file, f.source));
    const hits = rawHits.filter((h) => !isAllowedHit(h));
    // An allowed entry that no longer matches anything is stale and must be removed.
    expect(ALLOWED_STAGE_HITS.filter((a) => !rawHits.some((h) => h.file === a.file && h.text === a.text))).toEqual([]);
    expect(
      hits.map(describeHit),
      "a stage-to-words mapping or raw state outside packages/shared/src/stage-words.ts. Read stateWords()/ticketStage() there for the owner's words instead",
    ).toEqual([]);
  }, SCAN_TEST_MS);
});
