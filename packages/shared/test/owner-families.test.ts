// BOS-3712: one word per family of owner-facing names. The owner read the code check under nine names, going live under
// about ten, money limits under three and the machines under five. packages/shared/src/owner-terms.ts now names one word
// per family and the other names a screen must not use; this guard scans the web screens (apps/web/src) and fails, naming
// the file, line and text, when a refused name is used outside its `allowed` list. One describe block per family, built
// from the list: adding a family is one entry there, with no new test to write.
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { newWordsProblem, OWNER_FAMILIES } from "../src/owner-terms.js";
import { REPO, SCAN_TEST_MS, describeHit, sourcesUnder, staleAllowed, unaccountedHits } from "./owner-text-scan.js";

const sources = sourcesUnder(join(REPO, "apps/web/src"), REPO);

describe("the owner family rulings (BOS-3712)", () => {
  it("names one word per family, each with a meaning, a refused set and what to say instead", () => {
    expect(OWNER_FAMILIES.map((f) => f.id)).toEqual(["code-check", "going-live", "money-limit", "machines"]);
    expect(new Set(OWNER_FAMILIES.map((f) => f.id)).size).toBe(OWNER_FAMILIES.length);
    for (const f of OWNER_FAMILIES) {
      expect(f.word.trim(), `${f.id} names its one word`).not.toBe("");
      expect(f.meaning.length, `${f.id} explains the family`).toBeGreaterThan(20);
      expect(f.refused.length, `${f.id} has refused names`).toBeGreaterThan(0);
      expect(f.refused.filter((p) => !p.flags.includes("i")).map(String), `${f.id}: every refused pattern needs /i`).toEqual([]);
      expect(f.saysInstead.trim(), `${f.id} says what to use instead`).not.toBe("");
    }
  });

  it("lets the New words check accept each family's one word, so a reviewer can name it without adding it twice", () => {
    for (const f of OWNER_FAMILIES) {
      expect(newWordsProblem(`New words: ${f.word}`), `${f.id}: "${f.word}" is a known word`).toBeNull();
    }
  });
});

for (const family of OWNER_FAMILIES) {
  describe(`owner family: ${family.id} (use "${family.word}")`, () => {
    it("no owner screen uses a refused name for the same thing", () => {
      const bad = unaccountedHits(sources, family.refused, family.allowed);
      expect(
        bad.map(describeHit),
        `BOS-3712: the owner reads "${family.word}" for this family (${family.meaning}). ${family.saysInstead} If the line means something else, add it to this family's allowed list in packages/shared/src/owner-terms.ts with why`,
      ).toEqual([]);
    }, SCAN_TEST_MS);

    it("every allowed line still exists, so the list can't rot", () => {
      const stale = staleAllowed(sources, family.refused, family.allowed);
      expect(stale.map((a) => `${a.file}: ${a.text}`), "remove the allowed entry, or fix its file/text: it no longer matches any line").toEqual([]);
    }, SCAN_TEST_MS);
  });
}
