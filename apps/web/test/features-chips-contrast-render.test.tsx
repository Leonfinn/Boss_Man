// BOS-3802: the feature page's status chips, in a real browser with the real styles.css. A chip whose count is 0 used
// to be drawn at opacity 0.55, which took its text to 3.79:1 (#959ca6 on #36404d) at both the owner's widths; axe
// color-contrast (serious) on both. Now no chip is faded, and every chip's text is at least 4.5:1 against its own
// background. The fault is put back on a copy and the same measurement must fail on it, so the test is proven to catch
// what it guards. Skipped, not failed, where no browser is installed. Screenshots go to BOSSMAN_SCRATCH.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { TaskList } from "../src/pages/Features";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
  screenshot: (opts: { path: string; fullPage?: boolean }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = { newPage: (opts?: { viewport?: { width: number; height: number } }) => Promise<Page>; close: () => Promise<void> };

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

// One task only, so most chips read 0: the faded ones were the ones axe failed.
const tasks = [{ id: "t1", title: "Made-up task", state: "backlog", outcome: null, assignee: null }];
const withFault = `<style>.chip[data-empty]{opacity:.55}</style>`;
const html = (fault: boolean) =>
  `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style>${fault ? withFault : ""}</head>` +
  `<body><main style="padding:12px"><section class="card"><p class="label">Tasks delivering it</p>${renderToStaticMarkup(<TaskList tasks={tasks} />)}</section></main></body></html>`;

/** Every chip's effective contrast: text over its own background, both blended by the chip's opacity with the page
 * behind it, as the browser paints it. */
function measure(fault: boolean) {
  const all = [...document.querySelectorAll("button.chip")] as HTMLElement[];
  if (fault) for (const c of all) if (/\b0$/.test(c.textContent?.trim() ?? "")) c.dataset.empty = "1";
  const page = getComputedStyle(document.body).backgroundColor;
  const nums = (s: string) => (s.match(/[\d.]+/g) ?? []).map(Number);
  const lin = (c: number) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lum = (r: number, g: number, b: number) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
  const blend = (fg: number[], bg: number[], o: number) => fg.map((v, i) => v * o + bg[i]! * (1 - o));
  return all.map((c) => {
    const cs = getComputedStyle(c);
    const o = Number(cs.opacity || "1");
    const [pr, pg, pb] = nums(page);
    const fg = blend(nums(cs.color).slice(0, 3), [pr!, pg!, pb!], o);
    const bg = blend(nums(cs.backgroundColor).slice(0, 3), [pr!, pg!, pb!], o);
    const [hi, lo] = [lum(fg[0]!, fg[1]!, fg[2]!), lum(bg[0]!, bg[1]!, bg[2]!)].sort((x, y) => y - x);
    return { text: c.textContent?.trim() ?? "", opacity: o, ratio: (hi! + 0.05) / (lo! + 0.05) };
  });
}

describe.skipIf(!browser)("feature status chips in a real browser (BOS-3802)", () => {
  for (const [name, width] of [["brave", 1667], ["phone", 390]] as const) {
    it(`${name} (${width}px): no chip is faded and every chip's text is at least 4.5:1`, async () => {
      const page = await browser!.newPage({ viewport: { width, height: 800 } });
      try {
        await page.setContent(html(false), { waitUntil: "load" });
        const rows = await page.evaluate(measure, false);
        expect(rows.length).toBeGreaterThan(5);
        for (const r of rows) {
          expect(r.opacity).toBe(1);
          expect(r.ratio).toBeGreaterThanOrEqual(4.5);
        }
        if (scratch) await page.screenshot({ path: join(scratch, `features-chips-${name}.png`), fullPage: true });

        // The fault put back: the zero-count chips at 0.55 drop under 4.5:1, the 3.79:1 the walk measured.
        await page.setContent(html(true), { waitUntil: "load" });
        const faulty = (await page.evaluate(measure, true)).filter((r) => /\b0$/.test(r.text));
        expect(faulty.length).toBeGreaterThan(0);
        expect(Math.min(...faulty.map((r) => r.ratio))).toBeLessThan(4.5);
      } finally {
        await page.close();
      }
    });
  }
});
