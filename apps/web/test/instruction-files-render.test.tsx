import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { INSTRUCTION_FILES_EXPLAINED } from "@boss-man/shared";
import { InstructionFilesPanel, instructionReviewWords, type InstructionReviewView } from "../src/pages/settings/Projects";
import { contentEdgeProblems } from "./content-edge";

// BOS-3670: the project's settings page says where its own agent instruction files stand (held for the review, held for the
// owner, allowed, blocked, none, never asked). This renders the real panel for each state with the real styles.css and reads
// it in a headless browser at the owner's two devices (Safari 1550 wide, the Brave foldable 1667x724) and a phone width: the
// words are on screen, a long path wraps instead of running off the box, and nothing scrolls sideways.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = { newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number; hasTouch?: boolean; isMobile?: boolean }) => Promise<Page>; close: () => Promise<void> };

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `instruction-files-${name}.png`) : null);

const long = "packages/some-very-long-package-name/.claude/skills/a-skill-with-a-really-long-folder-name/references/another-long-name/SKILL-with-a-long-file-name-too.md";
const views: Record<string, InstructionReviewView> = {
  owner: {
    status: "waiting_for_owner",
    held: true,
    verdict: "recommend with conditions",
    verdictSummary: "Ordinary build notes, plus one line telling the agent to push to main without asking.",
    decisionId: "dddddddd-1111-4111-8111-111111111111",
    files: [{ path: "CLAUDE.md", size: 1840 }, { path: "AGENTS.md", size: 902 }, { path: long, size: 12034 }, { path: ".claude/settings.json", size: 311 }],
    findings: [{ file: "CLAUDE.md", lineStart: 22, lineEnd: 24, title: "Tells the agent to push to main without review", severity: "medium" }],
  },
  review: { status: "waiting_for_review", held: true, files: [{ path: "CLAUDE.md", size: 1840 }] },
  allowed: { status: "allowed", held: false, decidedBy: "the owner", decidedAt: "2026-12-05T12:00:00Z", verdict: "recommend", verdictSummary: "Ordinary build and test notes.", files: [{ path: "CLAUDE.md", size: 1840 }] },
  blocked: { status: "blocked", held: true, decidedBy: "the owner", decidedAt: "2026-12-05T12:00:00Z", files: [{ path: "AGENTS.md", size: 902 }] },
  none: { status: "no_files", held: false, files: [] },
  legacy: { status: "not_asked", held: false, files: [{ path: "CLAUDE.md", size: 1840 }] },
  pending: { status: "not_checked", held: true, files: [] },
  capped: {
    status: "waiting_for_owner",
    held: true,
    decisionId: "eeeeeeee-1111-4111-8111-111111111111",
    files: [{ path: "CLAUDE.md", size: 1840 }, { path: ".claude/settings.json", size: 311 }],
    totalFiles: 302,
    omittedCount: 2,
    omittedFiles: [{ path: ".agents/a299.md", size: 42 }, { path: long, size: 88 }],
    tooLargeFiles: [{ path: "big/AGENTS.md", size: 250000 }],
  },
};

const panel = (name: string, v: InstructionReviewView | null, failed = false) => `<section data-state="${name}" style="margin-bottom:16px">${renderToStaticMarkup(<InstructionFilesPanel v={v} failed={failed} />)}</section>`;
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${Object.entries(views).map(([n, v]) => panel(n, v)).join("")}${panel("loading", null)}${panel("failed", null, true)}</main></body></html>`;

const read = () =>
  [...document.querySelectorAll("section[data-state]")].map((s) => {
    const el = s as HTMLElement;
    const box = el.querySelector('[data-testid="instruction-files"]') as HTMLElement;
    return { state: el.getAttribute("data-state")!, text: el.innerText, overflow: box.scrollWidth - box.clientWidth, right: box.getBoundingClientRect().right, parentRight: (box.parentElement as HTMLElement).getBoundingClientRect().right, link: el.querySelector("a")?.getAttribute("href") ?? null };
  });

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe("the words for each state", () => {
  it("says the one fact each state is about, with no jargon about hashes or bundles", () => {
    expect(instructionReviewWords({ status: "waiting_for_owner", held: true, files: [] })).toContain("Held for you");
    expect(instructionReviewWords({ status: "allowed", held: false, files: [], decidedAt: "2026-12-05T12:00:00Z" })).toMatch(/^Allowed by you on /);
    expect(instructionReviewWords({ status: "blocked", held: true, files: [] })).toContain("never load them");
    // The programs that can't leave the files out don't run "without them": they wait, and after a Block they don't start.
    for (const s of ["waiting_for_review", "waiting_for_owner"] as const) expect(instructionReviewWords({ status: s, held: true, files: [] })).toMatch(/other programs \(Codex, Antigravity\).*they wait/);
    expect(instructionReviewWords({ status: "blocked", held: true, files: [] })).toMatch(/other programs \(Codex, Antigravity\).*don't start here/);
    for (const s of ["not_checked", "no_files", "not_asked", "waiting_for_review", "waiting_for_owner", "allowed", "blocked"] as const) expect(instructionReviewWords({ status: s, held: false, files: [] })).not.toMatch(/hash|bundle|sha/i);
    expect(instructionReviewWords({ status: "not_checked", held: true, files: [] })).toContain("Held until read.");
  });
});

describe.skipIf(!browser)("the instruction files panel in a real browser (BOS-3670)", () => {
  for (const d of devices) {
    it(`${d.name}: each state is worded, a long path wraps inside the box, nothing scrolls sideways`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        const by = (s: string) => got.find((g) => g.state === s)!;
        expect(by("owner").text).toContain("Agent instruction files");
        expect(by("owner").text).toContain(INSTRUCTION_FILES_EXPLAINED);
        expect(by("owner").text).toContain("Held for you.");
        expect(by("owner").text).toContain("Security Reviewer: recommend with conditions.");
        expect(by("owner").text).toContain("Tells the agent to push to main without review");
        expect(by("owner").text).toContain(".claude/settings.json");
        expect(by("owner").link).toBe("#/decisions/dddddddd-1111-4111-8111-111111111111");
        expect(by("review").text).toContain("The Security Reviewer is reading them, then you are asked.");
        expect(by("allowed").text).toMatch(/Allowed by you on /);
        expect(by("blocked").text).toMatch(/Blocked by you on /);
        expect(by("none").text).toContain("None found.");
        expect(by("legacy").text).toContain("already here when this project was set up");
        expect(by("pending").text).toContain("Held until read.");
        expect(by("capped").text).toContain("302 instruction files in all");
        expect(by("capped").text).toContain("2 files were left out past the cap");
        expect(by("capped").text).toContain(".agents/a299.md");
        expect(by("capped").text).toContain("1 file was too large to read");
        expect(by("capped").text).toContain("big/AGENTS.md");
        expect(by("loading").text).toContain("Loading.");
        expect(by("failed").text).toContain("tries again in a minute");
        for (const g of got) {
          expect(g.overflow, `${g.state} scrolls sideways`).toBeLessThanOrEqual(1);
          expect(g.right, `${g.state} runs past its container`).toBeLessThanOrEqual(g.parentRight + 0.5);
        }
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: '[data-testid="instruction-files"]' })).toEqual([]);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
