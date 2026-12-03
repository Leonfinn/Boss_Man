import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ImagePreviews } from "../src/components/ImageAttach";

// BOS-3426: with four images attached, the thumbnails sat in the same row as the chat text box and
// squeezed it to a sliver. The strip now takes its own full-width row above the text box. This renders
// the real ImagePreviews inside the chat form's markup with the real styles.css and measures it at the
// owner's Brave (1667x724) and a 380px phone. Skipped where no browser is installed.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number } }) => Promise<Page>;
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

const attached = [1, 2, 3, 4].map((n) => `![shot ${n}](data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'/>)`);
const html = (strip: string) =>
  `<!doctype html><html><head><style>${css}</style></head><body><div class="messenger"><div class="messenger-chat"><form class="chat-form" style="width:100%">${strip}<textarea class="chat-text" placeholder="Message"></textarea><button class="btn" type="button">Attach file</button><button class="btn primary" type="button">Send</button></form></div></div></body></html>`;

describe.skipIf(!browser)("attachment strip above the text box (BOS-3426)", () => {
  for (const [name, width, height] of [["brave", 1667, 724], ["phone", 380, 800]] as const) {
    it(`keeps the text box wide with four attachments at ${name}`, async () => {
      const page = await browser!.newPage({ viewport: { width, height } });
      const strip = renderToStaticMarkup(<ImagePreviews attached={attached} onRemove={() => {}} />);
      await page.setContent(html(strip), { waitUntil: "load" });
      const m = await page.evaluate(() => {
        const box = document.querySelector("textarea")!.getBoundingClientRect();
        const strip = document.querySelector(".image-previews")!.getBoundingClientRect();
        return { boxW: box.width, boxTop: box.top, stripBottom: strip.bottom, stripH: strip.height };
      });
      // The same form with no attachments is the baseline: the text box must keep that width.
      await page.setContent(html(""), { waitUntil: "load" });
      const base = await page.evaluate(() => document.querySelector("textarea")!.getBoundingClientRect().width);
      await page.close();
      expect(m.boxW).toBeGreaterThan(100);
      expect(m.boxW).toBeGreaterThanOrEqual(base - 1);
      expect(m.stripBottom).toBeLessThanOrEqual(m.boxTop + 1);
      expect(m.stripH).toBeLessThan(150);
    });
  }
});
