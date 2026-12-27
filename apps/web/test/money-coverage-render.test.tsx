import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ModelTable, SpendTable, type SpendModelRow, type SpendData } from "../src/pages/SpendReport";

// BOS-3381: a run-derived money total now shows its coverage inline ("$12.34 counted · 78 runs on … have no price: not
// counted", or "no price known: cost not counted"). That is longer than the old bare "$0.00", so this renders the real
// Spend and Model tables with the real styles.css and reads them in a headless browser at the owner's two devices and a
// 390 px phone. It checks the note is on screen and each figure stays inside its table cell, with no sideways scroll.
// Follows apps/web/test/merge-queue-held-render.test.tsx (BOS-1078). Skipped, not failed, where no browser is installed.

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

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `money-coverage-${name}.png`) : null);

const unpriced = { runs: 78, pricedRuns: 0, unpricedRuns: 78, unpricedModels: ["ollama/hf:moonshotai/kimi-k2-thinking"], unpricedTokens: 4_200_000 };
const data: SpendData = {
  timeZone: "Europe/London",
  days: ["2026-11-19", "2026-11-20"],
  rows: [{ date: "2026-11-20", agentId: "a1", agent: "Freddy", featureId: "f1", feature: "Search", projectId: "p1", project: "Site", tickets: 2, micros: 4_500_000 }],
  totalMicros: 4_500_000,
  pricedCoverage: { ...unpriced, pricedRuns: 2, unpricedRuns: 78 },
};
const models: SpendModelRow[] = [
  { date: "", model: "ollama/hf:moonshotai/kimi-k2-thinking", micros: 0, planMicros: 0, payMicros: 0, runs: 78, inputTokens: 4_200_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
  { date: "", model: "claude-sonnet", micros: 4_500_000, planMicros: 0, payMicros: 4_500_000, runs: 2, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
];

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div id="spend">${renderToStaticMarkup(<SpendTable data={data} by="agent" />)}</div><div id="models">${renderToStaticMarkup(<ModelTable models={models} modelCoverage={{ "ollama/hf:moonshotai/kimi-k2-thinking": unpriced }} />)}</div></main></body></html>`;

/** What the owner sees: the unpriced notes, and whether each table scrolls sideways or a cell runs past its box. */
const read = () => {
  const tables = [...document.querySelectorAll<HTMLElement>(".table-wrap")];
  return {
    innerWidth: window.innerWidth,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    notes: [...document.querySelectorAll<HTMLElement>('[data-testid="money-unpriced"]')].map((n) => n.innerText),
    tables: tables.map((t) => {
      const wrap = t.getBoundingClientRect();
      const cells = [...t.querySelectorAll<HTMLElement>("td, th")];
      const worstRight = Math.max(...cells.map((c) => c.getBoundingClientRect().right), wrap.right);
      return {
        overflow: t.scrollWidth - t.clientWidth,
        outside: worstRight - wrap.right,
        wrapLeft: wrap.left,
        wrapRight: wrap.right,
        cellsInScroll: cells.every((c) => c.getBoundingClientRect().right - wrap.left <= t.scrollWidth + 1),
      };
    }),
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("covered money figures in a real browser (BOS-3381)", () => {
  for (const d of devices) {
    it(`${d.name}: each run total carries its coverage and stays in its table`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        // The phone meta really sets the layout width (not the 980px default), so the narrow case is exercised.
        expect(got.innerWidth).toBe(d.viewport.width);
        // The note is on screen in words, not a bare $0.00.
        expect(got.notes.some((n) => n.includes("no price known: cost not counted"))).toBe(true);
        expect(got.notes.some((n) => n.includes("have no price: not counted"))).toBe(true);
        for (const t of got.tables) {
          if (d.viewport.width > 640) {
            // On desktop each table fits its wrap: no cell runs past it and the wrap does not scroll sideways.
            expect(t.outside).toBeLessThanOrEqual(1);
            expect(t.overflow).toBeLessThanOrEqual(1);
          } else {
            // On a phone a wide table scrolls inside its .table-wrap: the wrap stays inside the page, every cell lies
            // within the wrap's scrollable width, and the page itself never scrolls sideways.
            expect(t.wrapLeft).toBeGreaterThanOrEqual(-0.5);
            expect(t.wrapRight).toBeLessThanOrEqual(d.viewport.width + 0.5);
            expect(t.cellsInScroll).toBe(true);
          }
        }
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
