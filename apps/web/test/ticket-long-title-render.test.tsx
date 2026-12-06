import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";

// BOS-3582: a ticket whose title has a long word with no spaces (a file path, a link) ran past the right edge and gave the
// whole page a sideways scrollbar. This lays the page heading out with the real styles.css, with the buttons beside it
// and the side panel under it, in a headless browser at the owner's two devices and the 390 and 380 phones, and checks the
// title stays inside the screen, the page doesn't grow sideways, and the buttons and side panel are still on screen.
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  screenshot: (opts: { path: string }) => Promise<unknown>;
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

const longWord = "LongUnbrokenTitle" + "abcdefghij".repeat(15);
const titles = { "one long word": longWord, "a path": "Fix /home/example/projects/very/deeply/nested/folder/structure/with/many/parts/and/a/file/name_that_never_breaks_anywhere.ts", "short title": "A short ticket title" };

const html = (title: string) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div class="app"><main class="main">` +
  `<header class="page-head"><div><p class="label"><a href="#/board/p1">Fernleaf</a> · task · FERN-18</p><h1 id="t"></h1></div>` +
  `<div style="display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap;justify-content:flex-end"><button class="btn" id="dl">Download</button><button class="btn" id="cp">Copy link</button></div></header>` +
  `<div class="ticket-layout"><div class="ticket-main"><div class="card">Description</div></div><aside class="ticket-props card" id="side">Properties</aside></div>` +
  `</main></div><script>document.getElementById("t").textContent = ${JSON.stringify(title)};</script></body></html>`;

const read = () => {
  const box = (id: string) => document.getElementById(id)!.getBoundingClientRect();
  const t = box("t");
  const w = window.innerWidth;
  const inside = (r: DOMRect) => r.left >= -0.5 && r.right <= w + 0.5;
  return {
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    titleInside: inside(t),
    titleRight: t.right,
    dlInside: inside(box("dl")),
    cpInside: inside(box("cp")),
    sideInside: inside(box("side")),
    titleHeight: t.height,
  };
};

const devices = [
  { name: "brave-1667", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
  { name: "phone-380", viewport: { width: 380, height: 800 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("the ticket page heading with a long unbroken title in a real browser (BOS-3582)", () => {
  it("the stylesheet lets the heading break inside a word", () => {
    expect(css).toMatch(/\.page-head h1 \{[^}]*overflow-wrap: anywhere/);
  });

  for (const d of devices) {
    for (const [label, title] of Object.entries(titles)) {
      it(`${d.name}, ${label}: the title wraps inside the screen and the page does not grow sideways`, async () => {
        const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
        try {
          await page.setContent(html(title), { waitUntil: "load" });
          const got = await page.evaluate(read);
          expect(got.pageOverflow).toBeLessThanOrEqual(1);
          expect(got.titleInside).toBe(true);
          expect(got.dlInside).toBe(true);
          expect(got.cpInside).toBe(true);
          expect(got.sideInside).toBe(true);
          if (scratch && label === "one long word") await page.screenshot({ path: `${scratch}/ticket-long-title-${d.name}.png` });
        } finally {
          await page.close();
        }
      });
    }
  }
});
