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
// 1. an object literal inside which two or more of the seven stored states are keys mapped to a CAPITALISED quoted string
//    ({ review: "Review", … });
// 2. an object literal pair { key: "blocked", label: "Blocked" } (the filter/chart list shape, also `state`/`words`);
// 3. a raw ticket state shown with `.replace(/_/g, " ")` (which printed "review" instead of "In review").
// It deliberately does not flag a colour/tone map ({ review: "purple" }) or an import code map ({ backlog: "backlog" }):
// those are lowercase, and they are not the owner's stage words.

/** One mapping hit in a source file. */
type MapHit = { file: string; line: number; keys: string[]; text: string };

const isStateKey = (k: string): boolean => (STAGE_STATES as readonly string[]).includes(k);
const KEY_VALUE = /(["']?)([A-Za-z_]+)\1\s*:\s*(["'`])([^"'`]*)\3/g;
const STAGE_WORD_CAP = /^[A-Z][A-Za-z ,'-]*$/;
/** { key: "review", label: "Review" } / { state: "blocked", words: "Blocked" }: the Features and Dashboard list shape. */
const KEY_LABEL = /(["']?)(key|state)\1\s*:\s*(["'])([A-Za-z_]+)\3[\s\S]{0,120}?(["']?)(label|words)\5\s*:\s*(["'`])([^"'`]+)\7/g;
/** state.replace(/_/g, " "): the raw stored state printed as words. */
const RAW_STATE_REPLACE = /\b(?:[A-Za-z_$][\w$]*\.)?(?:systemState|state)\s*\.replace\(\s*\/_\s*\/g\s*,\s*["'] ["']\s*\)/g;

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
        if (isStateKey(key) && STAGE_WORD_CAP.test(value.trim())) {
          keys.add(key);
          found.push({ key, at: start + 1 + (m.index ?? 0) });
        }
      }
      if (keys.size >= 2) {
        const first = found.sort((a, b) => a.at - b.at)[0]!;
        const sorted = [...keys].sort();
        add(first.at, sorted, `{ ${sorted.join(", ")} }`);
      }
      // { key: "review", label: "Review" }: one entry per hit; the label must be a capitalised literal word.
      for (const m of body.matchAll(KEY_LABEL)) {
        const state = m[4]!;
        const label = m[8]!.trim();
        if (!isStateKey(state) || !STAGE_WORD_CAP.test(label)) continue;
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

  it("catches a key/label state list and a raw state.replace(/_/g, ' ')", () => {
    expect(stageMapHits("web/src/x.tsx", 'const F = [{ key: "blocked", label: "Blocked", match: () => true }, { key: "review", label: "Review" }];')).toHaveLength(2);
    expect(stageMapHits("web/src/x.tsx", 'const F = [{ key: "blocked", label: "Blocked" }];')).toHaveLength(1);
    expect(stageMapHits("server/src/x.ts", 'const row = { state: "review", words: "Review" };')).toHaveLength(1);
    expect(stageMapHits("web/src/x.tsx", 'const w = t.state.replace(/_/g, " ");')).toHaveLength(1);
    expect(stageMapHits("web/src/x.tsx", 'const w = systemState.replace(/_/g, " ");')).toHaveLength(1);
  });

  it("does not catch one key, a colour map, an import code map, a word from stateWords, or a comment", () => {
    expect(stageMapHits("web/src/x.tsx", 'const T = { review: "Review" };')).toEqual([]);
    expect(stageMapHits("web/src/x.tsx", 'const TONE = { backlog: "grey", ready: "amber", review: "purple", done: "green" };')).toEqual([]);
    expect(stageMapHits("server/src/x.ts", 'const STATE = { backlog: "backlog", in_progress: "in_progress", done: "done" };')).toEqual([]);
    expect(stageMapHits("web/src/x.tsx", 'const F = [{ key: "review", label: stateWords("review") }];')).toEqual([]);
    expect(stageMapHits("web/src/x.tsx", '// const L = { review: "Review", done: "Done" };\nconst a = 1;')).toEqual([]);
    expect(stageMapHits("web/src/x.tsx", '// const w = t.state.replace(/_/g, " ");\nconst a = 1;')).toEqual([]);
  });

  it("no other file holds a stage-to-words mapping or prints a raw state", () => {
    const hits = files().flatMap((f) => stageMapHits(f.file, f.source));
    expect(
      hits.map(describeHit),
      "a stage-to-words mapping or raw state outside packages/shared/src/stage-words.ts. Read stateWords()/ticketStage() there for the owner's words instead",
    ).toEqual([]);
  }, SCAN_TEST_MS);
});
