// BOS-3642 (plain-words sweep BOS-3621, findings C1 to C6, C8, C9, C12, C13): the words the owner reads about a merge waiting in
// line say "a place in the merge line" and "background work", never "train", "seat" or "lane". This test reads the owner-facing
// strings of the files that build them and fails on those words. A name in code (waiting_for_seat, data-check-lane) has no
// space in it and is not a sentence, so it is left alone; comments are never read.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const FILES = [
  "../src/services/merge-queue.ts",
  "../src/services/ci-wait-restarts.ts",
  "../src/services/check-queue.ts",
  "../src/services/check-gate.ts",
  "../src/services/priority-watch.ts",
  "../../web/src/pages/MergeQueue.tsx",
];
const BANNED = /\b(?:train|seats?|seated|lanes?)\b/i;
const REGEX_AFTER = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "", "+", "-", "*", "%", "<", "~", "^"]);

/** Every string literal and template text of a TS/TSX source, comments and regular expressions skipped; `${}` parts are read as code. */
export function stringTexts(src: string): string[] {
  const out: string[] = [];
  let i = 0;
  const code = (stopAtBrace: boolean): void => {
    let depth = 0;
    let prev = "";
    while (i < src.length) {
      const ch = src[i]!;
      const two = src.slice(i, i + 2);
      if (two === "//") { while (i < src.length && src[i] !== "\n") i++; continue; }
      if (two === "/*") { const end = src.indexOf("*/", i + 2); i = end < 0 ? src.length : end + 2; continue; }
      if (ch === "'" || ch === '"') {
        let s = "";
        i++;
        while (i < src.length && src[i] !== ch && src[i] !== "\n") { if (src[i] === "\\") i++; s += src[i] ?? ""; i++; }
        i++;
        out.push(s);
        prev = ch;
        continue;
      }
      if (ch === "`") {
        i++;
        let s = "";
        while (i < src.length && src[i] !== "`") {
          if (src[i] === "\\") { s += src[i + 1] ?? ""; i += 2; continue; }
          if (src[i] === "$" && src[i + 1] === "{") { out.push(s); s = ""; i += 2; code(true); continue; }
          s += src[i]; i++;
        }
        i++;
        out.push(s);
        prev = "`";
        continue;
      }
      if (ch === "/" && REGEX_AFTER.has(prev)) {
        i++;
        let inClass = false;
        while (i < src.length && (src[i] !== "/" || inClass) && src[i] !== "\n") {
          if (src[i] === "\\") i++;
          else if (src[i] === "[") inClass = true;
          else if (src[i] === "]") inClass = false;
          i++;
        }
        i++;
        prev = "/";
        continue;
      }
      if (ch === "{") depth++;
      if (ch === "}") { if (stopAtBrace && depth === 0) { i++; return; } depth--; }
      if (!/\s/.test(ch)) prev = ch;
      i++;
    }
  };
  code(false);
  return out;
}

/** The text between tags in JSX (`<b>text</b>`), found on the source with strings and comments taken out. */
export function jsxTexts(src: string): string[] {
  const blanked = src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, " ").replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, '""');
  return [...blanked.matchAll(/>([^<>{}=;]*[A-Za-z][^<>{}=;]*)</g)].map((m) => m[1]!);
}

describe("merge line plain words: the files that word a waiting merge (BOS-3642)", () => {
  it("the reader skips comments and regular expressions and reads template text and the parts inside ${}", () => {
    const src = [
      "// a seat in a comment",
      "/* a train in a block comment */",
      "const re = /^it's a lane/;",
      'const a = "waiting for a seat";',
      "const b = `x ${cond ? \"in a train\" : `deep lane ${n}`} y seat`;",
    ].join("\n");
    expect(stringTexts(src)).toEqual(["waiting for a seat", "x ", "in a train", "deep lane ", "", " y seat"]);
  });

  for (const file of FILES) {
    it(`${file.replace(/^(\.\.\/)+/, "")} says none of "train", "seat" or "lane" in a sentence the owner can read`, () => {
      const src = readFileSync(join(here, file), "utf8");
      const texts = [...stringTexts(src), ...(file.endsWith(".tsx") ? jsxTexts(src) : [])].filter((s) => /\s/.test(s.trim())); // a code such as "train" (a hold name) or "seat_free" has no space in it
      expect(texts.filter((s) => BANNED.test(s))).toEqual([]);
    });
  }
});
