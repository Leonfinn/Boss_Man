import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { WatchLaneHead } from "../src/components/WatchLaneCounts";
import { WorkStands } from "../src/components/WorkStands";

// DR-080 step B (BOS-3110): the Board's Watching column is the "Merged" lane, read from the stored state. It sits right
// after the Blocked lane, shows the same two counts as the strip above it, and Blocked holds only real blocks. Real
// styles.css in Chromium at a desktop (1440) and a phone (390). Skipped, not failed, where no browser is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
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

// Opt-in proof: with BOSSMAN_SCRATCH set, a full-page screenshot per width. Never a repo file.
const scratch = process.env.BOSSMAN_SCRATCH;

// Made-up cards: one real block in Blocked; three watches (one waiting for go-live, one check counted with its build).
const watches = [{ systemState: "watching", goLiveWaiting: true }, { systemState: "watching", goLiveWaiting: false }, { systemState: "watching", goLiveWaiting: false, countedWithParent: true }];
const lane = (name: string, id: string, cards: string[]) =>
  `<section class="lane" data-testid="${id}"><header class="lane-head"><div class="lane-title"><h2>${name}</h2><span class="mono">${cards.length}</span></div></header>${cards.map((c) => `<article class="card">${c}</article>`).join("")}</section>`;
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main" style="padding:16px">${renderToStaticMarkup(
  <WorkStands working={1} counts={{ inProgress: 2, nextUp: 1, beingChecked: 0, waitingGoLive: 1, watching: 1 }} hrefFor="#/board" />,
)}<div class="board-scroll"><div class="board">${lane("In progress", "lane-progress", ["Made-up build"])}${lane("Blocked", "lane-blocked", ["Really stuck: waits on a made-up ticket"])}<section class="lane parked" data-testid="lane-watching">${renderToStaticMarkup(
  <WatchLaneHead tickets={watches} />,
)}<article class="card">Merged build, watching for a week of real use</article></section>${lane("Done", "lane-done", ["Finished work"])}</div></div></main></body></html>`;

const read = () => {
  const box = (sel: string) => {
    const r = document.querySelector(sel)?.getBoundingClientRect();
    return r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom } : null;
  };
  return {
    blocked: box('[data-testid="lane-blocked"]'),
    watching: box('[data-testid="lane-watching"]'),
    counts: box('[data-testid="lane-watch-counts"]'),
    countsText: (document.querySelector('[data-testid="lane-watch-counts"]')?.textContent ?? "").replace(/\s+/g, " "),
    blockedText: document.querySelector('[data-testid="lane-blocked"]')?.textContent ?? "",
  };
};

const devices = [
  { name: "desktop-1440", viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Watching column in a real browser (BOS-3110)", () => {
  for (const d of devices) {
    it(`${d.name}: the Watching lane follows Blocked and holds its own counts whole`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const g = await page.evaluate(read);
        // After Blocked, in the lane row (the board scrolls sideways on a phone, so right of it, or below on a stacked layout).
        expect(g.watching!.left > g.blocked!.left || g.watching!.top >= g.blocked!.bottom - 1).toBe(true);
        expect(g.countsText).toBe("1 waiting for go-live · 1 checking live");
        expect(g.counts!.left).toBeGreaterThanOrEqual(g.watching!.left);
        expect(g.counts!.right).toBeLessThanOrEqual(g.watching!.right + 1);
        expect(g.blockedText).not.toMatch(/Merged/);
        if (scratch) await page.screenshot({ path: `${scratch}/watching-column-${d.name}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
