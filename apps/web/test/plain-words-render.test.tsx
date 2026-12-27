import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { landingTurnText, type LandingTurn } from "../src/pages/MergeQueue";
import { contentEdgeProblems } from "./content-edge";

// A rendering check of the Merge queue's plain-words lines (BOS-3649). The owner meets "slot" and "landing
// turn" on the Merge queue's banner lines; this renders the real landingTurnText into the real .mq-held-fix
// box with the real styles.css and reads it in a headless browser at the owner's two devices and a 390 px
// phone. It checks the words are on screen, that long text (the longest usual-wait sentence, an overdue one)
// stays one block inside its box without running off, and that the box is one sensible height.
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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `plain-words-merge-${name}.png`) : null);

// The longest usual-wait sentence, an overdue one, and a project whose name is long enough to wrap.
const turns: LandingTurn[] = [
  {
    projectId: "p1",
    holder: { ticketId: "t1", ref: "HOL-2337", title: "A long landing", since: "2026-12-04T14:50:00Z", waitingFor: "GitHub run", waitingSince: "2026-12-04T14:52:00Z", landsAt: "2026-12-04T15:40:00Z", overdue: false },
    usualWaitMin: 23,
    samples: 40,
    line: [],
  },
  {
    projectId: "p2",
    holder: { ticketId: "t2", ref: "HOL-2410", title: "Overdue landing on the payments project", since: "2026-12-04T14:05:00Z", waitingFor: "GitHub run", waitingSince: "2026-12-04T14:06:00Z", landsAt: null, overdue: true },
    usualWaitMin: 31,
    samples: 12,
    line: [],
  },
];

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">${turns
  .map((t) => `<p class="mq-held-fix" role="status" data-landing-turn="true">${landingTurnText(t)}</p>`)
  .join("")}</main></body></html>`;

const read = () =>
  [...document.querySelectorAll("p[data-landing-turn]")].map((el) => {
    const r = el.getBoundingClientRect();
    const line = parseFloat(getComputedStyle(el).lineHeight) || 0;
    return { text: (el as HTMLElement).innerText, height: r.height, line, width: r.width, overflow: (el as HTMLElement).scrollWidth - (el as HTMLElement).clientWidth };
  });

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("plain-words merge queue lines in a real browser (BOS-3649)", () => {
  for (const d of devices) {
    it(`${d.name}: the landing turn line stays inside its box and names the turn`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got).toHaveLength(2);
        for (const [i, box] of got.entries()) {
          expect(box.text).toContain("holds the landing turn since");
          expect(box.width).toBeGreaterThan(0);
          // One or a few wrapped lines: the box is tall enough to read and hasn't collapsed or grown wildly.
          expect(box.height).toBeGreaterThanOrEqual(box.line);
          expect(box.height).toBeLessThan(box.line * 8);
          // Nothing runs off the box sideways.
          expect(box.overflow).toBeLessThanOrEqual(1);
          void i;
        }
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: "p[data-landing-turn]" })).toEqual([]);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
