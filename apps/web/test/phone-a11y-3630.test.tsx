import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ProjectMonthlyTrend, type ProjectMonth } from "../src/components/ProjectMonthlyTrend";
import { launch, openApp, startVite } from "./real-page";

// BOS-3630, from the BOS-3620 accessibility walk at 390 px: the "Spend by month" table scrolls sideways but a
// keyboard user could not reach it, and the Board's Watchdog health pill was 21 px tall (under the 24 px target
// minimum). This renders the real component with the real styles.css in headless Chromium at 390 px and opens the
// real Board through the app's own Vite server, so what is measured is what the owner gets. Skipped, not failed,
// where no browser or Vite is installed (the runner and CI have both).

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

// The real component inside a phone-width column, plus the tip's "Got it" (same class as the real tip button)
// so its 24 px target is measured against the real stylesheet too.
const HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
body { margin: 0; } main { padding: 16px; max-width: 390px; }
</style></head><body><main>${renderToStaticMarkup(<ProjectMonthlyTrend months={months} capMicros={null} />)}
<div class="shortcuts-tip-actions"><button type="button" class="linkish">Got it</button></div></main></body></html>`;

describe.skipIf(skip)("BOS-3630 phone-width accessibility at 390 px", () => {
  it("makes the Spend by month table reachable and scrollable by keyboard", async () => {
    const page = await browser!.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    try {
      await page.setContent(HTML, { waitUntil: "load" });
      const before = await page.evaluate(() => {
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
        };
      });
      expect(before.found, "the table sits in a named region").toBe(true);
      expect(before.role).toBe("region");
      expect(before.label).toBeTruthy();
      expect(before.tabIndex, "tabIndex 0 makes it a keyboard stop").toBe(0);
      expect(before.focused, "the region takes focus when moved to").toBe(true);
      expect(before.scrolls, `it really scrolls sideways (${before.scrollWidth} > ${before.clientWidth})`).toBe(true);

      // A keyboard user can now move it: an arrow key on the focused scroller moves it sideways.
      for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowRight");
      const after = await page.evaluate(() => (document.querySelector('[role="region"]') as HTMLElement).scrollLeft);
      expect(after, "ArrowRight scrolls the focused region").toBeGreaterThan(before.scrollLeft);
    } finally {
      await page.close();
    }
  }, 60_000);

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

  it("makes the Board's Watchdog health pill at least 24 px in both directions", async () => {
    const page = await openApp(browser!, server!, { width: 390, height: 844, hasTouch: true, sideCollapsed: true, hash: "#board/p1" });
    try {
      const box = await page.evaluate(() => {
        const el = document.querySelector('a[aria-label="Watchdog health"]') as HTMLElement | null;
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
});
