import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { FilterHiddenLine } from "../src/pages/Decisions";

// BOS-3070: a project chip remembered in the browser hid a ticket's owner card while the page looked complete. The
// Decisions page now names the cards a filter keeps off it in an amber line with a Show all button. This renders
// that line with the real styles.css in a headless browser at the owner's two devices (Safari 1550 wide, the Brave
// foldable 1667×724) and a phone width, and checks the words are on screen, the button is visible and inside the
// line, and nothing runs off it. Skipped, not failed, where no browser is installed (CI's web-browser job has one).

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

// Opt-in proof: with BOSSMAN_SCRATCH set, a full-page screenshot per device. Never a repo file.
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `decisions-filter-hidden-${name}.png`) : null);

const noop = () => {};
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(
  <>
    <FilterHiddenLine count={1} filterName={'"Company-wide"'} onShowAll={noop} />
    <FilterHiddenLine count={12} filterName={'"Boss Man Website" and "permission"'} onShowAll={noop} />
    <FilterHiddenLine count={0} filterName={'"Development"'} onShowAll={noop} />
  </>,
)}</main></body></html>`;

const read = () =>
  [...document.querySelectorAll('[data-testid="filter-hidden"]')].map((p) => {
    const el = p as HTMLElement;
    const box = el.getBoundingClientRect();
    const b = el.querySelector("button")!.getBoundingClientRect();
    return {
      text: el.innerText.replace(/\s+/g, " ").trim(),
      buttonVisible: b.width > 0 && b.height > 0,
      buttonInside: b.left >= box.left - 0.5 && b.right <= box.right + 0.5 && b.top >= box.top - 0.5 && b.bottom <= box.bottom + 0.5,
      overflow: el.scrollWidth - el.clientWidth,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Decisions: the line naming cards a filter hides (BOS-3070)", () => {
  for (const d of devices) {
    it(`${d.name}: says how many cards are hidden by which filter, with a visible Show all`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        // A count of 0 draws nothing.
        expect(got).toHaveLength(2);
        expect(got[0]!.text).toBe('1 more card not shown: the "Company-wide" filter is on. Show all');
        expect(got[1]!.text).toBe('12 more cards not shown: the "Boss Man Website" and "permission" filter is on. Show all');
        for (const line of got) {
          expect(line.buttonVisible).toBe(true);
          expect(line.buttonInside).toBe(true);
          expect(line.overflow).toBeLessThanOrEqual(1);
          expect(line.pageOverflow).toBeLessThanOrEqual(1);
        }
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
