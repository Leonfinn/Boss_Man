import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { Markdown } from "../src/components/Markdown";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-3804, from the BOS-3797 accessibility walk at 390 px: a table wider than the phone scrolls sideways, but nothing
// inside it took focus, so a keyboard user could not scroll it (axe: scrollable-region-focusable). This loads the real
// styles.css in headless Chromium and checks the wiki table (.md-table, the real Markdown component) and the Workflow
// report's tables (.table-wrap, the real page through the app's own Vite server): each scroll area is a named region,
// Tab reaches it, ArrowRight scrolls it, and the focus ring is drawn. axe-core is not installed here, so the page check
// below repeats its rule: every element that scrolls sideways is focusable. Skipped, not failed, where no browser or Vite
// is installed (the runner and CI have both).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

const wideTable = `| Name | Owner | Status | Opened | Closed | Cost | Notes |\n| - | - | - | - | - | - | - |\n| Alpha release plan | Example Person | Done | 2026-11-01 | 2026-11-20 | $12.50 | A long note that keeps this row wide |\n| Beta release plan | Example Person | Open | 2026-11-05 | none | $3.00 | Another long note that keeps this row wide |`;

const WIKI = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } main { padding: 16px; }
</style></head><body><main>${renderToStaticMarkup(<Markdown text={wideTable} />)}</main></body></html>`;

const stats = { done: 4, firstPassRate: 0.75, meanRework: 0.5, medianCycleMs: 90 * 60_000, costPerDoneMicros: 2_500_000, ownCostPerDoneMicros: null, watchdogFlags: 1, overrideShare: null, answered: 0 };
const H = 3_600_000;
const workflow = {
  days: 14,
  costBasis: "estimate",
  stateWaits: {
    rows: [{ state: "in_progress", tickets: 3, p50Ms: 5 * H, p90Ms: 9 * H, share: 0.5 }],
    slowest: [{ id: "t1", ref: "BOS-9", title: "A slow ticket with a long title so the list is wide", totalMs: 20 * H, longest: "in_review", longestMs: 8 * H }],
    timed: 3,
    leftOut: 0,
  },
  trend: [{ weekStart: "2026-11-10T00:00:00.000Z", partial: false, done: 4, firstPassRate: 0.75, meanRework: 0.5, medianCycleMs: 90 * 60_000, costPerDoneMicros: 2_500_000 }],
  byRole: [{ role: "web-developer", agents: 2, ...stats }],
  byAgent: [],
  handoffs: [{ from: "owner", to: "developer", kind: "assign", count: 3, medianWaitMs: 30 * 60_000, bounceRate: 0.2 }],
  features: [],
  sizes: [{ role: "developer", size: 3, done: 12, p50CycleMs: 120 * 60_000, p85CycleMs: 200 * 60_000, meanCostMicros: 1_234_000, meanRework: 0.25 }],
  sizeNotes: [],
};
const api = { ...API, "/api/companies/c1/workflow": workflow, "/api/companies/c1/retros/latest": { retro: null, changes: [] } };

const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});
const skip = !browser || !server;

const sizes = [
  { name: "phone 390", width: 390, height: 844, touch: true },
  { name: "Brave 1667", width: 1667, height: 724, touch: true },
  { name: "Safari 1550", width: 1550, height: 1594, touch: false },
] as const;

// axe's scrollable-region-focusable, in short: an element that scrolls sideways (or down) is focusable or holds something that is.
const unreachable = () => {
  const bad: string[] = [];
  for (const el of Array.from(document.querySelectorAll<HTMLElement>("*"))) {
    const o = getComputedStyle(el);
    const scrolls = (o.overflowX === "auto" || o.overflowX === "scroll") && el.scrollWidth > el.clientWidth + 1;
    if (scrolls && el.tabIndex < 0 && !el.querySelector("a[href], button, input, select, textarea, [tabindex]:not([tabindex='-1'])")) bad.push(`${el.tagName.toLowerCase()}.${el.className}`);
  }
  return bad;
};

// Tab to the first region, report whether it took focus, its focus ring, and whether ArrowRight scrolled it.
const tabAndScroll = async (page: any, selector: string) => {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  const target = await page.evaluate((s: string) => !!document.querySelector(s), selector);
  expect(target, `${selector} is on the page`).toBe(true);
  for (let i = 0; i < 80; i++) {
    await page.keyboard.press("Tab");
    const on = await page.evaluate((s: string) => document.activeElement === document.querySelector(s), selector);
    if (on) break;
  }
  const before = await page.evaluate((s: string) => {
    const el = document.querySelector(s) as HTMLElement;
    const o = getComputedStyle(el);
    return { focused: document.activeElement === el, outlineWidth: o.outlineWidth, outlineStyle: o.outlineStyle, scrolls: el.scrollWidth > el.clientWidth + 1, left: el.scrollLeft };
  }, selector);
  if (before.scrolls) for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowRight");
  // Chromium animates a keyboard scroll, so wait for it to land (up to 5 s) instead of reading scrollLeft at once.
  if (before.scrolls) await page.waitForFunction(([s, l]: [string, number]) => (document.querySelector(s) as HTMLElement).scrollLeft > l, [selector, before.left], { timeout: 5000 }).catch(() => undefined);
  const after = await page.evaluate((s: string) => (document.querySelector(s) as HTMLElement).scrollLeft, selector);
  const dbg = await page.evaluate((s: string) => { const el = document.querySelector(s) as HTMLElement; return `${el.scrollWidth}/${el.clientWidth} active=${document.activeElement?.tagName}.${document.activeElement?.className}`; }, selector);
  return { ...before, after, dbg };
};

describe.skipIf(skip)("BOS-3804: sideways-scrolling tables can be reached by keyboard", () => {
  for (const size of sizes) {
    it(`${size.name}: a wiki table is a named region that Tab reaches and the arrow keys scroll`, async () => {
      const page = await browser!.newPage({ viewport: { width: size.width, height: size.height }, hasTouch: size.touch, isMobile: size.touch });
      try {
        await page.setContent(WIKI, { waitUntil: "load" });
        const got = await tabAndScroll(page, ".md-table");
        expect(got.focused, "Tab reaches the table").toBe(true);
        expect(got.outlineStyle, "the focus ring is drawn").not.toBe("none");
        expect(parseFloat(got.outlineWidth)).toBeGreaterThan(0);
        expect(await page.evaluate(() => document.querySelector(".md-table")?.getAttribute("role"))).toBe("region");
        expect(await page.evaluate(() => document.querySelector(".md-table")?.getAttribute("aria-label"))).toBeTruthy();
        expect(await page.evaluate(unreachable), "no sideways scroll area is out of keyboard reach").toEqual([]);
        if (size.width <= 390) {
          expect(got.scrolls, "the table really scrolls sideways on a phone").toBe(true);
          expect(got.after, "ArrowRight scrolls the focused table").toBeGreaterThan(got.left);
        }
      } finally {
        await page.close();
      }
    }, 60_000);

    it(`${size.name}: every table of the Workflow report is a named region that Tab reaches`, async () => {
      const page = await browser!.newPage({ viewport: { width: size.width, height: size.height }, hasTouch: size.touch, isMobile: size.touch });
      try {
        await stubApi(page, api);
        await page.goto(`${server!.resolvedUrls.local[0]}#workflow/c1`, { waitUntil: "networkidle" });
        await page.waitForSelector("#roles .table-wrap", { timeout: 15_000 });
        const labels = await page.evaluate(() => Array.from(document.querySelectorAll(".table-wrap")).map((e) => `${e.getAttribute("role")}:${e.getAttribute("tabindex")}:${e.getAttribute("aria-label")}`));
        expect(labels.length, "the report draws its tables").toBeGreaterThanOrEqual(5);
        for (const l of labels) expect(l, "each table wrapper is a focusable named region").toMatch(/^region:0:.+, table, scrolls sideways$/);
        expect(await page.evaluate(unreachable), "no sideways scroll area is out of keyboard reach").toEqual([]);
        for (const id of ["trend", "roles", "handoffs"]) {
          const got = await tabAndScroll(page, `#${id} .table-wrap`);
          expect(got.focused, `Tab reaches the ${id} table`).toBe(true);
          expect(got.outlineStyle, `the ${id} focus ring is drawn`).not.toBe("none");
          expect(parseFloat(got.outlineWidth)).toBeGreaterThan(0);
          if (got.scrolls) expect(got.after, `ArrowRight scrolls the ${id} table ${got.dbg}`).toBeGreaterThan(got.left);
        }
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
