import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { FilterBar, PERIODS } from "../src/pages/MergeHistory";
import { contentEdgeProblems } from "./content-edge";

// A rendering check of the Merge history controls while the figures load (BOS-3840). Before the fix the
// whole page swapped for the loading text, so the period buttons vanished and a keyboard press on "30
// days" dropped focus back to the top. The controls now render above the loader, either way. This puts the
// real filter bar and the real styles.css in a headless browser at the owner's two devices (Safari 1550
// wide, the Brave foldable 1667×724) and a phone width, and checks the buttons stay on screen, one line
// tall, uncut, and never run off the page — the loading state sits below them, not over them.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `after-${name}.png`) : null);
const beforeShotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `before-${name}.png`) : null);

const head = (title: string, sub: string) => (
  <header className="page-head"><div><h1>{title}</h1><p className="sub">{sub}</p><p><a href="#/merge-queue/c1">Back to the Merge queue</a></p></div></header>
);
const bar = <FilterBar days={14} search="" onDays={() => {}} onSearch={() => {}} result="all" onResult={() => {}} repeat={false} onRepeat={() => {}} canDownload={false} onDownload={() => {}} />;
const loader = <div className="loader" role="status" aria-live="polite"></div>;

const page = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><main class="main">${body}</main></body></html>`;

// After the fix: the controls sit above the loading mark.
const afterHtml = page(renderToStaticMarkup(<>{head("Merge history", "App Co: every merge of the last 14 days.")}{bar}{loader}</>));
// Before the fix (for the before/after pair only): the whole page was the loading mark, so the controls vanished.
const beforeHtml = page(renderToStaticMarkup(<>{head("Merge history", "App Co: every merge of the last 14 days.")}{loader}</>));

/** What the owner sees of the filter bar, read from the rendered page. */
const read = () => {
  const bar = document.querySelector(".filters") as HTMLElement | null;
  const group = bar?.querySelector('[role="group"][aria-label="Period"]') as HTMLElement | null;
  const buttons = [...(group?.querySelectorAll("button") ?? [])].map((b) => {
    const r = b.getBoundingClientRect();
    return { text: (b as HTMLElement).innerText, left: r.left, right: r.right, top: r.top, height: r.height, width: r.width };
  });
  const barRect = bar?.getBoundingClientRect();
  const loader = document.querySelector(".loader") as HTMLElement | null;
  const loaderRect = loader?.getBoundingClientRect();
  return {
    buttons,
    barOverflow: bar ? bar.scrollWidth - bar.clientWidth : 0,
    // The loading mark sits below the controls, never over them.
    loaderBelow: !!barRect && !!loaderRect ? loaderRect.top >= barRect.bottom - 0.5 : false,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    viewWidth: document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("merge history controls while the figures load (BOS-3840)", () => {
  for (const d of devices) {
    it(`${d.name}: the period buttons stay on screen, one line, above the loading mark`, async () => {
      const shot = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        const beforePath = await beforeShotPath(d.name);
        if (beforePath) {
          await shot.setContent(beforeHtml, { waitUntil: "load" });
          await shot.screenshot({ path: beforePath, fullPage: true });
        }
        await shot.setContent(afterHtml, { waitUntil: "load" });
        const got = await shot.evaluate(read);

        expect(got.buttons.map((b) => b.text)).toEqual(PERIODS.map((p) => `${p} days`));
        for (const b of got.buttons) {
          expect(b.width).toBeGreaterThan(0);
          expect(b.height).toBeGreaterThan(0);
          expect(b.left).toBeGreaterThanOrEqual(0);
          expect(b.right).toBeLessThanOrEqual(got.viewWidth + 0.5);
        }
        expect(got.loaderBelow).toBe(true);
        expect(got.barOverflow).toBeLessThanOrEqual(1);
        expect(got.docOverflow).toBeLessThanOrEqual(1);
        // The controls keep their text inside the filter bar's padding (BOS-3552; docs/28).
        expect(await shot.evaluate(contentEdgeProblems, { boxSelector: ".filters" })).toEqual([]);
        const path = await shotPath(d.name);
        if (path) await shot.screenshot({ path, fullPage: true });
      } finally {
        await shot.close();
      }
    });
  }
});
