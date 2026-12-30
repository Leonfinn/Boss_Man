// Rendering check of the budget panel's "Which runs they are" list (BOS-3208). The panel counts runs whose
// recorded cost does not match their tokens at list price; before, the owner could not see which they were.
// This renders the real FlaggedRunsList with the real styles.css in a headless browser at the owner's two
// devices (Safari 1550 wide, the Brave foldable 1667×724) and a 390 px phone, with a long agent name and many
// rows, and checks each line stays inside its container and nothing runs off. Skipped, not failed, where no
// browser is installed (CI's web-browser job fails on a skip).
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { FlaggedRunsList } from "../src/pages/ProjectBudget";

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
const shotPath = async (name: string) => (scratch ? path.join(scratch, `project-budget-flagged-${name}.png`) : null);

const runs = Array.from({ length: 6 }, (_, i) => ({
  id: `r${i}`,
  agent: i === 0 ? "A very long agent name that should wrap rather than run off the row" : `Agent ${i + 1}`,
  ticket: `DEV-${100 + i}`,
  model: "claude-opus-4-1",
  recordedMicros: (i + 1) * 3_000_000,
  endedAt: `2026-11-2${i}T10:00:00Z`,
}));

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<FlaggedRunsList runs={runs} stateKey="budget-fold:p1:flagged-runs" />)}</main></body></html>`;

/* istanbul ignore next -- runs in the browser */
const read = () => {
  // BOS-4144: the fold is closed by default; the test opens it before reading the rows (design BOS-4131 8).
  const details = document.querySelector("details.fold") as HTMLDetailsElement;
  details.open = true;
  const lis = [...details.querySelectorAll("li")].map((li) => {
    const el = li as HTMLElement;
    return { text: el.innerText, overflow: el.scrollWidth - el.clientWidth };
  });
  const box = details.getBoundingClientRect();
  const main = (document.querySelector(".main") as HTMLElement).getBoundingClientRect();
  return { lis, count: lis.length, inside: box.left >= main.left - 0.5 && box.right <= main.right + 0.5, detailsOverflow: details.scrollWidth - details.clientWidth };
};

describe.skipIf(!browser)("budget panel flagged runs in a real browser (BOS-3208)", () => {
  for (const d of [
    { name: "safari-1550", viewport: { width: 1550, height: 900 }, deviceScaleFactor: 2 },
    { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
    { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
  ]) {
    it(`${d.name}: the flagged-runs list shows each run and runs off nothing`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.count).toBe(6);
        expect(got.lis[0]!.text).toContain("DEV-100");
        expect(got.lis[0]!.text).toContain("claude-opus-4-1");
        expect(got.lis[0]!.text).toContain("$3.00 recorded");
        expect(got.inside).toBe(true);
        expect(got.detailsOverflow).toBeLessThanOrEqual(1);
        for (const li of got.lis) expect(li.overflow).toBeLessThanOrEqual(1);
        const shot = await shotPath(d.name);
        if (shot) await page.screenshot({ path: shot, fullPage: true });
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
