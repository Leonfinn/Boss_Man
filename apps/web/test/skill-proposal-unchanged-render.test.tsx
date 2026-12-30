import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { SkillProposalBody, type SkillProposalView } from "../src/components/SkillProposal";
import { contentEdgeProblems } from "./content-edge";

// A rendering check of the skill decision card for an update of a big installed skill (BOS-3827). The files that are the
// installed bytes come without their text and are folded into one line ("254 files are the same as the copy you have
// installed"); the new and changed files keep their text. This renders the real SkillProposalBody with the real styles.css
// and reads it in a headless browser at the owner's two devices (Safari 1550 wide, the Brave foldable 1667×724) and a phone
// width, with the lists opened: the fold line is on screen, the changed file's text is shown, the 254 paths (one very long)
// stay inside the card, and nothing runs sideways.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>;
  close: () => Promise<void>;
};

async function launch(): Promise<Browser | null> {
  let chromium: { launch: (opts?: { executablePath?: string }) => Promise<Browser> };
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath } : {});
    } catch {
      // try the next one
    }
  }
  return null;
}

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

// Opt-in proof: with BOSSMAN_SCRATCH set, a full-page screenshot per device. Never a repo file.
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `skill-unchanged-${name}.png`) : null);

const same = Array.from({ length: 254 }, (_, i) => ({ path: i === 0 ? "assets/an-example-page-with-a-very-long-descriptive-file-name-for-a-keyboard-diagram-that-keeps-going-on-and-on.html" : `assets/page-${i}.html`, size: 18_500, hash: `h${i}`, text: null, unchanged: true }));
const proposal: SkillProposalView = {
  id: "p1",
  name: "diagram-design",
  source: "link",
  sourceUrl: "https://github.com/example/diagram-design/tree/main/skills/diagram-design",
  pinnedRef: "8a6398c954b61fd98e0a7cfbd4f384ec10e1b7d6",
  why: "A newer version of this skill was found when the owner checked for updates.",
  bundleHash: "a".repeat(64),
  reviewRequired: true,
  reviewBy: "reviewer",
  verdict: "recommend",
  verdictSummary: "Read the changed files.",
  findings: [],
  conditions: null,
  replacesSkillId: "s1",
  agents: [{ id: "a1", name: "Engineer" }],
  changes: { added: ["assets/extra-1.html"], changed: ["SKILL.md"], removed: [] },
  files: [
    { path: "SKILL.md", size: 80, hash: "s", text: "# Diagram design\nPick the type.", unchanged: false },
    { path: "assets/extra-1.html", size: 60, hash: "e", text: "<p>CHANGED-FILE-TEXT</p>", unchanged: false },
    ...same,
  ],
};

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><section class="card">${renderToStaticMarkup(<SkillProposalBody p={proposal} />)}</section></main></body></html>`;

const read = () => {
  document.querySelectorAll("details").forEach((d) => (d.open = true));
  const root = document.querySelector(".skill-proposal") as HTMLElement;
  const card = root.parentElement as HTMLElement;
  const box = card.getBoundingClientRect();
  const folds = [...root.querySelectorAll("details > summary")].map((s) => (s as HTMLElement).innerText.trim());
  const items = [...root.querySelectorAll("li")] as HTMLElement[];
  const outside = [...root.querySelectorAll("li, p, summary, code, pre")].filter((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && (r.left < box.left - 0.5 || r.right > box.right + 0.5);
  }).length;
  return { text: root.innerText, folds, listed: items.filter((li) => li.innerText.includes("18500 bytes")).length, outside, overflow: card.scrollWidth - card.clientWidth };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe("an update's unchanged files, rendered to markup", () => {
  it("are folded under one line and do not repeat their text; changed files keep theirs", () => {
    const markup = renderToStaticMarkup(<SkillProposalBody p={proposal} />);
    expect(markup).toContain("254 files are the same as the copy you have installed (not shown)");
    expect(markup).toContain("CHANGED-FILE-TEXT");
    expect(markup).not.toContain("Not a text file");
    // The 254 are listed once (in the fold), not as 254 file entries of their own.
    expect(markup.match(/assets\/page-\d+\.html/g)).toHaveLength(253);
  });
});

describe.skipIf(!browser)("skill decision card for a big update in a real browser (BOS-3827)", () => {
  for (const d of devices) {
    it(`${d.name}: the fold line and the changed file are on screen, and the 254 listed paths fit the card`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.folds).toContain("254 files are the same as the copy you have installed (not shown)");
        expect(got.text).toContain("CHANGED-FILE-TEXT");
        expect(got.listed).toBe(254);
        expect(got.outside).toBe(0);
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: ".skill-proposal" })).toEqual([]);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
