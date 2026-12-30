// BOS-2709: the owner terms list, the glossary that must carry it, and the "New words:" line.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { authorNewWordsRefusal, branchOwnerTerms, glossaryLine, newWordsLine, newWordsProblem, ownerTerm, OWNER_TERMS, OWNER_TERM_MIN_CHARS, ownerTermsIn, touchesOwnerScreen } from "../src/owner-terms.js";

describe("the list", () => {
  it("gives every term a plain meaning, a unique id and a pattern that finds its own word", () => {
    expect(new Set(OWNER_TERMS.map((t) => t.id)).size).toBe(OWNER_TERMS.length);
    for (const t of OWNER_TERMS) {
      expect(t.meaning.length, t.id).toBeGreaterThanOrEqual(OWNER_TERM_MIN_CHARS);
      expect(t.pattern.test(t.term), t.id).toBe(true);
    }
  });
  it("has points, found by id or by the words", () => {
    expect(ownerTerm("points")?.meaning).toMatch(/how big a ticket/i);
    expect(ownerTerm("No size")?.id).toBe("no-size");
    expect(ownerTermsIn("13 points left").map((t) => t.id)).toEqual(["points"]);
  });
  it("has slot, harness and landing turn, each with a plain meaning (BOS-3649)", () => {
    for (const [id, word] of [["slot", "Slot"], ["harness", "Harness"], ["landing-turn", "Landing turn"]] as const) {
      const t = ownerTerm(id);
      expect(t, id).toBeTruthy();
      expect(t!.term).toBe(word);
      expect(t!.meaning.length).toBeGreaterThanOrEqual(OWNER_TERM_MIN_CHARS);
    }
    expect(ownerTermsIn("All 2 slots are free.").map((t) => t.id)).toContain("slot");
    expect(ownerTermsIn("Codex agents can't load skills on their harness.").map((t) => t.id)).toContain("harness");
    expect(ownerTermsIn("BOS-1 holds the landing turn since 14:50.").map((t) => t.id)).toContain("landing-turn");
  });
  it("has the five stage words BOS-3711 makes first-class, each with a plain meaning", () => {
    for (const [id, word] of [["in-review", "In review"], ["being-checked", "Being checked"], ["approved-merging", "Approved, merging"], ["passed-held", "Passed, held"], ["waiting-for-you", "Waiting for you"]] as const) {
      const t = ownerTerm(id);
      expect(t, id).toBeTruthy();
      expect(t!.term).toBe(word);
      expect(t!.meaning.length).toBeGreaterThanOrEqual(OWNER_TERM_MIN_CHARS);
      expect(t!.pattern.test(word), id).toBe(true);
    }
    expect(ownerTermsIn("This task is Waiting for you.").map((t) => t.id)).toContain("waiting-for-you");
    expect(ownerTermsIn("It sits in Being checked for a minute.").map((t) => t.id)).toContain("being-checked");
    expect(ownerTermsIn("The task is In review.").map((t) => t.id)).toContain("in-review");
  });
  it("is carried word for word by the website glossary", () => {
    const glossary = readFileSync(new URL("../../../apps/site/src/guides/glossary.md", import.meta.url), "utf8");
    for (const t of OWNER_TERMS) {
      const line = glossaryLine(t);
      if (line) expect(glossary, `glossary entry for ${t.id}`).toContain(line);
    }
  });
});

describe("New words line", () => {
  it("reads none, or the words named", () => {
    expect(newWordsLine("ok\nNew words: none")).toEqual({ none: true, words: [] });
    expect(newWordsLine("New words: None.")).toEqual({ none: true, words: [] });
    expect(newWordsLine("New words: points, \"pace\", and no size")?.words).toEqual(["points", "pace", "no size"]);
    expect(newWordsLine("no line here")).toBeNull();
    expect(newWordsLine("New words:")).toBeNull();
  });
  it("is refused when missing, or when a word is not in the list", () => {
    expect(newWordsProblem("fine")).toMatch(/New words:/);
    expect(newWordsProblem("New words: none")).toBeNull();
  });
  it("accepts the BOS-3711 stage words, including the two spelled with a comma", () => {
    expect(newWordsProblem("New words: In review, Being checked, Waiting for you")).toBeNull();
    expect(newWordsProblem("New words: Approved, merging, Passed, held")).toBeNull();
    expect(newWordsProblem('New words: "In review", "Waiting for you"')).toBeNull();
    expect(newWordsProblem("New words: points, no size")).toBeNull();
    expect(newWordsProblem("New words: velocity")).toMatch(/"velocity".*not in the owner terms list/);
  });
  it("applies to web pages and components only", () => {
    expect(touchesOwnerScreen(["apps/web/src/pages/Roadmap.tsx"])).toBe(true);
    expect(touchesOwnerScreen(["apps/web/src/components/Term.tsx"])).toBe(true);
    expect(touchesOwnerScreen(["apps/web/src/api.ts", "apps/web/test/a.test.tsx", "apps/server/src/a.ts"])).toBe(false);
  });
});

describe("BOS-3283: terms a branch's copy of the list defines", () => {
  const entry = (id: string, term: string, meaning: string) => `  {\n    // note\n    id: "${id}",\n    term: "${term}",\n    meaning: "${meaning}",\n    pattern: /x/i,\n  },\n`;
  const file = `export const OWNER_TERMS = [\n${entry("velocity", "Velocity", "How many points a team finishes in a week.")}${entry("short", "Short", "Too short.")}];`;
  it("reads each entry with plain string literals and a long enough meaning", () => {
    expect(branchOwnerTerms(file)).toEqual([{ id: "velocity", term: "Velocity", meaning: "How many points a team finishes in a week." }]);
    expect(branchOwnerTerms(null)).toEqual([]);
  });
  it("reads the live file itself as the live list", () => {
    const live = branchOwnerTerms(readFileSync(new URL("../src/owner-terms.ts", import.meta.url), "utf8"));
    expect(live.map((t) => t.id)).toEqual(OWNER_TERMS.map((t) => t.id));
  });
  it("accepts a branch word with a meaning, and still refuses a word in neither list", () => {
    const branch = branchOwnerTerms(file);
    expect(newWordsProblem("New words: velocity")).toMatch(/not in the owner terms list/);
    expect(newWordsProblem("New words: velocity", branch)).toBeNull();
    expect(newWordsProblem("New words: Velocity, points", branch)).toBeNull();
    expect(newWordsProblem("New words: velocity, gizmo", branch)).toMatch(/"gizmo"/);
    expect(newWordsProblem("New words: short", branch)).toMatch(/"short"/);
    const screen = ["apps/web/src/pages/Ticket.tsx"];
    expect(authorNewWordsRefusal(screen, "New words: velocity", branch)).toBeNull();
    expect(authorNewWordsRefusal(screen, "New words: gizmo", branch)).toMatch(/"gizmo"/);
  });
});

describe("BOS-3144: the author's move to review", () => {
  const screen = ["apps/web/src/pages/Ticket.tsx"];
  it("needs no line when no owner screen changed", () => {
    expect(authorNewWordsRefusal(["apps/server/src/a.ts"], "done")).toBeNull();
  });
  it("asks for the line when an owner screen changed", () => {
    expect(authorNewWordsRefusal(screen, "done")).toMatch(/move to review needs a "New words:" line/);
  });
  it("takes none, and refuses an unlisted word by name", () => {
    expect(authorNewWordsRefusal(screen, "done\nNew words: none")).toBeNull();
    expect(authorNewWordsRefusal(screen, "done\nNew words: velocity")).toMatch(/"velocity".*not in the owner terms list/);
  });
});
