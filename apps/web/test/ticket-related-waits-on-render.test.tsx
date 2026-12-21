import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import type { RelatedTicket } from "../src/api";
import { Group } from "../src/components/TicketRelated";

// A rendering check of the ticket page's Related > Waits on rows (BOS-4009). The owner saw each row's
// "(until merged)" label squeezed to one or two letters a line, making every row about 8 lines tall: the
// label was a shrinking flex child with `.muted`'s `overflow-wrap: anywhere`, beside a long no-wrap title.
// This renders the real Group component (TicketRelated itself fetches its rows, so static markup of it is
// empty) with the real styles.css inside the ticket page's 290 px Properties column, in a headless browser
// at the owner's two devices and a phone width (where the column goes full width), and checks each row
// stays one line: the title is cut but keeps real room, the state chip and the "until done" tag are whole,
// the until wording is in the link's hover title, and nothing runs off the column. On the old code the rows measured
// 90 px (54 px on the phone) against a 42 px limit.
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

// Opt-in proof: with BOSSMAN_SCRATCH set, a full-page screenshot per device. Never a repo file.
const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `ticket-related-waits-on-${name}.png`) : null);

const waitsOn: RelatedTicket[] = [
  { id: "w1", ref: "BOS-3878", title: "Cut the Claude Max card's run count to the runs it really paid for", state: "watching", cancelled: false, until: "merged" },
  { id: "w2", ref: "BOS-3564", title: "Sweep the board's held tickets once a day and name each one's blocker", state: "done", cancelled: false, until: "done" },
];
const blocks: RelatedTicket[] = [{ id: "b1", ref: "BOS-4100", title: "A ticket this one blocks, with a long title that has to be cut", state: "blocked", cancelled: false }];

const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="ticket-layout"><div class="ticket-main"></div><aside class="card ticket-props" aria-label="Properties"><section class="related">${renderToStaticMarkup(
  <>
    <Group label="Waits on" rows={waitsOn} />
    <Group label="Blocks" rows={blocks} />
  </>,
)}</section></aside></div></main></body></html>`;

/** Each row's geometry, read from the rendered page. */
const read = () => {
  const aside = (document.querySelector("aside.ticket-props") as HTMLElement).getBoundingClientRect();
  return [...document.querySelectorAll("li.related-row")].map((li) => {
    const el = li as HTMLElement;
    const box = el.getBoundingClientRect();
    const title = el.querySelector(".related-title") as HTMLElement;
    const until = el.querySelector(".related-until") as HTMLElement | null;
    const tag = el.querySelector(".tag") as HTMLElement;
    const lineHeight = parseFloat(getComputedStyle(el).lineHeight) || parseFloat(getComputedStyle(el).fontSize) * 1.5;
    const oneLine = (e: HTMLElement) => e.getClientRects().length === 1 && e.getBoundingClientRect().height < lineHeight * 1.6;
    return {
      untilText: until?.innerText ?? null,
      hoverTitle: el.querySelector("a")?.getAttribute("title") ?? null,
      height: box.height,
      lineHeight,
      titleCut: title.scrollWidth > title.clientWidth,
      titleWidth: title.getBoundingClientRect().width,
      titleFontSize: parseFloat(getComputedStyle(title).fontSize),
      untilOneLine: until ? oneLine(until) : null,
      untilWhole: until ? until.scrollWidth <= until.clientWidth + 0.5 : null,
      tagOneLine: oneLine(tag),
      inside: box.left >= aside.left - 0.5 && box.right <= aside.right + 0.5,
      overflow: el.scrollWidth - el.clientWidth,
    };
  });
};

const devices = [
  { name: "laptop-2000", viewport: { width: 2000, height: 1200 }, deviceScaleFactor: 1 },
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("ticket page Related > Waits on rows in a real browser (BOS-4009)", () => {
  for (const d of devices) {
    it(`${d.name}: each Waits on row stays one line, with the until tag whole after the state chip`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const rows = await page.evaluate(read);
        expect(rows).toHaveLength(3);
        const [merged, done, block] = rows as [(typeof rows)[0], (typeof rows)[0], (typeof rows)[0]];
        for (const r of rows) {
          // One line: the old squash made each row about 8 lines tall.
          expect(r.height).toBeLessThan(r.lineHeight * 2);
          expect(r.tagOneLine).toBe(true);
          expect(r.inside).toBe(true);
          expect(r.overflow).toBeLessThanOrEqual(1);
        }
        // "until merged" is the default (BOS-3480): only in the hover title, so the title keeps its room.
        // The rarer "until done" is a whole tag after the chip.
        expect(merged.untilText).toBeNull();
        expect(done.untilText).toBe("until done");
        expect(block.untilText).toBeNull();
        expect(done.untilOneLine).toBe(true);
        expect(done.untilWhole).toBe(true);
        // The wording always reaches the link's hover title; a row with no wait keeps the plain title.
        expect(merged.hoverTitle).toBe(`${waitsOn[0]!.title} (waits until merged)`);
        expect(done.hoverTitle).toBe(`${waitsOn[1]!.title} (waits until done)`);
        expect(block.hoverTitle).toBe(blocks[0]!.title);
        // The long titles are cut with "…" rather than pushing the chips out, and still show more than a letter
        // or two (the first fix left "C…" beside a visible "until merged"); not on the phone's wide column.
        // The room is counted in the title's font size, not pixels: the font stack falls back to whatever the
        // machine has, and GitHub's wider fallback font gave the "until done" title 32.6 px (2.3 em) where the
        // runner's gave over 40 px. 2 em is two letters and the "…" in a wide font; "C…" is about 1.4 em.
        if (d.name !== "phone-390") {
          expect(merged.titleCut).toBe(true);
          expect(done.titleCut).toBe(true);
          expect(merged.titleWidth).toBeGreaterThan(merged.titleFontSize * 4);
          expect(done.titleWidth).toBeGreaterThan(done.titleFontSize * 2);
        }
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
