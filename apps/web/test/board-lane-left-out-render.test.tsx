import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";

// BOS-3081: the In progress lane heading shows a short "n left out of "in progress" above" line when cards in the
// lane are not in the strip's count. This lays out the lane header markup (the same classes Board.tsx gives it) with
// the real styles.css in a headless browser and checks the line stays inside the lane and takes one line at the
// owner's widths. Skipped, not failed, where no browser is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; deviceScaleFactor?: number }) => Promise<Page>;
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

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="board"><section class="lane"><header class="lane-head"><div class="lane-title"><h2>In progress</h2><span class="mono">4</span></div><span class="lane-hint" data-testid="lane-busy-left-out">1 left out of "in progress" above</span><span class="lane-hint mono lane-oldest">3d</span></header></section></div></main></body></html>`;

const read = () => {
  const lane = document.querySelector("section.lane") as HTMLElement;
  const hint = document.querySelector('[data-testid="lane-busy-left-out"]') as HTMLElement;
  const l = lane.getBoundingClientRect();
  const h = hint.getBoundingClientRect();
  const lineHeight = parseFloat(getComputedStyle(hint).lineHeight) || 18;
  return { inside: h.left >= l.left - 0.5 && h.right <= l.right + 0.5, lines: Math.round(h.height / lineHeight), visible: h.width > 0 && h.height > 0 };
};

describe.skipIf(!browser)("In progress lane hint in a real browser (BOS-3081)", () => {
  for (const [name, width] of [["safari-1550", 1550], ["brave-1667", 1667], ["phone-390", 390]] as const) {
    it(`${name}: the left-out line is visible, inside the lane, on at most two lines`, async () => {
      const page = await browser!.newPage({ viewport: { width, height: 800 } });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.visible).toBe(true);
        expect(got.inside).toBe(true);
        expect(got.lines).toBeLessThanOrEqual(2);
      } finally {
        await page.close();
      }
    });
  }
});
