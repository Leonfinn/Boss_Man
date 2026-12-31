import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ProjectMonthTable, type ProjectMonth } from "../src/components/ProjectMonthlyTrend";
import { launch, openApp, startVite } from "./real-page";

// BOS-3630, from the BOS-3620 accessibility walk at 390 px: the "Spend by month" table scrolls sideways but a
// keyboard user could not reach it, and the Board's Watchdog health pill was 21 px tall (under the 24 px target
// minimum). This renders the real component with the real styles.css in headless Chromium at a 390 px phone and
// the owner's recorded desktop profiles, and opens the real Board through the app's own Vite server, so what is
// measured is what the owner gets. Skipped, not failed, where no browser or Vite is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

const months: ProjectMonth[] = ["2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11"].map((month, i) => ({
  month,
  paygMicros: i * 1_000_000,
  planMicros: i === 5 ? 2_500_000 : 0,
  runs: i,
}));

const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const skip = !browser || !server;

// The real component inside the page, plus the tip's "Got it" (same class as the real tip button) so its 24 px
// target is measured against the real stylesheet too. BOS-4144: the month-by-month table moved to ProjectMonthTable, so
// it is rendered here inside the same "Spend by month" section the trend draws, to keep this keyboard-scroll check.
const HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } main { padding: 16px; }
</style></head><body><main><section aria-label="Spend by month" style="margin-top:16px">${renderToStaticMarkup(<ProjectMonthTable months={months} />)}</section>
<div class="shortcuts-tip-actions"><button type="button" class="linkish">Got it</button></div></main></body></html>`;

// The owner's screens from the devices tool, plus the 390 px phone the walk used. Width is what matters here.
const sizes = [
  { name: "phone 390", width: 390, height: 844, touch: true },
  { name: "Brave 1667", width: 1667, height: 724, touch: true },
  { name: "Safari 1550", width: 1550, height: 1594, touch: false },
] as const;

describe.skipIf(skip)("BOS-3630 phone-width accessibility render check", () => {
  for (const size of sizes) {
    it(`${size.name}: the spend table is a keyboard stop and its sideways scroll stays inside the page`, async () => {
      const page = await browser!.newPage({ viewport: { width: size.width, height: size.height }, hasTouch: size.touch, isMobile: size.touch });
      try {
        await page.setContent(HTML, { waitUntil: "load" });
        const m = await page.evaluate(() => {
          const section = document.querySelector('section[aria-label="Spend by month"]') as HTMLElement | null;
          const el = section?.querySelector<HTMLElement>('[role="region"]') ?? null;
          if (el) el.focus();
          return {
            found: !!el,
            role: el?.getAttribute("role") ?? null,
            label: el?.getAttribute("aria-label") ?? null,
            tabIndex: el?.tabIndex ?? null,
            scrolls: el ? el.scrollWidth > el.clientWidth + 1 : false,
            scrollWidth: el?.scrollWidth ?? 0,
            clientWidth: el?.clientWidth ?? 0,
            scrollLeft: el?.scrollLeft ?? 0,
            focused: document.activeElement === el,
            pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          };
        });
        expect(m.found, "the table sits in a named region").toBe(true);
        expect(m.role).toBe("region");
        expect(m.label).toBeTruthy();
        expect(m.tabIndex, "tabIndex 0 makes it a keyboard stop").toBe(0);
        expect(m.focused, "the region takes focus when moved to").toBe(true);
        // The overflow is inside the scroll box, not the page.
        expect(m.pageOverflow, "the sideways scroll does not widen the page").toBeLessThanOrEqual(0);

        if (size.width <= 390) {
          expect(m.scrolls, `it really scrolls sideways (${m.scrollWidth} > ${m.clientWidth})`).toBe(true);
          // A keyboard user can move it: arrow keys on the focused scroller move it sideways.
          for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowRight");
          // Chromium animates keyboard scrolling, so on a slow machine (BOS-3882: GitHub's runner) the first read
          // can still be the old position. Wait for the scroll to arrive, with a deadline; a region that never
          // moves still fails here.
          const start = m.scrollLeft;
          const moved = await page
            .waitForFunction((from: number) => (document.querySelector('[role="region"]') as HTMLElement).scrollLeft > from, start, { timeout: 15_000 })
            .then(() => true, () => false);
          const after = await page.evaluate(() => (document.querySelector('[role="region"]') as HTMLElement).scrollLeft);
          expect(moved, "ArrowRight scrolls the focused region").toBe(true);
          expect(after, "ArrowRight scrolls the focused region").toBeGreaterThan(start);
        }
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  it("makes the tip's Got it button at least 24 px tall", async () => {
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      await page.setContent(HTML, { waitUntil: "load" });
      const box = await page.evaluate(() => {
        const r = (document.querySelector(".shortcuts-tip-actions .linkish") as HTMLElement).getBoundingClientRect();
        return { width: r.width, height: r.height };
      });
      expect(box.height, `Got it is ${box.height} px tall`).toBeGreaterThanOrEqual(24);
    } finally {
      await page.close();
    }
  }, 60_000);

  for (const size of sizes) {
    it(`${size.name}: the Board's Watchdog health pill is at least 24 px in both directions`, async () => {
      const page = await openApp(browser!, server!, { width: size.width, height: size.height, hasTouch: size.touch, sideCollapsed: size.width < 640, hash: "#board/p1" });
      try {
        const box = await page.evaluate(() => {
          const el = document.querySelector('a.tag[href^="#/scrum-master/"]') as HTMLElement | null;
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { width: r.width, height: r.height, text: el.textContent?.trim() };
        });
        expect(box, "the Watchdog health pill is on the board").not.toBeNull();
        expect(box!.height, `the pill is ${box!.height} px tall`).toBeGreaterThanOrEqual(24);
        expect(box!.width).toBeGreaterThanOrEqual(24);
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
