import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DURATION_WATCH_NOT_OBSERVED, EVENT_WATCH_NOT_OBSERVED } from "../src/go-live.js";
import { readVerdicts, unreportedAfterMerge } from "../src/acceptance.js";

// BOS-3653: the result line Boss Man writes on a duration watch that ended with nothing reported carries no typed
// ticket or decision number (they point at nothing on anyone else's Boss Man).
const INTERNAL_NUMBER = /\b(?:BOS|DR)-\d+/;
const OLD_LINE = "nothing reported by the end of the watch and covered by the merged tests (DR-080)";

describe("the duration-watch result line (BOS-3653)", () => {
  it("reads in plain words with no number", () => {
    expect(DURATION_WATCH_NOT_OBSERVED).toBe("nothing reported by the end of the watch and covered by the merged tests");
  });

  it("no result-line string in go-live.ts has BOS- or DR- followed by digits typed in", () => {
    // Comments may name tickets; strings Boss Man writes onto a ticket may not.
    const code = readFileSync(new URL("../src/go-live.ts", import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .map((l) => l.replace(/^\s*\/\/.*$/, ""))
      .join("\n");
    const hits = code.split("\n").filter((l) => INTERNAL_NUMBER.test(l));
    expect(hits).toEqual([]);
    for (const line of [DURATION_WATCH_NOT_OBSERVED, EVENT_WATCH_NOT_OBSERVED]) expect(line).not.toMatch(INTERNAL_NUMBER);
  });

  it("a closed ticket carrying the old line, or the new one, still counts as reported", () => {
    const criteria = [{ text: "Over 3 days live the health check stays green", after: "merge" as const }];
    for (const line of [OLD_LINE, DURATION_WATCH_NOT_OBSERVED]) {
      // Results are read by their number, never by the words they carry.
      expect(readVerdicts(criteria, `1 pass: ${line}`).map((r) => r.verdict)).toEqual(["pass"]);
      expect(unreportedAfterMerge(criteria, `1 pass: ${line}`)).toEqual([]);
    }
  });
});
