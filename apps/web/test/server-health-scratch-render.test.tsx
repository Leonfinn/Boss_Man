import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { BiggestScratch } from "../src/pages/settings/System";
import { contentEdgeProblems } from "./content-edge";

// A rendering check of the Server health "kept scratch over the ceiling" line (BOS-4051). The line names the
// tickets whose worked files on the runner are over 5 GiB, so the owner can see which ticket is big; it is a
// single muted line like the biggest-tables one. This renders the real component with the real styles.css in
// a headless browser at the owner's two devices (Safari 1550 wide, the Brave foldable 1667×724) and a 390 px
// phone, with a long title and several tickets, and checks every named ticket and its size are on screen and
// the line stays inside the list, with nothing running off its container.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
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

const GB = 1024 ** 3;
const scratch = [
  { ticketId: "a", title: "OpenCode agent grows to 18–21 GB: reproduce it with a soak test and choose the version from the measurement", bytes: 23 * GB },
  { ticketId: "b", title: "Long proof run", bytes: 7 * GB },
];

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><ul data-testid="health-scratch-box">${renderToStaticMarkup(<BiggestScratch scratch={scratch} />)}</ul></main></body></html>`;

/** What the owner sees: the line's text and whether it sits inside the list. */
const read = () => {
  const box = document.querySelector('[data-testid="health-scratch-box"]') as HTMLElement | null;
  const line = box?.querySelector('[data-testid="health-scratch"]') as HTMLElement | null;
  const b = box?.getBoundingClientRect();
  const l = line?.getBoundingClientRect();
  return {
    text: line?.innerText ?? "",
    lineHeight: l ? l.height : 0,
    // The line sits inside the list and neither scrolls sideways.
    inside: !b || !l ? false : l.left >= b.left - 0.5 && l.right <= b.right + 0.5,
    overflow: box ? box.scrollWidth - box.clientWidth : 0,
    lineOverflow: line ? line.scrollWidth - line.clientWidth : 0,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Server health kept-scratch line in a real browser (BOS-4051)", () => {
  for (const d of devices) {
    it(`${d.name}: names each ticket and its size, and stays inside the list`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.text).toContain("over the 5.0 GB size limit");
        expect(got.text).toContain("OpenCode agent grows to 18–21 GB");
        expect(got.text).toContain("23.0 GB");
        expect(got.text).toContain("Long proof run (7.0 GB)");
        expect(got.text).toContain("a folder left untouched for a week is still removed");
        expect(got.inside).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        expect(got.lineOverflow).toBeLessThanOrEqual(1);
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: '[data-testid="health-scratch-box"]' })).toEqual([]);
      } finally {
        await page.close();
      }
    });
  }
});
