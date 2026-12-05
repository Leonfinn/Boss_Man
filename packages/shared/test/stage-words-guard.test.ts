import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { STAGE_STATES } from "../src/stage-words.js";
import { SYSTEM_STATES } from "../src/board.js";
import { APPS, REPO, SCAN_TEST_MS, SHARED, sourcesUnder } from "./owner-text-scan.js";

// BOS-3711: the guard for the one stage-to-words function (packages/shared/src/stage-words.ts). Ten separate tables turned
// a stored state into the owner's words ("Review" here, "In review" there), so a ticket read differently on different
// screens. ticketStage()/stateWords() are now the one source, and this guard fails a branch that adds a new table.
//
// What counts as a table: a JavaScript/TypeScript object literal inside which two or more of the seven stored states are
// keys mapped to a CAPITALISED quoted string — the shape of every owner-facing label table ({ review: "Review", … }). It
// deliberately does not flag a colour/tone map ({ review: "purple" }) or an import code map ({ backlog: "backlog" }):
// those are lowercase, and they are not the owner's stage words. A colour map of states is fine and stays as it is.

/** One state key mapped to a capitalised string inside an object literal. */
type MapHit = { file: string; line: number; keys: string[]; text: string };

const isStateKey = (k: string): boolean => (STAGE_STATES as readonly string[]).includes(k);
const KEY_VALUE = /(["']?)([A-Za-z_]+)\1\s*:\s*(["'`])([^"'`]*)\3/g;
const STAGE_WORD_CAP = /^[A-Z][A-Za-z ,'-]*$/;

/** Blank out comments so a table in a comment is not read as code (same shape as owner-text-scan's codeOf). */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .split("\n")
    .map((line) => line.replace(/(^|[^:"'`])\/\/.*$/, (m, p: string) => p + " ".repeat(m.length - p.length)))
    .join("\n");
}

/**
 * Every object literal in a source string (brace-balanced, so a multi-line table is one body), with the state keys it maps
 * to a capitalised quoted string. A body with two or more such keys is a stage-to-words table.
 */
export function stageMapHits(file: string, raw: string): MapHit[] {
  const source = stripComments(raw);
  const hits: MapHit[] = [];
  const lineAt = (at: number) => source.slice(0, at).split("\n").length;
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
        // A nested object repeats its outer body's keys; report each table once per file, line and key set.
        if (hits.some((h) => h.file === file && h.line === lineAt(first.at) && h.keys.join() === sorted.join())) continue;
        hits.push({ file, line: lineAt(first.at), keys: sorted, text: `{ ${sorted.join(", ")} }` });
      }
    }
  }
  return hits;
}

const describeHit = (h: MapHit) => `${h.file}:${h.line}: a state-to-words table ${h.text}`;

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

  it("does not catch one key, a colour map, an import code map, or a comment", () => {
    expect(stageMapHits("web/src/x.tsx", 'const T = { review: "Review" };')).toEqual([]);
    expect(stageMapHits("web/src/x.tsx", 'const TONE = { backlog: "grey", ready: "amber", review: "purple", done: "green" };')).toEqual([]);
    expect(stageMapHits("server/src/x.ts", 'const STATE = { backlog: "backlog", in_progress: "in_progress", done: "done" };')).toEqual([]);
    expect(stageMapHits("web/src/x.tsx", '// const L = { review: "Review", done: "Done" };\nconst a = 1;')).toEqual([]);
  });

  it("no other file holds a state-to-words table", () => {
    const hits = files().flatMap((f) => stageMapHits(f.file, f.source));
    expect(
      hits.map(describeHit),
      "a stage-to-words table outside packages/shared/src/stage-words.ts. Read stateWords()/ticketStage() there for the owner's words instead of adding a table",
    ).toEqual([]);
  }, SCAN_TEST_MS);
});
