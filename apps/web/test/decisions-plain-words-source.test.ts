// BOS-3645 (plain-words sweep B16, E2): the owner-facing text of Decisions.tsx names no script path and no ticket number.
// The scan reads the page's own source with its comments taken out (a comment may name a ticket), so a new "scripts/..."
// or "BOS-123" in a sentence the owner reads fails here. (The rendered cards are checked in decisions-plain-words.test.tsx.)
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The source with its // and block comments removed; strings and template text are kept, as they are what the owner reads. */
function withoutComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const c = src[i]!;
    const next = src[i + 1];
    if (c === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "/" && next === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 2;
    } else if (c === '"' || c === "'" || c === "`") {
      // A quote opens a string; a plain quote ends at the next one or at the line's end (an apostrophe in JSX text opens nothing).
      let j = i + 1;
      while (j < src.length && src[j] !== c && (c === "`" || src[j] !== "\n")) j += src[j] === "\\" ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const source = withoutComments(readFileSync(new URL("../src/pages/Decisions.tsx", import.meta.url), "utf8"));

describe("Decisions.tsx owner-facing text (BOS-3645)", () => {
  it("has no script path and no ticket number in what it shows", () => {
    expect(source.match(/scripts\/[\w.-]+/g) ?? []).toEqual([]);
    expect(source.match(/\bBOS-\d+/g) ?? []).toEqual([]);
  });

  it("the scan itself catches both, and ignores a comment", () => {
    const sample = withoutComments('// BOS-1 in a comment\nconst a = "runs scripts/host-deployer.sh";\n/* scripts/x.sh */ const b = `waits for BOS-172`;');
    expect(sample.match(/scripts\/[\w.-]+/g)).toEqual(["scripts/host-deployer.sh"]);
    expect(sample.match(/\bBOS-\d+/g)).toEqual(["BOS-172"]);
  });
});
