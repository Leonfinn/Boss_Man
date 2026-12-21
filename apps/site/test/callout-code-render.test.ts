import { readFileSync } from "node:fs";
import { expect } from "vitest";
import { readGuides } from "../scripts/build.mjs";
import { renderMarkdown } from "../scripts/markdown.mjs";
import { describeInBrowsers } from "./site-browser.js";

// BOS-3065: a code block inside a guide callout (the green "It worked if" box, the amber note) must stay
// inside its box: the box is a flex row and a <pre> of a long command would otherwise push past its edge.
// This measures the real layout at a desktop and a phone width, on every guide, so a future style change that narrows
// a callout, or a new guide with a long command, fails here instead of on the site. Every case runs in Chromium and in
// WebKit through the shared harness (BOS-4146), so a callout Safari's engine draws badly fails here too.
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const guides = readGuides(new URL("../src/guides/", import.meta.url).pathname);

// The page shell (the site's stylesheet and the guide's wrapper) is loaded once per width; each guide's HTML is then
// swapped into <main> (BOS-3502). Loading a whole document 37 times per width made a starved GitHub machine time out
// at the limit below (run 47237936402); the layout measured is the same, since the styles and wrapper don't change.
const shellHtml = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div class="wrap guide"><main id="main" class="g-main"></main></div></body></html>`;
const guideHtml = (source, file) => renderMarkdown(source, { name: file, repo: "https://github.com/o/r" }).html;

// Runs in the page: every code block in a callout, and its callout, measured against the callout's own edge. Also
// reports whether the callout and each block are actually drawn (a real box), so a block that is hidden or collapsed
// is not counted as inside the box by measuring nothing.
const measure = () => {
  const spills = [];
  let drawn = 0;
  for (const callout of document.querySelectorAll(".check, .note")) {
    const box = callout.getBoundingClientRect();
    const kind = callout.classList.contains("check") ? "check" : "note";
    const calloutDrawn = box.width > 0 && box.height > 0 && getComputedStyle(callout).visibility !== "hidden";
    for (const code of callout.querySelectorAll(".g-code")) {
      const cbox = code.getBoundingClientRect();
      const codeShown = getComputedStyle(code).visibility !== "hidden";
      if (calloutDrawn && codeShown && cbox.width > 0 && cbox.height > 0) drawn += 1;
      const past = Math.round(cbox.right - box.right);
      if (past > 0) spills.push({ kind, past });
    }
  }
  return { spills, drawn };
};

describeInBrowsers("Code blocks stay inside their callout on every guide (BOS-3065)", (browserTest) => {
  for (const width of [1440, 390]) {
    browserTest(`${width}px: every code block in a callout sits inside its box`, async (browser) => {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      try {
        // A timeout alone says only "timed out": if a guide stalls it names the step in the failing expect's message.
        await page.goto("about:blank");
        await page.evaluate((html: string) => {
          document.open();
          document.write(html);
          document.close();
        }, shellHtml);
        let sawCode = 0;
        let drawn = 0;
        for (const guide of guides) {
          await page.evaluate((html) => {
            document.getElementById("main")!.innerHTML = html;
          }, guideHtml(guide.source, guide.file));
          const result = await page.evaluate(measure);
          sawCode += await page.evaluate(() => document.querySelectorAll(".check .g-code, .note .g-code").length);
          drawn += result.drawn;
          expect(result.spills, `${guide.file} at ${width}px`).toEqual([]);
        }
        // Every callout code block must actually draw a box: drawn === sawCode fails if even one is hidden or collapsed.
        expect(sawCode).toBeGreaterThan(0);
        expect(drawn, "every callout code block draws a box").toBe(sawCode);
      } finally {
        await page.close();
      }
    }, 120_000);
  }
});
