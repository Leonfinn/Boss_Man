import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { Project } from "../src/api";
import { ProjectBudgetBlock, type Spend } from "../src/pages/ProjectBudgetBlock";

// A rendering check of the per-project spend sections (BOS-3744). The owner saw each project's budget run straight into the
// next with nothing between them, and the project name smaller than its own "Pay-as-you-go spend" sub-heading. Each project
// is now its own section (a rule above every project after the first) with the name as the block's top heading. This renders
// the real block with the real styles.css, three projects as the Funding page lays them out, in a headless browser at the
// owner's devices (Safari 1550 wide, the Brave foldable 1667×724) and a 390 px phone, and measures the rule and the heading
// sizes by geometry, not by reading classes.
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

const out = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (out ? (await import("node:path")).join(out, `project-spend-sections-render-${name}.png`) : null);

const project = (id: string, name: string): Project => ({ id, companyId: "c1", name, repoUrl: null, defaultBranch: "main", landing: "merge", gitHost: null, gitApiBase: null, verifyCommand: null, deepVerifyCommand: null, ticketCostCapMicros: null, monthlyCapMicros: null, starred: false, archivedAt: null });
const projects = [project("p1", "Development"), project("p2", "Website"), project("p3", "Marketing")];
const spend: Spend = {
  tokens: { month: { input: 1_200_000, output: 340_000 }, total: { input: 8_000_000, output: 2_100_000 } },
  monthMicros: 1_760_000,
  totalMicros: 54_590_000,
  ticketCostCapMicros: null,
  monthlyCapMicros: null,
  monthStart: new Date().toISOString(),
  plan: [{ provider: "anthropic", monthRuns: 4573, totalRuns: 9000, monthMicros: 2_095_010_000, totalMicros: 4_000_000_000 }],
  topTickets: [
    { id: "11111111-1111-4111-8111-111111111111", title: "Add the CSV export", micros: 12_350_000, planMicros: 4_000_000 },
    { id: "22222222-2222-4222-8222-222222222222", title: "Rename the old reports", micros: 1_000_000, planMicros: 0 },
  ],
};

// The Funding page wraps each project in .project-spend-block and passes its name as the block's heading.
const markup = projects.map((p) => `<div class="project-spend-block">${renderToStaticMarkup(<ProjectBudgetBlock project={p} s={spend} heading={p.name} />)}</div>`).join("");
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><section class="card">${markup}</section></main></body></html>`;

/** The rule above each project and the heading sizes, read from the rendered page (fonts are the browser's, not the CSS text). */
const read = () => {
  const size = (el: Element | null) => (el ? parseFloat(getComputedStyle(el as HTMLElement).fontSize) : 0);
  return [...document.querySelectorAll(".project-spend-block")].map((el) => {
    const box = el.getBoundingClientRect();
    const name = el.querySelector(".project-spend-name");
    const sub = el.querySelector("h4");
    const nameBox = name?.getBoundingClientRect();
    const subBox = sub?.getBoundingClientRect();
    return {
      borderTop: parseFloat(getComputedStyle(el).borderTopWidth) || 0,
      borderStyle: getComputedStyle(el).borderTopStyle,
      nameTag: name ? name.tagName : null,
      nameSize: size(name),
      subTag: sub ? sub.tagName : null,
      subSize: size(sub),
      // The name sits above the first sub-heading (its own block's top), not beside it.
      nameAboveSub: !!nameBox && !!subBox && nameBox.top + nameBox.height <= subBox.top,
      // The section is drawn inside the column, not running off it.
      fits: box.width > 0 && box.right <= (el.parentElement?.getBoundingClientRect().right ?? Infinity) + 1,
    };
  });
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("per-project spend sections in a real browser (BOS-3744)", () => {
  for (const d of devices) {
    it(`${d.name}: a rule above every project after the first, and the name larger than its sub-headings`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got).toHaveLength(3);
        const [first, second, third] = got as [(typeof got)[0], (typeof got)[0], (typeof got)[0]];

        // 1. No rule on the first project; a solid rule at least 1px on every later one.
        expect(first.borderTop, "the first project has no divider above it").toBe(0);
        for (const [i, row] of [second, third].entries()) {
          expect(row.borderStyle, `project ${i + 2} divider style`).toBe("solid");
          expect(row.borderTop, `project ${i + 2} divider width`).toBeGreaterThanOrEqual(1);
        }

        // 2. The name is its own (h3) heading, larger than the h4 sub-heading beneath it, and above it.
        for (const row of got) {
          expect(row.nameTag, "project name is a heading").toBe("H3");
          expect(row.subTag, "the spend sub-headings are one level down").toBe("H4");
          expect(row.nameSize, `project name (${row.nameSize}px) is larger than its sub-heading (${row.subSize}px)`).toBeGreaterThan(row.subSize);
          expect(row.nameAboveSub, "the project name sits above its first sub-heading").toBe(true);
          expect(row.fits, "the section fits inside its column").toBe(true);
        }
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
