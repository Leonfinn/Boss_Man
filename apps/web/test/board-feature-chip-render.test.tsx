import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";

// BOS-3600: a Board card's "Feature" chip cut even a 14-character name ("Changelog page" → "Changelog p…") in the
// 200 px lane, and a touch screen has no tooltip. The name now wraps. Rendered with the real styles.css in Chromium
// at the owner's widths (1667, 1550) and a phone (390); the lane is pinned at its 200 px minimum, the narrowest it gets.
// The markup is the chip as Board.tsx's TicketCard writes it (TicketCard isn't exported).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = { newPage: (opts?: { viewport?: { width: number; height: number } }) => Promise<Page>; close: () => Promise<void> };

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

const names = ["Changelog page", "Faster home page", "Sign-up that works on phones", "Averyveryverylongfeaturenamewithnospacesatall"];
const scratch = process.env.BOSSMAN_SCRATCH;
const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><main class="main"><div class="board"><section class="lane" style="width:200px;box-sizing:border-box">${renderToStaticMarkup(
  <>
    {names.map((n) => (
      <article className="ticket" key={n}>
        <h3>Add the export button</h3>
        <span className="fchip" title={n}>
          <b>Feature</b>
          <span>{n}</span>
        </span>
      </article>
    ))}
  </>,
)}</section></div></main></body></html>`;

describe.skipIf(!browser)("Board card feature chip in a real browser (BOS-3600)", () => {
  for (const width of [1667, 1550, 390]) {
    it(`${width}px: every feature name shows in full inside its card`, async () => {
      const page = await browser!.newPage({ viewport: { width, height: 800 } });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(() =>
          Array.from(document.querySelectorAll("article.ticket")).map((card) => {
            const c = card.getBoundingClientRect();
            const chip = card.querySelector(".fchip")!.getBoundingClientRect();
            const badge = card.querySelector(".fchip b")!.getBoundingClientRect();
            const name = card.querySelector(".fchip > span") as HTMLElement;
            const n = name.getBoundingClientRect();
            return {
              text: name.innerText,
              cut: name.scrollWidth - name.clientWidth,
              nameInsideChip: n.left >= chip.left - 1 && n.right <= chip.right + 1 && n.bottom <= chip.bottom + 1,
              chipInsideCard: chip.left >= c.left - 1 && chip.right <= c.right + 1,
              badgeOnFirstLine: Math.abs(badge.top - n.top) <= 3,
              badgeWidth: badge.width,
            };
          }),
        );
        expect(got.map((g) => g.text)).toEqual(names);
        for (const g of got) {
          expect(g.cut, g.text).toBeLessThanOrEqual(0);
          expect(g.nameInsideChip, g.text).toBe(true);
          expect(g.chipInsideCard, g.text).toBe(true);
          expect(g.badgeOnFirstLine, g.text).toBe(true);
          // The "Feature" badge keeps its width rather than being squeezed by a long name.
          expect(g.badgeWidth, g.text).toBeGreaterThan(40);
        }
        if (scratch) await page.screenshot({ path: `${scratch}/board-feature-chip-${width}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
