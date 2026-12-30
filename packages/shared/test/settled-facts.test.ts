import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SETTLED_FACTS, type SettledFactScan, settledFactHits, settledFactRefusal } from "../src/settled-facts.js";
import { REPO, SCAN_TEST_MS, describeHit, scanSource, sourcesUnder, staleAllowed, unaccountedHits } from "./owner-text-scan.js";

// BOS-3243: one guard per settled owner fact (packages/shared/src/settled-facts.ts). A ruling the owner made ("say whether
// a runner update is needed, never 'if'") used to be enforced only by the ticket that made it, so a later ticket brought
// the hedge back (BOS-3079, 30 Nov). Each register entry gets its own describe block below, built from the entry: adding
// a ruling is one entry in the register, with no new test to write.
//
// Each block checks that the entry is complete, that its real banned example is caught, that the function whose words
// answer the fact still exists, and (unless an older guard covers it, `guardedBy`) that no owner-facing source uses the
// banned wording outside the entry's `allowed` list, and that every allowed line still exists.

type Source = { file: string; source: string };

const REGISTER = "packages/shared/src/settled-facts.ts";

const cache = new Map<SettledFactScan, Source[]>();
/** The owner-facing sources of one kind, named by repo path. */
function sourcesOf(kind: SettledFactScan): Source[] {
  const hit = cache.get(kind);
  if (hit) return hit;
  const read: Record<SettledFactScan, () => Source[]> = {
    web: () => sourcesUnder(join(REPO, "apps/web/src"), REPO),
    server: () => sourcesUnder(join(REPO, "apps/server/src"), REPO),
    shared: () => sourcesUnder(join(REPO, "packages/shared/src"), REPO),
    guides: () => sourcesUnder(join(REPO, "apps/site/src/guides"), REPO, /\.mdx?$/),
    // The numbered guides only (docs/NN-*.md); docs/analysis, design and promo are working notes, not owner reading.
    docs: () => sourcesUnder(join(REPO, "docs"), REPO, /\.md$/).filter((s) => /^docs\/\d+-[^/]+\.md$/.test(s.file)),
  };
  // The register itself spells out the banned shapes and the owner's words, so it is never scanned.
  const out = read[kind]().filter((s) => s.file !== REGISTER);
  cache.set(kind, out);
  return out;
}

const exportsName = (file: string, name: string) =>
  new RegExp(`export\\s+(?:async\\s+)?(?:function\\s*\\*?\\s*|const\\s+|let\\s+)${name}\\b`).test(readFileSync(join(REPO, file), "utf8"));

describe("the settled owner facts register (BOS-3243)", () => {
  it("has one entry per id, and at least the runner-update ruling and two others", () => {
    const ids = SETTLED_FACTS.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("runner-update-needed");
    expect(ids.length).toBeGreaterThanOrEqual(3);
  });

  it("the card lint's refusal quotes the owner's ruling and names the answering function", () => {
    const r = settledFactRefusal(["Press Build and update runners if the runners need it.", "Runners may need updating after this."]);
    expect(r).toContain('The owner settled this on 2026-12-01: "this should say if a runner update is needed, not leave the user to guess"');
    expect(r).toContain("runnerUpdateNeed");
    expect(settledFactRefusal(["A runner update is needed: BOS-3240 changed the runner image. Press Build and update runners."])).toBeNull();
    // Only card-lint entries refuse a card: an agent may truly say it is looking into its own ticket.
    expect(settledFactRefusal(["I'm looking into it now."])).toBeNull();
  });
});

for (const fact of SETTLED_FACTS) {
  describe(`settled fact: ${fact.id}`, () => {
    it("the entry is complete: the owner's words and date, narrow case-insensitive banned shapes, a source", () => {
      expect(fact.ownerWords.length, "quote the owner exactly, at least 20 characters").toBeGreaterThanOrEqual(20);
      expect(fact.ruledOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(fact.source.trim()).not.toBe("");
      expect(fact.fact.trim()).not.toBe("");
      expect(fact.banned.length).toBeGreaterThan(0);
      expect(fact.banned.filter((p) => !p.flags.includes("i")).map(String), "every banned pattern needs /i").toEqual([]);
      expect(fact.scan.length).toBeGreaterThan(0);
    });

    it("catches its real banned example", () => {
      expect(settledFactHits(fact.bannedExample.text, (f) => f.id === fact.id).length, `the register's example for ${fact.id} must match one of its banned shapes`).toBeGreaterThan(0);
      // The example may be a source file, a guide or the README (BOS-3695), read as the reader sees it (.mdx? and .tsx? both scan).
      if (/\.(tsx?|mdx?)$/i.test(fact.bannedExample.file)) {
        const hits = unaccountedHits([{ file: fact.bannedExample.file, source: fact.bannedExample.text }], fact.banned, fact.allowed);
        expect(hits.map(describeHit)).toEqual([`${fact.bannedExample.file}:1: "${fact.bannedExample.text.trim()}"`]);
      }
    });

    it(`the function whose words answer it, ${fact.answeredBy.name}, is still exported from ${fact.answeredBy.file}`, () => {
      expect(exportsName(fact.answeredBy.file, fact.answeredBy.name)).toBe(true);
    });

    if (fact.guardedBy) {
      it(`is scanned by its own guard: ${fact.guardedBy}`, () => {
        expect(existsSync(join(REPO, fact.guardedBy!.split(" ")[0]!))).toBe(true);
      });
      return;
    }

    it(`no owner-facing ${fact.scan.join(", ")} text uses the banned wording`, () => {
      const files = fact.scan.flatMap(sourcesOf);
      // BOS-3695: a ruling may name single files outside the scan folders (the README the promo ruling names), read as Markdown.
      for (const file of fact.alsoScan ?? []) files.push({ file, source: readFileSync(join(REPO, file), "utf8") });
      const bad = unaccountedHits(files, fact.banned, fact.allowed);
      expect(
        bad.map(describeHit),
        `the owner ruled on ${fact.ruledOn}: "${fact.ownerWords}". ${fact.fact} Word it with ${fact.answeredBy.name} (${fact.answeredBy.file}); if the line does not carry the banned meaning, add it to this entry's allowed list in packages/shared/src/settled-facts.ts with why`,
      ).toEqual([]);
    }, SCAN_TEST_MS);

    it("every allowed line still exists, so the list can't rot", () => {
      const files = fact.scan.flatMap(sourcesOf);
      for (const file of fact.alsoScan ?? []) files.push({ file, source: readFileSync(join(REPO, file), "utf8") });
      const stale = staleAllowed(files, fact.banned, fact.allowed);
      expect(stale.map((a) => `${a.file}: ${a.text}`), "remove the allowed entry, or fix its file/text: it no longer matches any line").toEqual([]);
    }, SCAN_TEST_MS);
  });
}

describe("the promo video ruling catches the claim and lets the honest wording through (BOS-3695)", () => {
  const promo = SETTLED_FACTS.find((f) => f.id === "promo-video-silent")!;
  const hits = (text: string) => settledFactHits(text, (f) => f.id === promo.id).length > 0;
  it("refuses the video named as having sound", () => {
    for (const text of ["the promo video with sound", "Watch the full video with sound:", "Website: show the promo video with sound and captions", "the video, with sound, goes on the home page", "with audio, the tour plays on the landing page", "the clip with music in the background"]) {
      expect(hits(text), text).toBe(true);
    }
  });
  it("lets a line that says it is silent, or sound in another sense, through", () => {
    for (const text of ["the silent promo video", "it has no sound and no music", "Add a button click sound to the board", "sound design for the app", "the promo video has captions", "full tour with subtitles", "the video sound is off"]) {
      expect(hits(text), text).toBe(false);
    }
  });
  it("is refused on ticket text as well as cards", () => {
    expect(promo.ticketLint).toBe(true);
    expect(settledFactRefusal(["the promo video with sound"], { how: "ticket" })).toContain("This ticket text uses wording the owner has ruled out.");
    expect(settledFactRefusal(["the silent promo video"], { how: "ticket" })).toBeNull();
  });
});

describe("the merge queue ruling catches hyphenated prose and leaves identifiers alone (BOS-4118)", () => {
  const fact = SETTLED_FACTS.find((f) => f.id === "merge-queue-words")!;
  const hits = (text: string) => settledFactHits(text, (f) => f.id === fact.id).length > 0;
  it("refuses the hyphenated prose forms", () => {
    for (const text of ["The merge-line scan runs nightly.", "A merge-train seat was empty.", "open the merge-line."]) {
      expect(hits(text), text).toBe(true);
    }
  });
  it("lets identifiers and file names through", () => {
    for (const text of ['import { x } from "./merge-line.js";', 'ledger.found("merge-line-stalled", {});', 'import { trainFor } from "./merge-train.js";', "data-testid=\"merge-train-old-runner\""]) {
      expect(hits(text), text).toBe(false);
    }
  });
  it("allows exactly the quoted wake-reason key wherever it appears in code, never a sentence or JSX text", () => {
    for (const source of ['const reason = "merge line stalled";', '  "merge line stalled": "Merging stalled",']) {
      expect(unaccountedHits([{ file: "apps/server/src/somewhere.ts", source }], fact.banned, fact.allowed), source).toEqual([]);
    }
    for (const source of ['const s = "The merge line has stalled.";', 'const s = "merge line stalled again";', "<p>merge line stalled</p>"]) {
      expect(unaccountedHits([{ file: "apps/web/src/components/Somewhere.tsx", source }], fact.banned, fact.allowed).map(describeHit), source).toHaveLength(1);
    }
  });
});

describe("the guide scan reads Markdown as the reader sees it (BOS-3243)", () => {
  it("finds a hedge in guide prose, and skips commands in a fenced block and HTML comments", () => {
    const md = ["# Updating", "If the runners need it, press the button.", "```sh", "echo if the runners need it", "```", "<!-- if the runners need it -->"].join("\n");
    expect(scanSource("apps/site/src/guides/deploys.md", md, SETTLED_FACTS[0]!.banned).map(describeHit)).toEqual([
      'apps/site/src/guides/deploys.md:2: "If the runners need it, press the button."',
    ]);
  });
});
