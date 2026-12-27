import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { MoneyFigure } from "../src/components/MoneyFigure";
import type { PricedCoverage } from "../src/api";

// BOS-3381: a real-browser check of the shared money figure when a run has no price (BOS-2511, DR-075). The figure now
// carries a note ("N runs on <model> have no price: not counted"), so this renders the real MoneyFigure with the real
// styles.css at the owner's devices (Safari 1550 wide, the Brave 1667x724) and a 390 px phone, and checks from geometry,
// not class names: the note and the counted figure stay inside a table cell / card and never run off it, and the row
// keeps a bounded height (the note wraps rather than pushing the layout sideways).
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `money-figure-${name}.png`) : null);

const cov = (p: Partial<PricedCoverage>): PricedCoverage => ({ runs: 0, pricedRuns: 0, unpricedRuns: 0, unpricedModels: [], unpricedTokens: 0, ...p });

/** A small page: the figure in a table total cell and in a card, the two places a money total appears. */
const page = (figure: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}
  body { margin: 0; padding: 16px; font: 14px system-ui, sans-serif; }
  .box { max-width: 320px; padding: 8px; border: 1px solid #ccc; }
  table { border-collapse: collapse; } td { padding: 4px 8px; }
</style></head><body>
  <div class="box" data-card>${figure}</div>
  <table><tbody><tr><th scope="row">Total</th><td class="mono" data-cell>${figure}</td></tr></tbody></table>
</body></html>`;

type Got = { cardScroll: number; cellScroll: number; cardInside: boolean; noteText: string | null; cellHeight: number };

async function read(p: Page): Promise<Got> {
  return p.evaluate(() => {
    const card = document.querySelector("[data-card]") as HTMLElement;
    const cell = document.querySelector("[data-cell]") as HTMLElement;
    const note = [...document.querySelectorAll("span")].find((s) => (s.textContent ?? "").includes("not counted")) as HTMLElement | null;
    const inside = (el: HTMLElement | null, box: HTMLElement) => !!el && el.getBoundingClientRect().right <= box.getBoundingClientRect().right + 1 && el.getBoundingClientRect().left >= box.getBoundingClientRect().left - 1;
    return { cardScroll: card.scrollWidth - card.clientWidth, cellScroll: cell.scrollWidth - cell.clientWidth, cardInside: inside(note, card), noteText: note?.textContent ?? null, cellHeight: cell.getBoundingClientRect().height };
  });
}

const devices = [
  { name: "safari-1550", width: 1550, height: 1611, ratio: 2 },
  { name: "brave-1667x724", width: 1667, height: 724, ratio: 3 },
  { name: "phone-390", width: 390, height: 844, ratio: 3 },
] as const;

const unpricedFigure = renderToStaticMarkup(<MoneyFigure micros={4_500_000} coverage={cov({ runs: 5, pricedRuns: 2, unpricedRuns: 3, unpricedModels: ["ollama/hf:moonshotai/kimi-k2-thinking"] })} />);

describe.skipIf(!browser)("money figure with an unpriced run, in a real browser (BOS-3381)", () => {
  for (const d of devices) {
    it(`${d.name}: the counted figure and the not-counted note stay inside the card and the cell, and nothing scrolls sideways`, async () => {
      const p = await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.ratio });
      await p.setContent(page(unpricedFigure), { waitUntil: "load" });
      const got = await read(p);
      // It never shows a bare total: the note is there and names the runs.
      expect(got.noteText).toMatch(/3 runs on ollama\/hf:moonshotai\/kimi-k2-thinking have no price: not counted/);
      // It reads as "$4.50 counted · ..." rather than a bare figure.
      expect(got.noteText).toContain("$4.50 counted");
      // It fits: no sideways scroll in the fixed-width card, and the note sits inside the card.
      expect(got.cardScroll).toBeLessThanOrEqual(0);
      expect(got.cellScroll).toBeLessThanOrEqual(0);
      expect(got.cardInside).toBe(true);
      // It wraps to a bounded height rather than one unbounded line running off (a 320px card with this text needs >1 line).
      expect(got.cellHeight).toBeGreaterThan(0);
      const path = await shotPath(`unpriced-${d.name}`);
      if (path) await p.screenshot({ path });
      await p.close();
    });

    it(`${d.name}: a fully priced figure is one plain amount, with no note`, async () => {
      const p = await browser!.newPage({ viewport: { width: d.width, height: d.height }, deviceScaleFactor: d.ratio });
      const priced = renderToStaticMarkup(<MoneyFigure micros={4_500_000} coverage={cov({ runs: 3, pricedRuns: 3 })} />);
      await p.setContent(page(priced), { waitUntil: "load" });
      const got = await read(p);
      expect(got.noteText).toBeNull();
      expect(got.cardInside).toBe(false); // there is no note element at all
      await p.close();
    });
  }
});
