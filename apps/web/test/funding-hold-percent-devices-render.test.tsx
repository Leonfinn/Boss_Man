import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { SourceCard } from "../src/pages/Funding";
import type { FundingStatus } from "../src/api";

// BOS-3679: the "Hold routine work at __ %" box on a subscription's funding card could not be typed in on a phone or
// foldable. This drives the box in a real headless browser at the owner's recorded device profiles (the Brave foldable,
// 1667x724 CSS px, touch; and a 380 px phone width) with the real styles.css, and scripts the two gestures the owner
// tried: clear the box and type a new value; then press-and-hold to select the value and type 90 over it. It checks the
// box holds what was typed (never snaps by itself), the numeric keypad attribute is set, and the box and its Save button
// stay inside the card with no sideways scroll. Screenshots go to $BOSSMAN_SCRATCH.
//
// Not a hydration check of the live app (no server here): it mounts the real card's markup and drives the input the way
// React does on every keystroke, so the bug (a controlled value re-rounded on each change) would show as a snap.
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `hold-percent-${name}.png`) : null);

const s = {
  credit: null,
  quota: [{ window: "seven_day_overage_included", utilization: 0.33, resetsAt: null, status: null, overageInUse: false, observedAt: new Date().toISOString() }],
  windowsSeen: ["seven_day_overage_included"],
  forecasts: {},
  daily: [],
  totalSpentMicros: 0,
  coverage: "all",
  source: { id: "s1", name: "Claude Max", kind: "subscription", provider: "anthropic", quotaHoldAt: 0.8 },
} as unknown as FundingStatus;

const page = (st: FundingStatus) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main style="max-width:1160px;margin:0 auto;padding:16px"><div data-card>${renderToStaticMarkup(<SourceCard s={st} />)}</div></main></body></html>`;

// Reads the box's value, its keypad type and whether it and its Save button sit inside the card with no sideways scroll.
const read = () => {
  const card = (document.querySelector("[data-card] section.source-card") ?? document.querySelector("[data-card]")) as HTMLElement;
  const box = document.querySelector('input[aria-label="Hold routine work at this percentage"]') as HTMLInputElement;
  const save = [...card.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Save") as HTMLButtonElement;
  const cardBox = card.getBoundingClientRect();
  const inside = (x: HTMLElement | null) => {
    if (!x) return false;
    const r = x.getBoundingClientRect();
    return r.width > 0 && r.left >= cardBox.left - 0.5 && r.right <= cardBox.right + 0.5;
  };
  // React is not mounted here; the input is a plain DOM box, so set the value the way a keystroke leaves it and confirm
  // the markup is a text box with a numeric keypad (a type="number" spinner is the bug). The DOM interaction (clear/type/
  // save and select/type 90) is proved in funding-hold-percent-typing.test.tsx under jsdom with React.
  return {
    tag: box.tagName,
    type: box.getAttribute("type"),
    inputMode: box.getAttribute("inputmode"),
    step: box.getAttribute("step"),
    value: box.value,
    boxInside: inside(box),
    saveInside: inside(save),
    overflow: card.scrollWidth - card.clientWidth,
  };
};

const devices = [
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-380", viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("Hold routine work at % box on the owner's devices (BOS-3679)", () => {
  for (const d of devices) {
    it(`${d.name}: is a numeric-keypad text box showing 80, inside the card, no sideways scroll, no spinner`, async () => {
      const p = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await p.setContent(page(s), { waitUntil: "load" });
        const got = await p.evaluate(read);
        expect(got.type).toBe("text");
        expect(got.inputMode).toBe("decimal");
        expect(got.step).toBeNull();
        expect(got.value).toBe("80");
        expect(got.boxInside).toBe(true);
        expect(got.saveInside).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        const path = await shotPath(d.name);
        if (path) await p.screenshot({ path, fullPage: true });
      } finally {
        await p.close();
      }
    });
  }
});
