import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { figureText } from "@boss-man/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { HeldBehindFixLine, MergesStuckBanner } from "../src/components/MergesStuckBanner";
import { contentEdgeProblems } from "./content-edge";

// BOS-4386: the merge-fix banner in a real browser, with the server's words (apps/server/test/merge-check-fix-start.test.ts
// and merge-queue.test.ts pin them): assigned but not started, then being fixed. Skipped where no browser is installed.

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `merge-fix-banner-${name}.png`) : null);

const assigned = renderToStaticMarkup(
  <MergesStuckBanner
    stuck={{
      title: "The fix for main, BOS-4381, has stalled",
      reason: `${figureText("mergeQueue.heldBehindFix", 2)} it, and Kit - Permissions Developer has it but has not started a run on it yet`,
      fix: "Get BOS-4381 moving again; the work held behind it merges once it lands.",
      others: 0,
    }}
    companyId="c1"
    part="stuck"
  />,
);
const fixing = renderToStaticMarkup(
  <HeldBehindFixLine
    held={{
      held: 2,
      since: null,
      fixes: [{ ticketId: "t1", ref: "BOS-4381", title: "Fix main CI", stateText: "being fixed by Kit - Permissions Developer (started 14:40 UTC)", ownerUpdate: false }],
    }}
  />,
);

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${assigned}${fixing}</main></body></html>`;

const read = () => {
  const box = (selector: string) => {
    const el = document.querySelector(selector) as HTMLElement;
    const r = el.getBoundingClientRect();
    return { text: el.innerText.replace(/\s+/g, " "), left: r.left, right: r.right, height: r.height, overflow: el.scrollWidth - el.clientWidth };
  };
  return { stuck: box(".merges-banner"), held: box(".mq-held-fix"), width: document.documentElement.clientWidth, pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("merge-fix banner in a real browser (BOS-4386)", () => {
  for (const d of devices) {
    it(`${d.name}: names who has the fix, and says since when once it is being fixed`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.width).toBeLessThanOrEqual(d.viewport.width);
        expect(got.stuck.text).toContain("Kit - Permissions Developer has it but has not started a run on it yet");
        expect(got.stuck.text).not.toContain("nobody is working on it");
        expect(got.held.text).toContain("BOS-4381 (being fixed by Kit - Permissions Developer (started 14:40 UTC))");
        for (const b of [got.stuck, got.held]) {
          expect(b.height).toBeGreaterThan(0);
          expect(b.left).toBeGreaterThanOrEqual(0);
          expect(b.right).toBeLessThanOrEqual(got.width + 0.5);
          expect(b.overflow).toBeLessThanOrEqual(1);
        }
        expect(got.pageOverflow).toBeLessThanOrEqual(0);
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: ".merges-banner" })).toEqual([]);
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: ".mq-held-fix" })).toEqual([]);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
