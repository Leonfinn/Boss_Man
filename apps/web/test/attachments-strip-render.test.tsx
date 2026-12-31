import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ImagePreviews } from "../src/components/ImageAttach";

// BOS-3426: with four images attached, the thumbnails sat in the same row as the chat text box and
// squeezed it to a sliver. The strip now takes its own full-width row above the text box. This renders
// the real ImagePreviews inside the chat form's markup with the real styles.css and measures it with
// 0, 1 and 6 attachments at the owner's Brave (1667x724) and a phone (360x640). Skipped where no
// browser is installed. With BOSSMAN_SCRATCH set it also writes screenshots there (never the repo).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
  screenshot: (opts: { path: string }) => Promise<unknown>;
  close: () => Promise<void>;
};
type Browser = {
  newPage: (opts?: { viewport?: { width: number; height: number }; hasTouch?: boolean }) => Promise<Page>;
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
const img = (n: number) => `![shot ${n}](/api/ticket-images/00000000-0000-4000-8000-00000000000${n})`;
const html = (strip: string) =>
  `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div class="messenger"><div class="messenger-chat"><div id="latest" style="height:80px">Latest message</div><form class="chat-form" style="width:100%">${strip}<textarea class="chat-text" placeholder="Message"></textarea><button class="btn" type="button">Attach file</button><button class="btn primary" type="button">Send</button></form></div></div></body></html>`;

describe.skipIf(!browser)("attachment strip above the text box (BOS-3426)", () => {
  for (const [name, width, height] of [["brave", 1667, 724], ["phone", 360, 640]] as const) {
    it(`keeps the text box wide and the strip short at ${name}`, async () => {
      const page = await browser!.newPage({ viewport: { width, height }, hasTouch: true });
      const measure = () =>
        page.evaluate(() => {
          const r = (s: string) => document.querySelector(s)!.getBoundingClientRect();
          const box = r("textarea");
          const buttons = [...document.querySelectorAll(".chat-form .btn")].map((b) => b.getBoundingClientRect());
          const strip = document.querySelector(".image-previews")?.getBoundingClientRect();
          const form = r(".chat-form");
          return {
            boxW: box.width,
            boxH: box.height,
            boxTop: box.top,
            stripBottom: strip?.bottom ?? 0,
            formH: form.height,
            latestBottom: r("#latest").bottom,
            formTop: form.top,
            buttonsVisible: buttons.every((b) => b.right <= window.innerWidth && b.width > 0),
          };
        });
      await page.setContent(html(""), { waitUntil: "load" });
      const base = await measure();
      for (const n of [0, 1, 6]) {
        const strip = n ? renderToStaticMarkup(<ImagePreviews attached={Array.from({ length: n }, (_, i) => img(i))} onRemove={() => {}} />) : "";
        await page.setContent(html(strip), { waitUntil: "load" });
        expect(await page.evaluate(() => document.querySelectorAll(".image-thumbs figure").length)).toBe(n);
        const m = await measure();
        if (scratch && (n === 6 || n === 0)) await page.screenshot({ path: `${scratch}/attach-strip-${name}-${n}.png` });
        expect(m.boxW).toBeGreaterThanOrEqual(base.boxW - 10);
        expect(m.boxH).toBeGreaterThanOrEqual(n ? 40 : 30);
        if (n) expect(m.stripBottom).toBeLessThanOrEqual(m.boxTop + 1);
        expect(m.buttonsVisible).toBe(true);
        // strip plus box (the whole form) stay within 40% of the screen, and the latest message sits above them
        expect(m.formH).toBeLessThanOrEqual(height * 0.4);
        expect(m.latestBottom).toBeLessThanOrEqual(m.formTop + 1);
      }
      await page.close();
    });
  }
});
