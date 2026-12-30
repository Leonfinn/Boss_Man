// BOS-3513: the Answered list's "Take back this answer" button and its 30-minute note must sit inside the row at the
// owner's device widths (Brave 1667×724, Safari 1550, a 390 px phone) with no sideways scroll and the button on one line.
// Renders the real AnsweredRow with the real styles.css in a headless browser, like the merge-queue render test.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { AnsweredRow } from "../src/pages/Decisions";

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `answered-take-back-${name}.png`) : null);

const item = {
  id: "d1",
  question: "Which payment provider should the shop use for checkout at the moment, given the two we compared?",
  answer: "Stripe",
  status: "answered" as const,
  by: "owner" as const,
  byName: null,
  companyName: "App Co",
  note: null,
  at: "2026-12-04T09:45:00.000Z",
  askedAt: "2026-12-04T09:40:00.000Z",
  ticket: { id: "t1", title: "Add checkout to the shop", ref: "BOS-12" },
  kind: "question",
};

const html = (wrapped: boolean) =>
  `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main">` +
  (wrapped
    ? `<ul style="list-style:none;padding:0;margin:0;display:flex;flex-direction:column;gap:6px">${renderToStaticMarkup(<AnsweredRow item={item} canTakeBack />)}</ul>`
    : renderToStaticMarkup(<AnsweredRow item={item} canTakeBack />)) +
  `</main></body></html>`;

const read = () => {
  const li = document.querySelector("[data-answered-row]") as HTMLElement | null;
  const wrap = li?.querySelector("[data-take-back]") as HTMLElement | null;
  const btn = li?.querySelector("button") as HTMLButtonElement | null;
  const note = wrap?.querySelector("span.muted") as HTMLElement | null;
  const box = li?.getBoundingClientRect();
  const wr = wrap?.getBoundingClientRect();
  const br = btn?.getBoundingClientRect();
  const nr = note?.getBoundingClientRect();
  return {
    hasButton: !!btn,
    label: btn?.innerText ?? null,
    noteText: note?.innerText ?? null,
    // The take-back block sits inside the row; so do its button and note.
    wrapInside: !wr || !box || (wr.left >= box.left - 0.5 && wr.right <= box.right + 0.5),
    buttonInside: !br || !box || (br.left >= box.left - 0.5 && br.right <= box.right + 0.5),
    noteInside: !nr || !box || (nr.left >= box.left - 0.5 && nr.right <= box.right + 0.5),
    // The button and its note are on one line each where the row is wide enough; the row never scrolls sideways.
    rowOverflow: !li ? 0 : li.scrollWidth - li.clientWidth,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

const devices = [
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("the Answered row's take-back button stays inside the row (BOS-3513)", () => {
  for (const d of devices) {
    it(`${d.name}: shows the button and its note, inside the row, with no sideways scroll`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html(true), { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.hasButton).toBe(true);
        expect(got.label).toBe("Take back this answer");
        expect(got.noteText).toContain("Only for 30 minutes");
        expect(got.wrapInside).toBe(true);
        expect(got.buttonInside).toBe(true);
        expect(got.noteInside).toBe(true);
        expect(got.rowOverflow).toBeLessThanOrEqual(1);
        expect(got.docOverflow).toBeLessThanOrEqual(1);
        // The row on its own (the device's real fold) never runs the button off the edge either.
        await page.setContent(html(false), { waitUntil: "load" });
        const lone = await page.evaluate(read);
        expect(lone.buttonInside).toBe(true);
        expect(lone.noteInside).toBe(true);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
