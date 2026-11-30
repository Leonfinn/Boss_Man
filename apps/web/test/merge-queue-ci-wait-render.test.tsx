import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { Running } from "../src/pages/MergeQueue";

// A rendering check of the Merges tab "Running now" head line with merges waiting on GitHub CI (BOS-3116).
// With every slot waiting on GitHub CI the running figure is 0; the head now names the waits beside it, so a
// line that is busy on GitHub does not look idle. This renders the real Running component with the real
// styles.css in a headless browser at the owner's two devices (Safari 1550 wide, the Brave foldable 1667×724)
// and a phone width, and checks the line reads the waits, stays inside its section and stays a single line
// tall at the wide widths.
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `merge-queue-ci-wait-${name}.png`) : null);

// No running checks, five merges waiting on GitHub CI: plenty of digits so the longest figure is covered.
const html = `<!doctype html><html><head><meta charset="utf-8"><style>${css}</style></head><body><main class="main">${renderToStaticMarkup(<Running rows={[]} slots={5} ciWaiting={12} />)}</main></body></html>`;

/** Read what the head line says and where it sits, from the rendered page. */
const read = () =>
  (() => {
    const section = document.querySelector("section") as HTMLElement;
    const el = section.querySelector(".mq-sec-head .muted") as HTMLElement;
    const r = el?.getBoundingClientRect();
    const box = section.getBoundingClientRect();
    return {
      text: el?.innerText ?? "",
      lineHeight: el ? parseFloat(getComputedStyle(el).lineHeight) || el.getBoundingClientRect().height : 0,
      height: el?.getBoundingClientRect().height ?? 0,
      inside: !r || (r.left >= box.left - 0.5 && r.right <= box.right + 0.5),
      overflow: section.scrollWidth - section.clientWidth,
    };
  })();

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("merge queue running head names GitHub CI waits in a real browser (BOS-3116)", () => {
  for (const d of devices) {
    it(`${d.name}: the head says 0 running and 12 waiting for GitHub CI, inside its box`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.text).toContain("0 merge checks running · 12 waiting for GitHub CI");
        expect(got.inside).toBe(true);
        expect(got.overflow).toBeLessThanOrEqual(1);
        // At the two wide device widths the fact line is a single line; a phone wraps it.
        if (d.viewport.width >= 1550) expect(got.height).toBeLessThanOrEqual(got.lineHeight * 1.5);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
