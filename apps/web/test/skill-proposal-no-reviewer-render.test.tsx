import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { SKILL_REVIEW_CHECKLIST } from "@boss-man/shared";
import { afterAll, describe, expect, it } from "vitest";
import { SkillProposalBody, type SkillProposalView } from "../src/components/SkillProposal";

// A rendering check of the skill decision card when the company has no Security Reviewer (BOS-3260).
// It renders the real SkillProposalBody with the real styles.css and reads it in a headless browser at
// the owner's two devices (Safari 1550 wide, the Brave foldable 1667×724) and a phone width, for the
// three review modes: the Security Reviewer, the CEO (no Security Reviewer), and nobody (the CEO wrote
// it, so the owner decides with the checklist). It checks the words the owner reads are on screen, the
// checklist shows every line in the owner mode only, and nothing runs off the card.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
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

// Opt-in proof: with BOSSMAN_SCRATCH set, a full-page screenshot per device and mode. Never a repo file.
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `skill-no-reviewer-${name}.png`) : null);

const proposal = (over: Partial<SkillProposalView>): SkillProposalView => ({
  id: "p1",
  name: "tidy-notes",
  source: "draft",
  sourceUrl: null,
  pinnedRef: null,
  why: "Notes pile up and the team keeps losing them.",
  bundleHash: "a".repeat(64),
  reviewRequired: true,
  reviewBy: "reviewer",
  verdict: null,
  verdictSummary: null,
  findings: null,
  conditions: null,
  replacesSkillId: null,
  agents: [{ id: "a1", name: "Engineer" }],
  changes: null,
  files: [{ path: "SKILL.md", size: 120, hash: "h", text: "# Tidy notes\nMove loose notes into one folder." }],
  ...over,
});

const modes = [
  { mode: "reviewer", p: proposal({ reviewBy: "reviewer", verdict: "recommend", verdictSummary: "Nothing here touches secrets.", findings: [] }) },
  { mode: "ceo", p: proposal({ reviewBy: "ceo", source: "retro", verdict: "conditions", verdictSummary: "Fine if the script stays in the skill folder.", findings: [], conditions: ["Keep run.sh inside the skill folder."] }) },
  { mode: "owner", p: proposal({ reviewBy: "owner" }) },
];

const pageHtml = (p: SkillProposalView) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><section class="card" data-mode="${p.reviewBy}">${renderToStaticMarkup(<SkillProposalBody p={p} />)}</section></main></body></html>`;

const read = () => {
  const root = document.querySelector(".skill-proposal") as HTMLElement;
  const card = root.parentElement as HTMLElement;
  const box = card.getBoundingClientRect();
  const items = [...root.querySelectorAll("ol > li")] as HTMLElement[];
  const tags = [...root.querySelectorAll(".tag")] as HTMLElement[];
  const outside = [...root.querySelectorAll("li, p, .tag")].filter((el) => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && (r.left < box.left - 0.5 || r.right > box.right + 0.5);
  }).length;
  return {
    text: root.innerText,
    checklist: items.map((li) => li.innerText.trim()),
    checklistVisible: items.every((li) => li.getBoundingClientRect().width > 0 && li.getBoundingClientRect().height > 0),
    tags: tags.map((t) => t.innerText.trim()),
    tagsVisible: tags.every((t) => t.getBoundingClientRect().width > 0 && t.getBoundingClientRect().height > 0),
    outside,
    overflow: card.scrollWidth - card.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("skill decision card with no Security Reviewer in a real browser (BOS-3260)", () => {
  for (const d of devices) {
    for (const m of modes) {
      it(`${d.name}, ${m.mode}: says who reviewed it, shows the checklist only when nobody did, and fits the card`, async () => {
        const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          await page.setContent(pageHtml(m.p), { waitUntil: "load" });
          const got = await page.evaluate(read);
          if (m.mode === "reviewer") {
            expect(got.tags).toEqual(["Security Reviewer: Recommended"]);
            expect(got.checklist).toEqual([]);
          } else if (m.mode === "ceo") {
            expect(got.tags).toEqual(["CEO review (the company has no Security Reviewer): Recommended, with conditions"]);
            // The only list is the CEO's own condition, not the owner's checklist.
            expect(got.checklist).toEqual(["Keep run.sh inside the skill folder."]);
            expect(got.text).not.toContain("Not reviewed");
            expect(got.text).toContain("the CEO read the files too");
          } else {
            expect(got.tags).toEqual(["Not reviewed: you decide with this checklist"]);
            expect(got.checklist).toEqual([...SKILL_REVIEW_CHECKLIST]);
            expect(got.checklistVisible).toBe(true);
            expect(got.text).not.toContain("Security review pending");
            expect(got.text).not.toContain("read the files too");
          }
          expect(got.tagsVisible).toBe(true);
          expect(got.outside).toBe(0);
          expect(got.overflow).toBeLessThanOrEqual(1);
          const path = await shotPath(`${d.name}-${m.mode}`);
          if (path) await page.screenshot({ path, fullPage: true });
        } finally {
          await page.close();
        }
      });
    }
  }
});
