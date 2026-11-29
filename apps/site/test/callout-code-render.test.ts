import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterAll, describe, expect, it } from "vitest";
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

const pageHtml = (source, file) => {
  const { html } = renderMarkdown(source, { name: file, repo: "https://github.com/o/r" });
  return `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><div class="wrap guide"><main id="main" class="g-main">${html}</main></div></body></html>`;
};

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
  for (const width of [1440, 390]) {
    it(`${width}px: every code block in a callout sits inside its box`, async () => {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      try {
        let sawCode = 0;
        for (const guide of guides) {
          await page.setContent(pageHtml(guide.source, guide.file), { waitUntil: "load" });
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
