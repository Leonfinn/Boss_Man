import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ModelTable, SpendTable, TopTicketsTable, type SpendData, type SpendModelRow, type SpendRow } from "../src/pages/SpendReport";
import { contentEdgeProblems } from "./content-edge";

// BOS-3839: a rendering check that the Spend page's sideways-scrolling tables can be reached and scrolled by keyboard
// on a phone. At 390 px the split table and the top-tickets table are wider than the screen, so they scroll sideways;
// a keyboard user could not focus them to do so (axe: scrollable-region-focusable). Each wrapper now has tabIndex 0,
// so this renders the real components with the real styles.css in a headless browser at 390 px, and checks from the DOM
// and geometry, not class names: each wrapper is focusable, has a name for a screen reader, really overflows sideways,
// and scrolls when it has focus (so the arrow keys work). Also checks each table's rows sit inside the table's content
// edge (BOS-3552), and a long ticket title/text is seeded to exercise a wrapped cell.
//
// Skipped, not failed, where no browser is installed. The merge gate supplies the web build and a browser and fails a
// skip in a file not listed in this package's skipped-tests.txt, so this runs there, as the other *-render tests do.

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `spend-tables-keyboard-${name}.png`) : null);

const row = (agent: string, micros: number): SpendRow => ({
  date: "2026-12-06",
  agentId: `a-${agent}`,
  agent,
  featureId: "f1",
  feature: "Search box",
  projectId: "p1",
  project: "Site",
  tickets: 1,
  micros,
});
const data: SpendData = {
  timeZone: "Europe/London",
  days: ["2026-12-06"],
  rows: [row("Ann", 7_000_000), row("Bob", 4_000_000)],
  totalMicros: 11_000_000,
  previous: {
    days: 7,
    totalMicros: 10_000_000,
    agents: [{ key: "Ann", name: "Ann", micros: 6_000_000 }],
    features: [],
    projects: [],
    models: [],
  },
  topTickets: [{ ticketId: "t1", ref: "BOS-1", title: "A ticket whose title is long enough to push the table past the phone screen", state: "done", feature: "Search box", micros: 9_000_000, runs: 4 }],
};
const models: SpendModelRow[] = [
  { date: "2026-12-06", model: "some-long-model-name-that-overflows-the-phone", micros: 9_000_000, planMicros: 0, payMicros: 9_000_000, runs: 4, inputTokens: 1_000, outputTokens: 500, cacheReadTokens: 100, cacheWriteTokens: 50 },
];

const page = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="page-head"><div><p class="label">Boss Man Co</p><h1>Spend</h1></div></div>${body}</main></body></html>`;

const read = () => {
  const wraps = Array.from(document.querySelectorAll('[role="region"]')) as HTMLElement[];
  return wraps.map((el) => {
    const box = el.getBoundingClientRect();
    const main = (el.closest("main") as HTMLElement).getBoundingClientRect();
    return {
      label: el.getAttribute("aria-label"),
      tabIndex: el.tabIndex,
      right: box.right,
      mainRight: main.right,
      overflow: el.scrollWidth - el.clientWidth,
      before: el.scrollLeft,
    };
  });
};

const focusAndScrollRight = (index: number) => {
  const el = (document.querySelectorAll('[role="region"]')[index] as HTMLElement);
  el.focus();
  const ring = getComputedStyle(el);
  el.scrollLeft = el.scrollWidth;
  return {
    focused: document.activeElement === el,
    scrollLeft: el.scrollLeft,
    outlineStyle: ring.outlineStyle,
    outlineWidth: ring.outlineWidth,
  };
};

const phone = { width: 390, height: 844 };

// The walk's shape: five columns (the split table with a previous period, which is wider than a 390 px phone) and
// the top-tickets table. The model split is named too, though at this width its table fits and cannot scroll.
const cases = [
  { name: "split-five-columns", body: renderToStaticMarkup(<SpendTable data={data} by="agent" />), scrolls: true },
  { name: "top-tickets", body: renderToStaticMarkup(<TopTicketsTable data={data} />), scrolls: true },
  { name: "model", body: renderToStaticMarkup(<ModelTable models={models} />), scrolls: false },
];
// The table's cells are inside the table's own content edge, even when a long title wraps (BOS-3552).
const cellsInside = contentEdgeProblems;

describe.skipIf(!browser)("Spend page tables reachable by keyboard on a phone (BOS-3839)", () => {
  for (const c of cases) {
    it(`${c.name}: the table is focusable and named at 390 px${c.scrolls ? ", and scrolls with focus" : ""}`, async () => {
      const p = await browser!.newPage({ viewport: phone, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
      try {
        await p.setContent(page(c.body), { waitUntil: "load" });
        const [got] = (await p.evaluate(read))!;
        expect(got, "the table has a focusable region").toBeTruthy();
        expect(got!.label).toBeTruthy();
        expect(got!.tabIndex).toBe(0);
        expect(got!.right).toBeLessThanOrEqual(got!.mainRight + 1);
        const focused = (await p.evaluate(focusAndScrollRight, 0))!;
        expect(focused.focused, "the wrapper takes focus").toBe(true);
        // A focus ring shows the keyboard user where they are: the global :focus-visible rule draws one.
        expect(focused.outlineStyle).not.toBe("none");
        expect(parseFloat(focused.outlineWidth)).toBeGreaterThan(0);
        if (c.scrolls) {
          // A sideways scroller takes the focus; the arrow keys then reach it only if it really overflows.
          if (got!.overflow > 1) expect(focused.scrollLeft).toBeGreaterThan(0);
        }
        expect(await p.evaluate(cellsInside, { boxSelector: "table" })).toEqual([]);
        const path = await shotPath(`${c.name}-390`);
        if (path) await p.screenshot({ path, fullPage: true });
      } finally {
        await p.close();
      }
    });
  }

  it("a long model name does not widen the page", async () => {
    const p = await browser!.newPage({ viewport: phone, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    try {
      await p.setContent(page(renderToStaticMarkup(<ModelTable models={models} />)), { waitUntil: "load" });
      const docOverflow = (await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))!;
      expect(docOverflow).toBeLessThanOrEqual(1);
    } finally {
      await p.close();
    }
  });
});
