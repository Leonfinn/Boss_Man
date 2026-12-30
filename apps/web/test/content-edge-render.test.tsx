import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";
import { contentEdgeProblems } from "./content-edge";

// BOS-3552: the content-edge helper fails text that sits flush on (or past) the padding edge, even when
// it is still inside the border, and passes text that keeps its padding. Real Chromium measures it
// (jsdom boxes are all zero). Skipped, not failed, where no browser is installed.
//
// This test reads no repo file and needs no styles.css: the boxes carry their own inline styles.

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T, A>(fn: (arg: A) => T, arg?: A) => Promise<T>;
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

const box = (inner: string) =>
  `<!doctype html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0"><div class="card" style="box-sizing:border-box;width:200px;padding:40px;border:1px solid #000;font:14px monospace">${inner}</div></body>`;

describe.skipIf(!browser)("content-edge helper (BOS-3552)", () => {
  const run = async (html: string) => {
    const page = await browser!.newPage({ viewport: { width: 400, height: 300 } });
    try {
      await page.setContent(html, { waitUntil: "load" });
      return await page.evaluate(contentEdgeProblems, { boxSelector: ".card" });
    } finally {
      await page.close();
    }
  };

  it("passes text that wraps inside the padding", async () => {
    expect(await run(box("under an hour in progress, shown on two lines"))).toEqual([]);
  });

  it("fails a no-break line that runs into the padding though still inside the border", async () => {
    // Content runs from x=41 to 159 (200 - border - 40px padding). 18 monospace characters (7 to 9px each)
    // end at 167 to 203: past the content edge, and for the usual 8px glyph still inside the border box.
    const problems = await run(box(`<span style="white-space:nowrap">xxxxxxxxxxxxxxxxxx</span>`));
    expect(problems.length).toBeGreaterThan(0);
    expect(problems[0]).toMatch(/past the content edge/);
  });

  it("fails a line that runs past the border and scrolls", async () => {
    const problems = await run(box(`<span style="white-space:nowrap">${"x".repeat(60)}</span>`));
    expect(problems.some((p) => /past the content edge/.test(p))).toBe(true);
  });
});
