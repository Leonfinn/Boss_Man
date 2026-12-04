import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { readGuides } from "../scripts/build.mjs";
import { renderMarkdown } from "../scripts/markdown.mjs";

// BOS-3065: a code block inside a guide callout (the green "It worked if" box, the amber note) must stay
// inside its box: the box is a flex row and a <pre> of a long command would otherwise push past its edge.
// This measures the real layout in Chromium at a desktop and a phone width, on every guide, so a future
// style change that narrows a callout, or a new guide with a long command, fails here instead of on the site.
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const guides = readGuides(new URL("../src/guides/", import.meta.url).pathname);

async function launch() {
  let chromium;
  try {
    chromium = createRequire(import.meta.url)("playwright").chromium;
  } catch {
    return null;
  }
  // Same launch flags as scripts/screenshot.mjs: /dev/shm on the runner is small, so use the temp folder.
  const args = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"];
  for (const executablePath of ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", undefined]) {
    try {
      return await chromium.launch(executablePath ? { executablePath, args } : { args });
    } catch {}
  }
  return null;
}

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

// The page shell (the site's stylesheet and the guide's wrapper) is loaded once per width; each guide's HTML is then
// swapped into <main> (BOS-3502). Loading a whole document 37 times per width made a starved GitHub machine time out
// at the limit below (run 47237936402); the layout measured is the same, since the styles and wrapper don't change.
const shellHtml = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div class="wrap guide"><main id="main" class="g-main"></main></div></body></html>`;
const guideHtml = (source, file) => renderMarkdown(source, { name: file, repo: "https://github.com/o/r" }).html;

// Runs in the page: every code block in a callout, and its callout, measured against the callout's own edge.
const measure = () => {
  const spills = [];
  for (const callout of document.querySelectorAll(".check, .note")) {
    const box = callout.getBoundingClientRect();
    const kind = callout.classList.contains("check") ? "check" : "note";
    for (const code of callout.querySelectorAll(".g-code")) {
      const past = Math.round(code.getBoundingClientRect().right - box.right);
      if (past > 0) spills.push({ kind, past });
    }
  }
  return spills;
};

describe.skipIf(!browser)("Code blocks stay inside their callout on every guide (BOS-3065)", () => {
  // Where the walk is. A timeout alone says only "timed out in 30000ms" (run 47237936402 gave no more); this puts the
  // step it was stuck at in the log, so the next one shows whether the browser, a page load or one guide stalled.
  let step = "";
  afterEach((ctx) => {
    if (ctx.task.result?.state === "fail") console.error(`callout-code-render: failed or timed out at: ${step}`);
  });
  for (const width of [1440, 390]) {
    it(`${width}px: every code block in a callout sits inside its box`, async () => {
      step = `${width}px: opening a page`;
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      try {
        let sawCode = 0;
        step = `${width}px: loading the page shell`;
        await page.setContent(shellHtml, { waitUntil: "load" });
        for (const guide of guides) {
          step = `${width}px: ${guide.file}`;
          await page.evaluate((html) => {
            document.getElementById("main").innerHTML = html;
          }, guideHtml(guide.source, guide.file));
          sawCode += await page.evaluate(() => document.querySelectorAll(".check .g-code, .note .g-code").length);
          expect(await page.evaluate(measure), `${guide.file} at ${width}px`).toEqual([]);
        }
        // The guides covered above must actually exercise this: a change that drops every callout code block
        // would otherwise pass by measuring nothing.
        expect(sawCode).toBeGreaterThan(0);
      } finally {
        await page.close();
      }
    });
  }
});
