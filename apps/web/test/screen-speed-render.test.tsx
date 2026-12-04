import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-3623: Settings → Updates → Server health shows the 10 slowest of the owner's screens over the last day, each with
// a plain name and its typical and slowest load time. This mounts the real page in Chromium at the owner's phone width
// and a desktop width and checks the table paints, keeps the plain names, and never runs past the window. With
// BOSSMAN_SCRATCH set it saves a screenshot per size (the ticket's before/after proof). Skipped, not failed, where no
// browser or Vite is installed.

const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const out = process.env.BOSSMAN_SCRATCH;
const api = {
  ...API,
  "/api/data-health": {
    disk: { freeBytes: 40 * 1024 ** 3, totalBytes: 100 * 1024 ** 3, freePercent: 40 },
    database: { bytes: 512 * 1024 ** 2, dayAgoBytes: null, weekAgoBytes: null, growthPercent7d: null },
    limits: { statementTimeouts: 0, poolFull: 0 },
    slowQueries: [],
    warnings: [],
    screenSpeed: {
      windowMs: 86_400_000,
      since: "2026-12-03T18:00:00Z",
      routes: [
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
      ],
    },
  },
  "/api/self-deploy": { enabled: true, status: null, available: null, pending: false },
  "/api/self-deploy/history": { rows: [] },
  "/api/maintenance/history": { holds: [] },
  "/api/run-limits": { instance: 4, company: 2, background: 1, defaults: { instance: 4, company: 2, background: 1 } },
};

const PROFILES = [
  { name: "phone-390", width: 390, height: 844, touch: true, ratio: 2 },
  { name: "safari-1550", width: 1550, height: 1000, touch: false, ratio: 1 },
];

describe.skipIf(!can)("Settings → System: slowest screens table (BOS-3623, real page)", () => {
  for (const p of PROFILES) {
    it(`${p.name}: shows the 10 slowest screens with plain names and fits the window`, async () => {
      const page = await browser!.newPage({ viewport: { width: p.width, height: p.height }, deviceScaleFactor: p.ratio, hasTouch: p.touch, isMobile: p.touch });
      try {
        await stubApi(page, api);
        await page.goto(`${server!.resolvedUrls.local[0]}#settings/c1/updates`, { waitUntil: "networkidle" });
        await page.waitForSelector("[data-testid=health-screen-speed-table]", { timeout: 20_000 }).catch(async (e: Error) => {
          throw new Error(`${e.message}; body: ${(await page.innerText("body")).slice(0, 400)}`);
        });
        const facts = await page.evaluate(() => {
          const t = document.querySelector<HTMLElement>("[data-testid=health-screen-speed-table]")!;
          const rows = [...t.querySelectorAll("tbody tr")];
          // The table may be wider than a phone, so it scrolls inside its own box (never the whole page sideways).
          const scroller = t.parentElement!;
          const before = scroller.getBoundingClientRect();
          scroller.scrollLeft = 10_000;
          const after = scroller.getBoundingClientRect();
          return {
            rows: rows.length,
            first: rows[0]?.textContent ?? "",
            firstIsDashboard: /The dashboard/.test(rows[0]?.textContent ?? ""),
            lastRowNoUrl: rows.every((r) => !/\/api\//.test(r.textContent ?? "")),
            left: before.left,
            right: before.right,
            scrolled: scroller.scrollLeft,
            pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
            headerCells: [...t.querySelectorAll("thead th")].map((h) => h.textContent?.trim()),
            scrollerStayed: Math.abs(after.left - before.left) < 1,
          };
        });
        expect(facts.rows).toBe(10);
        expect(facts.firstIsDashboard).toBe(true);
        expect(facts.first).toContain("9.1 s");
        // Plain names only: no route or URL leaks onto the owner's screen.
        expect(facts.lastRowNoUrl).toBe(true);
        expect(facts.headerCells).toEqual(["Screen", "Times opened", "Typical", "Slowest"]);
        // The table stays inside its box (the box never pushes the page sideways); on a phone it scrolls within the box.
        expect(facts.left).toBeGreaterThanOrEqual(0);
        expect(facts.right).toBeLessThanOrEqual(p.width + 1);
        expect(facts.scrollerStayed).toBe(true);
        expect(facts.pageOverflow).toBeLessThanOrEqual(0);
        if (out) {
          mkdirSync(out, { recursive: true });
          await page.locator("[data-testid=health-screen-speed]").screenshot({ path: path.join(out, `screen-speed-${p.name}.png`) });
        }
      } finally {
        await page.close();
      }
    });
  }
});
