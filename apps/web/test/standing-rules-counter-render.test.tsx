import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { RulesCounter } from "../src/pages/settings/Team";

// A rendering check of the standing rules counter (BOS-3463). The rules box now holds 6,000 characters
// and shows "N of 6,000" under the editor. This renders the real RulesCounter next to a textarea with
// the real styles.css and reads it in a headless browser at the owner's two devices (Safari 1550 wide,
// the Brave foldable 1667×724) and a phone width: the line sits below the box, inside the page, on one
// or two lines, and the over-the-cap line turns to the error colour.
//
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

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

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `standing-rules-counter-${name}.png`) : null);

const page = (used: number) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><section><textarea aria-label="Standing rules" rows="8" style="width:100%;box-sizing:border-box;font-family:inherit;font-size:14px"></textarea>${renderToStaticMarkup(<RulesCounter text={"x".repeat(used)} max={6000} />)}<div style="display:flex;gap:10px;align-items:center;margin-top:8px"><button class="btn">Save</button><button class="btn">Cancel</button></div></section></main></body></html>`;

const read = () => {
  const box = document.querySelector("textarea")!.getBoundingClientRect();
  const counterEl = document.querySelector('[data-testid="rules-counter"]') as HTMLElement;
  const c = counterEl.getBoundingClientRect();
  const buttons = document.querySelector("button")!.getBoundingClientRect();
  return {
    text: counterEl.innerText,
    below: c.top >= box.bottom - 0.5,
    aboveButtons: c.bottom <= buttons.top + 0.5,
    inside: c.left >= box.left - 0.5 && c.right <= box.right + 0.5,
    lines: Math.round(c.height / parseFloat(getComputedStyle(counterEl).lineHeight || "18")),
    colour: getComputedStyle(counterEl).color,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("standing rules counter in a real browser (BOS-3463)", () => {
  for (const d of devices) {
    it(`${d.name}: the counter sits under the box, inside it, and turns to the error colour past the cap`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await p.setContent(page(1234), { waitUntil: "load" });
        const ok = await p.evaluate(read);
        expect(ok.text).toBe("1,234 of 6,000");
        expect(ok.below).toBe(true);
        expect(ok.aboveButtons).toBe(true);
        expect(ok.inside).toBe(true);
        expect(ok.overflow).toBeLessThanOrEqual(0);
        const okShot = await shotPath(`${d.name}-ok`);
        if (okShot) await p.screenshot({ path: okShot, fullPage: true });

        await p.setContent(page(6500), { waitUntil: "load" });
        const over = await p.evaluate(read);
        expect(over.text).toBe("6,500 of 6,000: 500 too many, shorten it before saving");
        expect(over.below).toBe(true);
        expect(over.aboveButtons).toBe(true);
        expect(over.inside).toBe(true);
        expect(over.overflow).toBeLessThanOrEqual(0);
        expect(over.colour).not.toBe(ok.colour);
        const overShot = await shotPath(`${d.name}-over`);
        if (overShot) await p.screenshot({ path: overShot, fullPage: true });
      } finally {
        await p.close();
      }
    });
  }
});
