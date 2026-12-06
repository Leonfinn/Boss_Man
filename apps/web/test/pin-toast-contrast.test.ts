// A rendering check, not a CSS-text test (BOS-3801): the real stylesheet is loaded in Chromium at the owner's
// Brave width (1667 CSS px, dark theme) and the "Add to shortcuts" toast's Undo link is measured as the browser
// paints it. Its text colour against the toast's background must reach 4.5:1 (WCAG 1.4.3); the fault case puts
// back the old --link colour and asserts the same measurement fails, so this test is proven to catch it.
// Skipped, not failed, where a browser is missing. Screenshots go to BOSSMAN_SCRATCH.
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const scratch = process.env.BOSSMAN_SCRATCH;

// The toast markup pinned-pages.tsx renders after "Add to shortcuts".
const html = `<!doctype html><html><head><style>${css}</style></head><body><div class="pin-toast" role="status" aria-live="polite"><span>Shortcut added</span><button type="button" class="pin-toast-undo">Undo</button></div></body></html>`;

const LIMIT = 120_000;

/* eslint-disable @typescript-eslint/no-explicit-any */
async function launchChromium(): Promise<any | null> {
  let chromium: any;
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath, args: ["--no-sandbox"] } : { args: ["--no-sandbox"] });
    } catch {
      /* try the next one */
    }
  }
  return null;
}

const browser = await launchChromium();
afterAll(async () => {
  await browser?.close();
});

function measureUndo() {
  const ratio = (a: number[], b: number[]) => {
    const l = (c: number[]) => {
      const f = (v: number) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      };
      return 0.2126 * f(c[0]!) + 0.7152 * f(c[1]!) + 0.0722 * f(c[2]!);
    };
    const [hi, lo] = l(a) > l(b) ? [l(a), l(b)] : [l(b), l(a)];
    return (hi + 0.05) / (lo + 0.05);
  };
  const el = document.querySelector(".pin-toast-undo") as HTMLElement | null;
  if (!el) return { found: false };
  const parse = (v: string): number[] | null => {
    const m = v.match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const p = m[1]!.split(/[ ,/]+/).filter(Boolean).map(Number);
    return p.length >= 4 && p[3] === 0 ? null : [p[0]!, p[1]!, p[2]!];
  };
  const text = parse(getComputedStyle(el).color);
  let bg = parse(getComputedStyle(el).backgroundColor);
  for (let n: HTMLElement | null = el; !bg && n; n = n.parentElement) bg = parse(getComputedStyle(n).backgroundColor);
  return { found: true, text, bg, ratio: text && bg ? ratio(text, bg) : 0 };
}

describe.skipIf(!browser)("BOS-3801 the shortcuts toast's Undo link reads in dark mode", () => {
  it("Undo reaches 4.5:1 against the toast at 1667px", async () => {
    const page = await browser!.newPage({ viewport: { width: 1667, height: 724 }, deviceScaleFactor: 1 });
    try {
      await page.setContent(html, { waitUntil: "load" });
      if (scratch) {
        try {
          mkdirSync(scratch, { recursive: true });
          await page.screenshot({ path: path.join(scratch, "bos-3801-pin-toast-after.png") });
        } catch {
          /* a screenshot is not the test */
        }
      }
      const m = await page.evaluate(measureUndo);
      expect(m.found).toBe(true);
      expect(m.text, "Undo has a text colour").not.toBeNull();
      expect(m.bg, "the toast has an opaque background").not.toBeNull();
      expect(m.ratio, `Undo contrast ${JSON.stringify(m)}`).toBeGreaterThanOrEqual(4.5);
    } finally {
      await page.close();
    }
  }, LIMIT);

  it("catches the fault it guards: the old --link colour on the toast fails the same measurement", async () => {
    const page = await browser!.newPage({ viewport: { width: 1667, height: 724 }, deviceScaleFactor: 1 });
    try {
      await page.setContent(html, { waitUntil: "load" });
      await page.addStyleTag({ content: ".pin-toast-undo { color: #9db4f5; }" });
      await page.waitForFunction(() => (document.querySelector(".pin-toast-undo") as HTMLElement | null) !== null);
      const m = await page.evaluate(measureUndo);
      expect(m.found).toBe(true);
      expect(m.ratio, `the old link colour must fail ${JSON.stringify(m)}`).toBeLessThan(4.5);
    } finally {
      await page.close();
    }
  }, LIMIT);
});
