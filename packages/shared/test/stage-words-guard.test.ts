import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { STAGE_STATES } from "../src/stage-words.js";
import { SYSTEM_STATES } from "../src/board.js";
import { APPS, REPO, SCAN_TEST_MS, SHARED, sourcesUnder } from "./owner-text-scan.js";

// BOS-3711: the guard for the one stage-to-words function (packages/shared/src/stage-words.ts). Ten separate tables turned
// a stored state into the owner's words ("Review" here, "In review" there), so a ticket read differently on different
// screens. ticketStage()/stateWords() are now the one source, and this guard fails a branch that adds a new table or
// prints the raw stored state.
//
// What counts as a mapping outside stage-words.ts:
// 1. an object literal inside which two or more of the seven stored states are keys mapped to a quoted WORD, capitalised
//    or lowercase ({ review: "Review", … } or { review: "in review", blocked: "blocked", in_progress: "in progress" });
// 2. an object literal pair { key: "blocked", label: "Blocked" } / label "blocked" (the filter/chart list shape, also
//    `state`/`words`);
// 3. a raw ticket state shown with `.replace(/_/g, " ")` (which printed "review" instead of "In review").
// It deliberately does not flag colour/tone values ({ review: "purple" }), an import code map whose values equal their
// keys ({ backlog: "backlog" }), or a sentence (empty-column hints): those are not the owner's stage words.
// It reads object literals and { key, label } pairs; a ternary or switch statement mapping states to words is NOT caught.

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
/** state.replace(/_/g, " "): the raw stored state printed as words. */
const RAW_STATE_REPLACE = /\b(?:[A-Za-z_$][\w$]*\.)?(?:systemState|state)\s*\.replace\(\s*\/_\s*\/g\s*,\s*["'] ["']\s*\)/g;
/** The one raw-replace allowed: check job results, not the seven ticket states. */
const ALLOWED_RAW_REPLACE: Array<{ file: string; text: string; why: string }> = [
  { file: "web/src/check-words.ts", text: 'state.replace(/_/g, " ")', why: "check job results (queued, running, passed, failed), not ticket states (BOS-3648)" },
];
const isAllowedHit = (h: MapHit): boolean => ALLOWED_RAW_REPLACE.some((a) => a.file === h.file && h.text === a.text);

/** Blank out comments so a table in a comment is not read as code (same shape as owner-text-scan's codeOf). */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .split("\n")
    .map((line) => line.replace(/(^|[^:"'`])\/\/.*$/, (m, p: string) => p + " ".repeat(m.length - p.length)))
    .join("\n");
}

/**
 * Every mapping in a source string: brace-balanced object literals (so a multi-line table is one body) whose state keys
 * map to a capitalised quoted string, key/label list entries with a stored state, and raw state `.replace(/_/g, " ")`.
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
    expect(ALLOWED_RAW_REPLACE.filter((a) => !rawHits.some((h) => h.file === a.file && h.text === a.text))).toEqual([]);
    expect(
      hits.map(describeHit),
      "a stage-to-words mapping or raw state outside packages/shared/src/stage-words.ts. Read stateWords()/ticketStage() there for the owner's words instead",
    ).toEqual([]);
  }, SCAN_TEST_MS);
});
