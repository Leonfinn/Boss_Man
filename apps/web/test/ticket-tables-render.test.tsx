import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ChecksTable, type TicketCheck } from "../src/components/TicketChecks";
import { StateHistoryTable, stays } from "../src/components/TicketStateHistory";

// BOS-3137 (Morph's walk, P18): at 390 px the ticket page's Checks table was cut at the right edge of its card
// ("HO LO…" for "How long") and State history was wider than the screen. This lays both tables out with the real
// styles.css inside the ticket page's layout classes, in a headless browser at a 390 phone and the owner's two
// devices, and checks every cell sits inside its card, nothing scrolls sideways, and the page doesn't grow wider
// than the screen. On the phone each row stacks as labelled lines; on the wide screens it stays a table.
// Skipped, not failed, where no browser is installed (CI's web-browser job fails on a skip).

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

type Page = {
  setContent: (html: string, opts?: { waitUntil?: "load" }) => Promise<void>;
  evaluate: <T>(fn: () => T) => Promise<T>;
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

const checks: TicketCheck[] = [
  { id: "1", what: "quick", state: "queued", queuedAt: "2026-11-30T10:00:00Z", startedAt: null, endedAt: null, machine: null, firstLine: null },
  {
    id: "2",
    what: "merge",
    state: "failed",
    queuedAt: "2026-11-30T08:00:00Z",
    startedAt: "2026-11-30T08:01:00Z",
    endedAt: "2026-11-30T08:43:12Z",
    machine: "a check worker with a long name",
    firstLine: "FAIL  test/merge-queue-held-render.test.tsx > the held merge line fits a phone > phone-390: is not cut off",
  },
  { id: "3", what: "full", state: "passed", queuedAt: "2026-11-29T08:00:00Z", startedAt: "2026-11-29T08:00:30Z", endedAt: "2026-11-29T08:31:00Z", machine: "company runner", firstLine: null },
];
const now = Date.parse("2026-11-30T12:00:00Z");
const history = stays(
  [
    { from: null, to: "backlog", at: "2026-11-28T09:00:00Z" },
    { from: "backlog", to: "in_progress", at: "2026-11-29T07:00:00Z" },
    { from: "in_progress", to: "review", at: "2026-11-29T08:00:00Z" },
    { from: "review", to: "in_progress", at: "2026-11-30T08:45:00Z" },
  ],
  now,
);

// The same nesting as the ticket page: on a phone .ticket-main is display: contents, so each card is a grid item.
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main"><div class="ticket-layout"><div class="ticket-main">
<section class="card" data-testid="ticket-checks"><h2>Checks</h2><div style="overflow-x:auto" data-scroller>${renderToStaticMarkup(<ChecksTable rows={checks} />)}</div></section>
<details class="card" open data-testid="ticket-state-history"><summary>State history</summary><div style="overflow-x:auto" data-scroller>${renderToStaticMarkup(<StateHistoryTable rows={history} />)}</div></details>
</div><aside class="ticket-props card">Work</aside></div></main></body></html>`;

const read = () => {
  const cards = [...document.querySelectorAll("[data-testid=ticket-checks], [data-testid=ticket-state-history]")] as HTMLElement[];
  return {
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    cards: cards.map((card) => {
      const box = card.getBoundingClientRect();
      const scroller = card.querySelector("[data-scroller]") as HTMLElement;
      const cells = [...card.querySelectorAll("td")] as HTMLElement[];
      return {
        card: card.dataset.testid,
        inScreen: box.left >= -0.5 && box.right <= window.innerWidth + 0.5,
        sideways: scroller.scrollWidth - scroller.clientWidth,
        // Every shown cell inside the card's box, so nothing is cut at its right edge.
        cut: cells.filter((td) => td.offsetParent !== null && td.getBoundingClientRect().right > box.right + 0.5).map((td) => td.dataset.label),
        stacked: cells.length > 0 && getComputedStyle(cells[0]!).display !== "table-cell",
        // What each shown cell's label (its ::before) says; "none" where no label is drawn.
        labels: cells.filter((td) => td.offsetParent !== null).map((td) => getComputedStyle(td, "::before").content),
        text: card.innerText,
      };
    }),
  };
};

const devices = [
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, phone: true },
  { name: "brave-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true, phone: false },
  { name: "safari-1550x1611", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2, phone: false },
];

describe.skipIf(!browser)("the ticket page's Checks and State history tables in a real browser (BOS-3137)", () => {
  for (const d of devices) {
    it(`${d.name}: every cell sits inside its card and nothing scrolls sideways`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        expect(got.pageOverflow).toBeLessThanOrEqual(1);
        expect(got.cards).toHaveLength(2);
        for (const c of got.cards) {
          expect(c.inScreen, c.card).toBe(true);
          expect(c.sideways, c.card).toBeLessThanOrEqual(1);
          expect(c.cut, c.card).toEqual([]);
          expect(c.stacked, c.card).toBe(d.phone);
        }
        if (d.phone) {
          // The labels travel with the values, so a stacked row still says which value is which.
          // The queued check has no length, machine or failing line, so it shows When, What, Result only.
          expect(got.cards[0]!.labels.slice(0, 7)).toEqual(['"When"', '"What"', '"Result"', '"When"', '"What"', '"Result"', '"How long"']);
          expect(got.cards[0]!.text).toContain("42 min 12 s");
          expect(got.cards[1]!.labels.slice(0, 3)).toEqual(['"When"', '"Change"', '"Stayed"']);
          expect(got.cards[1]!.text).toContain("3 h 15 min so far");
        } else {
          for (const c of got.cards) expect(c.labels.every((l) => l === "none" || l === "normal"), c.card).toBe(true);
        }
        if (scratch) await page.screenshot({ path: `${scratch}/ticket-tables-${d.name}.png`, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
