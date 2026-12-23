import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, describe, expect, it } from "vitest";
import { ScreenSpeed } from "../src/pages/settings/System";
import { contentEdgeProblems } from "./content-edge";

// BOS-3623: Settings → Updates → Server health shows the 10 slowest of the owner's screens over the last day, each with
// a plain name and its typical and slowest load time. This renders the real ScreenSpeed component to markup with the real
// styles.css and reads it in a headless browser at the owner's devices (Safari 1550 wide, the Brave foldable 1667×724) and
// a 390 px phone. It checks the plain names are on screen (never a route or URL), the times read in words, the table stays
// inside its box and never pushes the page sideways, and text keeps its content edge at the narrowest box. Skipped, not
// failed, where no browser is installed (CI's web-browser job fails on a skip).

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
const shotPath = async (name: string) => (scratch ? (await import("node:path")).join(scratch, `screen-speed-${name}.png`) : null);

/** 11 routes so the 10-row cap is exercised, slowest first after the component's sort. */
const routes = [
  { route: "GET /api/companies/:id/dashboard", count: 41, medianMs: 820, p95Ms: 2_400, maxMs: 9_100 },
  { route: "GET /api/projects/:id/board", count: 12, medianMs: 450, p95Ms: 1_200, maxMs: 3_400 },
  { route: "GET /api/tickets/:id", count: 30, medianMs: 310, p95Ms: 900, maxMs: 2_650 },
  { route: "GET /api/companies/:id/merge-queue", count: 9, medianMs: 260, p95Ms: 700, maxMs: 1_980 },
  { route: "GET /api/decisions", count: 22, medianMs: 180, p95Ms: 640, maxMs: 1_500 },
  { route: "GET /api/companies/:id/spend-report", count: 4, medianMs: 720, p95Ms: 1_300, maxMs: 1_400 },
  { route: "GET /api/roadmap", count: 6, medianMs: 240, p95Ms: 600, maxMs: 1_100 },
  { route: "GET /api/companies/:id/wiki", count: 8, medianMs: 200, p95Ms: 500, maxMs: 900 },
  { route: "GET /api/runs", count: 15, medianMs: 150, p95Ms: 420, maxMs: 800 },
  { route: "GET /api/some-unknown-screen", count: 2, medianMs: 90, p95Ms: 120, maxMs: 140 },
  { route: "GET /api/companies/:id/skills", count: 3, medianMs: 60, p95Ms: 80, maxMs: 90 },
];

const speed = { windowMs: 86_400_000, since: "2026-12-03T18:00:00Z", routes };
// The item sits inside the Server health box (a .card Section), exactly as the Settings page lays it out.
const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>${css}</style></head><body><div class="app"><main><section class="card"><ul style="font-size:14px;margin:0;padding-left:18px;min-width:0">${renderToStaticMarkup(<ScreenSpeed speed={speed} />)}</ul></section></main></div></body></html>`;

/** What the owner sees, read from the rendered page. */
const read = () => {
  const item = document.querySelector<HTMLElement>("[data-testid=health-screen-speed]")!;
  const table = item.querySelector<HTMLElement>("[data-testid=health-screen-speed-table]")!;
  const box = item.getBoundingClientRect();
  const rows = [...table.querySelectorAll("tbody tr")].map((r) => ({
    text: r.textContent ?? "",
    // Nothing in the row runs past the item's content box (as label/value lines on a phone, or table cells on a desktop).
    inside: [...r.querySelectorAll("td")].every((td) => (td as HTMLElement).getBoundingClientRect().right <= box.right + 1),
  }));
  return {
    rows,
    itemLeft: box.left,
    itemRight: box.right,
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    headers: [...table.querySelectorAll("thead th")].map((h) => h.textContent?.trim()).filter(Boolean),
  };
};

const devices = [
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!browser)("settings → system slowest screens table (BOS-3623)", () => {
  for (const d of devices) {
    it(`${d.name}: shows 10 plain-named screens with times and fits the window`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await page.setContent(html, { waitUntil: "load" });
        const got = await page.evaluate(read);
        // 11 routes seeded, 10 shown, slowest first.
        expect(got.rows).toHaveLength(10);
        expect(got.rows[0]!.text).toContain("The dashboard");
        expect(got.rows[0]!.text).toContain("9.1 s");
        expect(got.rows[0]!.text).toContain("820 ms");
        expect(got.rows[1]!.text).toContain("The board");
        expect(got.rows[1]!.text).toContain("3.4 s");
        // (On a phone the header row is visually hidden by .stack-table, so only the desktop widths show it.)
        if (d.viewport.width > 640) expect(got.headers).toEqual(["Screen", "Times loaded", "Typical", "Slowest"]);
        expect(await page.evaluate(() => document.querySelector("[data-testid=health-screen-speed-note]")?.textContent ?? "")).toBe("Times loaded includes the page's own automatic refreshes.");
        // Plain names only: no route or URL leaks onto the owner's screen.
        expect(got.rows.every((r) => !/\/api\//.test(r.text))).toBe(true);
        // An unknown route still reads as a screen, not a URL path.
        const unknown = got.rows.find((r) => r.text.includes("some-unknown-screen"));
        expect(unknown?.text).toContain("A screen (some-unknown-screen)");
        for (const r of got.rows) expect(r.inside).toBe(true);
        // The item stays on screen and the page never scrolls sideways (a phone included).
        expect(got.itemLeft).toBeGreaterThanOrEqual(0);
        expect(got.itemRight).toBeLessThanOrEqual(d.viewport.width + 0.5);
        expect(got.pageOverflow).toBeLessThanOrEqual(0);
        // Text keeps its content edge, not just its border (BOS-3552; docs/28).
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: "[data-testid=health-screen-speed]" })).toEqual([]);
        const path = await shotPath(d.name);
        if (path) await page.screenshot({ path, fullPage: true });
      } finally {
        await page.close();
      }
    });
  }
});
