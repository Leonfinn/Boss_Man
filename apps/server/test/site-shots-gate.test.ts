// BOS-4147: pure unit tests for apps/site/ per-engine screenshot detection, labelling, and move/review refusals.
import { describe, expect, it } from "vitest";
import {
  classifySiteShot,
  countingSiteShots,
  missingSiteSlots,
  siteFiles,
  siteShotsMoveRefusal,
  siteShotsReviewRefusal,
  type SiteShotFacts,
} from "../src/services/site-shots-gate.js";

const mkShot = (id: string, name: string, caption: string | null = null, o: Partial<SiteShotFacts> = {}): SiteShotFacts => ({
  id,
  name,
  caption,
  byAgent: true,
  current: true,
  ...o,
});

const FOUR_SHOTS: SiteShotFacts[] = [
  mkShot("id-1", "chromium_laptop.png", "Homepage Chromium laptop"),
  mkShot("id-2", "chromium_phone.png", "Homepage Chromium phone"),
  mkShot("id-3", "webkit_laptop.png", "Homepage WebKit laptop"),
  mkShot("id-4", "webkit_phone.png", "Homepage WebKit phone"),
];

describe("siteFiles", () => {
  it("picks only paths under apps/site/", () => {
    expect(
      siteFiles({
        files: [
          { path: "apps/site/index.html", added: 3, removed: 1 },
          { path: "apps/site/src/hero.css", added: 5, removed: 0 },
          { path: "apps/web/src/App.tsx", added: 1, removed: 0 },
          { path: "apps/server/src/mcp.ts", added: 2, removed: 0 },
          { path: "docs/site.md", added: 1, removed: 0 },
        ],
      }),
    ).toEqual(["apps/site/index.html", "apps/site/src/hero.css"]);
  });

  it("leaves out the site's own tests, which are never published", () => {
    const paths = ["apps/site/test/layout.test.ts", "apps/site/vitest.config.ts", "apps/site/skipped-tests.txt", "apps/site/scripts/build.mjs"];
    expect(siteFiles({ files: paths.map((path) => ({ path, added: 1, removed: 0 })) })).toEqual(["apps/site/scripts/build.mjs"]);
  });
});

describe("classifySiteShot", () => {
  it("matches all four engine x width combinations across synonyms and filename separators", () => {
    expect(classifySiteShot("chromium_laptop.png")).toBe("chromium:laptop");
    expect(classifySiteShot("Chrome desktop hero")).toBe("chromium:laptop");
    expect(classifySiteShot("chromium-phone.webp")).toBe("chromium:phone");
    expect(classifySiteShot("Chrome mobile 390px")).toBe("chromium:phone");
    expect(classifySiteShot("webkit_laptop.png")).toBe("webkit:laptop");
    expect(classifySiteShot("Safari desktop view")).toBe("webkit:laptop");
    expect(classifySiteShot("webkit-mobile.png")).toBe("webkit:phone");
    expect(classifySiteShot("Safari phone check")).toBe("webkit:phone");
  });

  it("rejects partial labels, ambiguous multi-slot labels, and substring false positives", () => {
    expect(classifySiteShot("chromium.png")).toBeNull();
    expect(classifySiteShot("laptop.png")).toBeNull();
    expect(classifySiteShot("chromium webkit laptop")).toBeNull();
    expect(classifySiteShot("safari chrome phone")).toBeNull();
    expect(classifySiteShot("chromium laptop phone")).toBeNull();
    expect(classifySiteShot("webkit desktop mobile")).toBeNull();
    expect(classifySiteShot("monochrome laptop")).toBeNull();
    expect(classifySiteShot("chromium microphone")).toBeNull();
  });
});

describe("countingSiteShots & missingSiteSlots", () => {
  it("ignores owner-uploaded, pre-start, and unlabelled images", () => {
    const shots: SiteShotFacts[] = [
      mkShot("1", "chromium_laptop.png"),
      mkShot("2", "chromium_phone.png", null, { byAgent: false }),
      mkShot("3", "webkit_laptop.png", null, { current: false }),
      mkShot("4", "webkit_phone.png", "chromium webkit phone"),
      mkShot("5", "other.png", "random note"),
    ];
    expect(countingSiteShots(shots).map((c) => [c.shot.id, c.slot])).toEqual([["1", "chromium:laptop"]]);
    expect(missingSiteSlots(shots)).toEqual(["chromium:phone", "webkit:laptop", "webkit:phone"]);
  });

  it("does not count pictures of the old page, but counts a before/after pair in one picture", () => {
    const before = [
      mkShot("1", "before-chromium-laptop.png"),
      mkShot("2", "before_chromium_phone.png"),
      mkShot("3", "shot.png", "WebKit laptop before"),
      mkShot("4", "webkit-phone.png", "Before: the old hero"),
    ];
    expect(countingSiteShots(before)).toEqual([]);
    expect(siteShotsMoveRefusal({ files: ["apps/site/index.html"], images: before })).toContain('not one labelled "before"');
    expect(countingSiteShots([mkShot("5", "webkit-phone.png", "before and after")]).map((c) => c.slot)).toEqual(["webkit:phone"]);
  });
});

describe("siteShotsMoveRefusal", () => {
  it("returns null for non-site branches or when all four slots are present", () => {
    expect(siteShotsMoveRefusal({ files: [], images: [] })).toBeNull();
    expect(siteShotsMoveRefusal({ files: ["apps/site/index.html"], images: FOUR_SHOTS })).toBeNull();
  });

  it("names changed files, missing slots, and ignored pictures", () => {
    const refusal = siteShotsMoveRefusal({
      files: ["apps/site/index.html"],
      images: [FOUR_SHOTS[0]!, mkShot("bad", "shot.png", "before")],
    });
    expect(refusal).toContain("apps/site/index.html");
    expect(refusal).toContain("Chromium at phone width");
    expect(refusal).toContain("WebKit at laptop width");
    expect(refusal).toContain("WebKit at phone width");
    expect(refusal).toContain("1 picture attached didn't count");
    expect(refusal).toContain("no noVisualChange bypass");
  });
});

describe("siteShotsReviewRefusal", () => {
  it("returns null for non-site branches", () => {
    expect(siteShotsReviewRefusal({ files: [], images: [], openedIds: new Set() })).toBeNull();
  });

  it("refuses when required slots are missing (e.g. ticket in review before go-live)", () => {
    const refusal = siteShotsReviewRefusal({
      files: ["apps/site/index.html"],
      images: [FOUR_SHOTS[0]!],
      openedIds: new Set(["id-1"]),
    });
    expect(refusal).toContain("missing required per-engine screenshots");
    expect(refusal).toContain("WebKit at phone width");
  });

  it("refuses when any counting site shot has not been opened by the reviewer, then accepts once all are opened", () => {
    const partial = siteShotsReviewRefusal({
      files: ["apps/site/index.html"],
      images: FOUR_SHOTS,
      openedIds: new Set(["id-1", "id-2"]),
    });
    expect(partial).not.toBeNull();
    expect(partial).toContain('open_attachment id="id-3"');
    expect(partial).toContain('open_attachment id="id-4"');
    expect(partial).not.toContain('open_attachment id="id-1"');

    expect(
      siteShotsReviewRefusal({
        files: ["apps/site/index.html"],
        images: FOUR_SHOTS,
        openedIds: new Set(["id-1", "id-2", "id-3", "id-4"]),
      }),
    ).toBeNull();
  });
});
