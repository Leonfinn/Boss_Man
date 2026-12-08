import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ModelTable, SpendTable, TopTicketsTable, type SpendData, type SpendModelRow, type SpendPrevious, type SpendRow } from "../src/pages/SpendReport";
import { contentEdgeProblems } from "./content-edge";

// BOS-3839: a rendering check that the Spend page's sideways-scrolling tables can be reached and scrolled by keyboard
// on a phone. At 390 px the split table and the top-tickets table are wider than the screen, so they scroll sideways;
// a keyboard user could not focus them to do so (axe: scrollable-region-focusable). Each wrapper now has tabIndex 0,
// so this renders the real components with the real styles.css in a headless browser at 390 px, and checks from the DOM
// and geometry, not class names: each wrapper is focusable, has a name for a screen reader, really overflows sideways,
// and scrolls when it has focus (so the arrow keys work). Every split the page shows is covered (agent, feature,
// project, model), with and without a previous period, because the five-column case is the wide one. Also checks each
// table's rows sit inside the table's content edge (BOS-3552), and a long ticket title/text is seeded to exercise a
// wrapped cell.
//
// The equivalent of axe's scrollable-region-focusable rule is asserted directly for every region: an element that
// scrolls sideways (overflow-x auto/scroll and really overflows) must have tabIndex >= 0 and a name. axe-core is not a
// project dependency, so this reads the same facts axe would, for each split, rather than pulling it in for one test.
//
// Skipped, not failed, where no browser is installed. The merge gate supplies the web build and a browser and fails a
// skip in a file not listed in this package's skipped-tests.txt, so this runs there, as the other *-render tests do.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  keyboard: { press: (key: string) => Promise<void> };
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

// Real-looking names run long, so every split's table is wider than a 390 px phone even without a previous period
// (the plain agent/feature/project tables fitted with short made-up names, which hid the axis in round one).
const agent = "Wallace - Background Developer";
const feature = "Spend page on a phone: make the two tables reachable by keyboard";
const project = "Development and the Boss Man website release";
const row = (a: string, f: string, p: string, micros: number): SpendRow => ({
  date: "2026-12-06",
  agentId: `a-${a}`,
  agent: a,
  featureId: `f-${f}`,
  feature: f,
  projectId: `p-${p}`,
  project: p,
  tickets: 1,
  micros,
});
const data: SpendData = {
  timeZone: "Europe/London",
  days: ["2026-12-06"],
  rows: [row(agent, feature, project, 7_000_000), row("Ann", "Search box", "Site", 4_000_000)],
  totalMicros: 11_000_000,
  previous: {
    days: 7,
    totalMicros: 10_000_000,
    agents: [{ key: agent, name: agent, micros: 6_000_000 }],
    features: [{ key: feature, name: feature, micros: 6_000_000 }],
    projects: [{ key: project, name: project, micros: 6_000_000 }],
    models: [],
  },
  topTickets: [{ ticketId: "t1", ref: "BOS-1", title: "A ticket whose title is long enough to push the table past the phone screen", state: "done", feature: "Search box", micros: 9_000_000, runs: 4 }],
};
// A long model name, real-looking token columns, and a previous period: together wider than a 390 px phone, so the
// model table overflows too (the earlier version seeded one short row and claimed it could not).
const models: SpendModelRow[] = [
  { date: "2026-12-06", model: "some-long-model-name-that-overflows-the-phone", micros: 9_000_000, planMicros: 0, payMicros: 9_000_000, runs: 4, inputTokens: 1_234_567, outputTokens: 5_432_100, cacheReadTokens: 100, cacheWriteTokens: 50 },
];
const modelPrevious: SpendPrevious = {
  days: 7,
  totalMicros: 8_000_000,
  agents: [],
  features: [],
  projects: [],
  models: [{ key: "some-long-model-name-that-overflows-the-phone", name: "some-long-model-name-that-overflows-the-phone", micros: 8_000_000 }],
};

// The real shell: .app > main, whose phone padding (20px 16px 40px at <=640px) insets the cards from the screen edge,
// so a focus ring that reaches a few px outside a card stays on screen, as it does in the app.
const page = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div class="app"><main><div class="page-head"><div><p class="label">Boss Man Co</p><h1>Spend</h1></div></div>${body}</main></div></body></html>`;

const read = () => {
  const wraps = Array.from(document.querySelectorAll('[role="region"]')) as HTMLElement[];
  return wraps.map((el) => {
    const box = el.getBoundingClientRect();
    const main = (el.closest("main") as HTMLElement).getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      label: el.getAttribute("aria-label"),
      tabIndex: el.tabIndex,
      right: box.right,
      mainRight: main.right,
      overflowX: cs.overflowX,
      overflow: el.scrollWidth - el.clientWidth,
      before: el.scrollLeft,
    };
  });
};

// True once the region at `index` has keyboard focus (checked in the page).
const regionIsFocused = (index: number) => document.activeElement === document.querySelectorAll('[role="region"]')[index];

// Read the ring on the focused region and scroll it to the far right. The region already has focus from a real Tab
// press, so :focus-visible matches as it would for a keyboard user (a programmatic .focus() is not the same).
const readFocusAndScrollRight = (index: number) => {
  const el = document.querySelectorAll('[role="region"]')[index] as HTMLElement;
  const ring = getComputedStyle(el);
  const box = el.getBoundingClientRect();
  const w = parseFloat(ring.outlineWidth);
  const off = parseFloat(ring.outlineOffset) || 0;
  el.scrollLeft = el.scrollWidth;
  return {
    scrollLeft: el.scrollLeft,
    outlineStyle: ring.outlineStyle,
    outlineWidth: w,
    // The ring is drawn around the box's border edge, grown by the outline width and offset. It must stay on screen:
    // anything past the viewport edge is clipped and the user cannot see where focus is.
    ringRight: box.right + w + off,
    ringLeft: box.left - w - off,
    viewportRight: document.documentElement.clientWidth,
  };
};

const phone = { width: 390, height: 844 };

// Every split the page can show, with and without a previous period. The five-column split (with a previous period) is
// the one the walk found scrolling at 390 px, as is top-tickets and the model table once its token columns and a long
// model name are real. A three-column split without a previous period wraps its text and fits, so it is not asserted to
// overflow; it is still rendered so the fix (focusable, named) is checked for every split, not just the wide one.
const cases = [
  { name: "split-agent-previous", body: renderToStaticMarkup(<SpendTable data={data} by="agent" />), scrolls: true },
  { name: "split-agent", body: renderToStaticMarkup(<SpendTable data={{ ...data, previous: undefined }} by="agent" />), scrolls: false },
  { name: "split-feature-previous", body: renderToStaticMarkup(<SpendTable data={data} by="feature" />), scrolls: true },
  { name: "split-feature", body: renderToStaticMarkup(<SpendTable data={{ ...data, previous: undefined }} by="feature" />), scrolls: false },
  { name: "split-project-previous", body: renderToStaticMarkup(<SpendTable data={data} by="project" />), scrolls: true },
  { name: "split-project", body: renderToStaticMarkup(<SpendTable data={{ ...data, previous: undefined }} by="project" />), scrolls: false },
  { name: "model-previous", body: renderToStaticMarkup(<ModelTable models={models} previous={modelPrevious} />), scrolls: true },
  { name: "top-tickets", body: renderToStaticMarkup(<TopTicketsTable data={data} />), scrolls: true },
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
        // The axe scrollable-region-focusable equivalent, per split: a sideways scroller must be focusable and named.
        if (got!.overflowX === "auto" || got!.overflowX === "scroll") {
          expect(got!.tabIndex, "a sideways scroller is reachable by Tab").toBeGreaterThanOrEqual(0);
          expect(got!.label, "a sideways scroller has a name").toBeTruthy();
        }
        // Reach the region the way a keyboard user does: real Tab presses, so :focus-visible applies.
        await p.evaluate(() => (document.body as HTMLElement).focus());
        let focused = false;
        for (let i = 0; i < 40 && !focused; i++) {
          await p.keyboard.press("Tab");
          focused = (await p.evaluate(regionIsFocused, 0))!;
        }
        expect(focused, "the wrapper takes focus by Tab").toBe(true);
        const ring = (await p.evaluate(readFocusAndScrollRight, 0))!;
        // A focus ring shows the keyboard user where they are: the global :focus-visible rule draws one.
        expect(ring.outlineStyle).not.toBe("none");
        expect(ring.outlineWidth).toBeGreaterThan(0);
        // The ring is not clipped by the screen edge.
        expect(ring.ringRight).toBeLessThanOrEqual(ring.viewportRight + 1);
        expect(ring.ringLeft).toBeGreaterThanOrEqual(-1);
        if (c.scrolls) {
          // A sideways scroller takes the focus; the arrow keys then reach it only if it really overflows. Assert the
          // overflow unconditionally, so a table that shrank to fit cannot silently skip the scroll assertion.
          expect(got!.overflow, "the table is wider than the phone").toBeGreaterThan(1);
          expect(ring.scrollLeft, "focusing the region scrolls it sideways").toBeGreaterThan(0);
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
      await p.setContent(page(renderToStaticMarkup(<ModelTable models={models} previous={modelPrevious} />)), { waitUntil: "load" });
      const docOverflow = (await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))!;
      expect(docOverflow).toBeLessThanOrEqual(1);
    } finally {
      await p.close();
    }
  });
});
