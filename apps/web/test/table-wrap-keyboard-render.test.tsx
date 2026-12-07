import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";

// BOS-3891: the .table-wrap boxes on Runs, Agents, Funding, Secrets, Engagements and Features scroll sideways on a
// phone, so a keyboard user must be able to focus them (axe: scrollable-region-focusable). Part 1 reads each page's
// source and requires every .table-wrap to carry tabIndex, role="region" and a name. Part 2 lays the same markup out
// with the real styles.css in Chromium at 390 px: Tab reaches the box, the ring is drawn, ArrowRight scrolls it.
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const here = (p: string) => new URL(p, import.meta.url);
const css = readFileSync(here("../src/styles.css"), "utf8");

const PAGES: Record<string, number> = { Runs: 3, Agents: 1, Funding: 1, Secrets: 1, Engagements: 2, Features: 1 };

describe("every .table-wrap on the six pages is a named, focusable region", () => {
  for (const [page, count] of Object.entries(PAGES)) {
    it(`${page}: ${count} wrapper(s)`, () => {
      const src = readFileSync(here(`../src/pages/${page}.tsx`), "utf8");
      const tags = src.match(/<div className="table-wrap"[^>]*>/g) ?? [];
      expect(tags.length).toBe(count);
      for (const tag of tags) {
        expect(tag).toContain("tabIndex={0}");
        expect(tag).toContain('role="region"');
        expect(tag).toMatch(/aria-label=("[^"]+"|\{[^}]+\})/);
      }
      expect(src.match(/className="table-wrap"/g)?.length).toBe(count);
    });
  }
});

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  keyboard: { press: (k: string) => Promise<void> };
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number } }) => Promise<Page>;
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

const cell = (n: number) => `<td>${"value".repeat(8)}-${n}</td>`;
const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body>
<main><div class="table-wrap" tabindex="0" role="region" aria-label="Team record"><table>
<thead><tr>${Array.from({ length: 8 }, (_, i) => `<th scope="col">Column ${i}</th>`).join("")}</tr></thead>
<tbody><tr>${Array.from({ length: 8 }, (_, i) => cell(i)).join("")}</tr></tbody></table></div></main></body></html>`;

describe.skipIf(!browser)("a sideways-scrolling .table-wrap works from the keyboard at 390 px", () => {
  it("Tab reaches it, the ring is drawn, ArrowRight scrolls it", async () => {
    const page = await browser!.newPage({ viewport: { width: 390, height: 800 } });
    try {
      await page.setContent(html, { waitUntil: "load" });
      const overflows = await page.evaluate(() => {
        const w = document.querySelector(".table-wrap") as HTMLElement;
        return w.scrollWidth > w.clientWidth;
      });
      expect(overflows).toBe(true);
      await page.keyboard.press("Tab");
      const state = await page.evaluate(() => {
        const w = document.querySelector(".table-wrap") as HTMLElement;
        const cs = getComputedStyle(w);
        return { focused: document.activeElement === w, outline: cs.outlineStyle, width: parseFloat(cs.outlineWidth), name: w.getAttribute("aria-label") };
      });
      expect(state.focused).toBe(true);
      expect(state.outline).not.toBe("none");
      expect(state.width).toBeGreaterThan(0);
      expect(state.name).toBeTruthy();
      await page.keyboard.press("ArrowRight");
      // Scrolling is smooth or instant depending on the browser: wait for the position to move, with a deadline.
      const deadline = Date.now() + 5000;
      let left = 0;
      while (Date.now() < deadline) {
        left = await page.evaluate(() => (document.querySelector(".table-wrap") as HTMLElement).scrollLeft);
        if (left > 0) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(left).toBeGreaterThan(0);
    } finally {
      await page.close();
    }
  });
});
