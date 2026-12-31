import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { UpdateImpactTable, heldTimeWords, shortDay, type UpdateImpactDay } from "../src/pages/settings/System";

// BOS-3729: the "Updates and held starts" table on Settings → Server and runner → Updates, at the owner's phone
// (390) and Safari (1550). It must show the last 14 days with all five columns readable inside the viewport, dates on
// one line, and the page never scrolled wider. It also checks the page before the card was added, so the change is
// visible in the before/after screenshots kept in BOSSMAN_SCRATCH. Skipped, not failed, without a browser.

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
      /* try the next one */
    }
  }
  return null;
}

const browser = await launch();
afterAll(async () => {
  await browser?.close();
});

const scratch = process.env.BOSSMAN_SCRATCH;
const shotPath = (name: string) => (scratch ? path.join(scratch, `update-impact-${name}.png`) : null);

/** 14 made-up days, so the table's shape and totals are fixed. */
const days: UpdateImpactDay[] = Array.from({ length: 14 }, (_, i) => {
  const d = new Date(Date.UTC(2026, 10, 23) + i * 86_400_000).toISOString().slice(0, 10);
  return { day: d, serverUpdates: i % 3, runnerUpdates: i % 2, heldMinutes: i === 12 ? 125 : i === 13 ? 32 : 0, restartedMerges: i === 13 ? 4 : 0 };
});
const card = renderToStaticMarkup(
  <section className="card" aria-labelledby="update-impact-h" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
    <h2 id="update-impact-h" style={{ fontSize: 17, fontWeight: 600 }}>Updates and held starts</h2>
    <UpdateImpactTable days={days} />
  </section>,
);
const beforeCard = renderToStaticMarkup(
  <section className="card" aria-labelledby="health-h">
    <h2 id="health-h" style={{ fontSize: 17, fontWeight: 600 }}>Server health</h2>
    <p className="muted" style={{ fontSize: 14 }}>Disk, database and slow queries. The update figures were not on this page before.</p>
  </section>,
);
const page = (inner: string) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><main class="main" style="padding:16px;max-width:1100px">${inner}</main></body></html>`;

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

const read = () => {
  const table = document.querySelector("[data-testid='update-impact']") as HTMLElement | null;
  const box = table?.getBoundingClientRect();
  const rows = table ? [...table.querySelectorAll("tbody tr")] : [];
  const headCells = table ? [...table.querySelectorAll("thead th")] : [];
  const heads = headCells.map((th) => th.textContent);
  const headLines = headCells.map((th) => {
    const range = document.createRange();
    range.selectNodeContents(th);
    return range.getClientRects().length;
  });
  // Each date cell's text line boxes: one rect means the date stayed on a single line.
  const dateLines = rows
    .map((r) => r.querySelector("td"))
    .filter((td): td is HTMLTableCellElement => td !== null)
    .map((td) => {
      const range = document.createRange();
      range.selectNodeContents(td);
      return range.getClientRects().length;
    });
  // The right edge of the last column (and every other cell), so nothing is off screen.
  const cells = table ? [...table.querySelectorAll("th, td")] : [];
  const maxRight = cells.reduce((m, c) => Math.max(m, c.getBoundingClientRect().right), 0);
  return {
    hasTable: !!table,
    heads,
    headLines,
    dayRows: rows.length,
    firstRow: rows[0] ? [...rows[0].querySelectorAll("td")].map((td) => td.textContent) : [],
    lastRow: rows.at(-1) ? [...rows.at(-1)!.querySelectorAll("td")].map((td) => td.textContent) : [],
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    inside: !!box && box.left >= -0.5 && box.right <= window.innerWidth + 0.5,
    dateLines,
    maxRight,
    summary: (document.querySelector("p.muted") as HTMLElement | null)?.innerText ?? "",
  };
};

describe.skipIf(!browser)("updates and held starts table in a real browser (BOS-3729)", () => {
  for (const d of devices) {
    it(`${d.name}: shows 14 days, fits the page, and scrolls its own table on a phone`, async () => {
      const pg = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await pg.setContent(page(beforeCard), { waitUntil: "load" });
        const before = await pg.evaluate(read);
        expect(before.hasTable).toBe(false);
        const beforeShot = shotPath(`${d.name}-before`);
        if (beforeShot) await pg.screenshot({ path: beforeShot, fullPage: true });

        await pg.setContent(page(card), { waitUntil: "load" });
        const after = await pg.evaluate(read);
        expect(after.hasTable).toBe(true);
        expect(after.heads).toEqual(["Day", "Server updates", "Runner updates", "Held starts", "Merges restarted"]);
        // A header may wrap at a space on a phone, but "Day" stays on one line and no heading breaks into letter slivers.
        expect(after.headLines[0]).toBe(1);
        for (const lines of after.headLines) expect(lines).toBeLessThanOrEqual(2);
        expect(after.dayRows).toBe(14);
        // The last day is today with its held time and restarted merges.
        expect(after.lastRow.slice(1)).toEqual(["1", "1", "32m", "4"]);
        // The summary adds the 14 days up: 20 updates total, and the held time in words.
        expect(after.summary).toContain("20 updates");
        // The card fits the page (its own scroller takes any sideways overflow), so the page never scrolls sideways.
        expect(after.inside, "the table sits inside the viewport").toBe(true);
        expect(after.overflow, "the page doesn't scroll sideways").toBeLessThanOrEqual(1);
        // Every date stays on one line, and the last column's right edge is inside the viewport.
        expect(after.dateLines).toHaveLength(14);
        expect(after.dateLines.every((n) => n === 1), "every date cell is one line tall").toBe(true);
        expect(after.maxRight, "the last column's right edge is inside the viewport").toBeLessThanOrEqual(d.viewport.width + 0.5);
        const afterShot = shotPath(`${d.name}-after`);
        if (afterShot) await pg.screenshot({ path: afterShot, fullPage: true });
      } finally {
        await pg.close();
      }
    });
  }

  it("writes held time and dates the way the owner reads them", () => {
    expect(heldTimeWords(0)).toBe("0");
    expect(heldTimeWords(32)).toBe("32m");
    expect(heldTimeWords(125)).toBe("2h 05m");
    expect(shortDay("2026-11-24")).toBe("24 Nov");
    expect(shortDay("2026-12-04")).toBe("4 Dec");
  });
});
