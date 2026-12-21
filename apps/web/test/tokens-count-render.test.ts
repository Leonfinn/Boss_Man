import path from "node:path";
import { mkdirSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-3428: the Dashboard's subscription token card and the Development spend page's Tokens section show a token
// total that counts all four kinds (cache read and cached write included), with the split, so cached tokens are not
// left out. Mounts the real pages in Chromium at the owner's sizes, loading the app's real styles.css (via ./real-page's
// Vite server), and checks the figures and that the card text fits without overflowing (boundingBox geometry).
// Skipped, not failed, where no browser or Vite is installed.

const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const out = process.env.BOSSMAN_SCRATCH;
const PROFILES = [
  { name: "phone-390", width: 390, height: 800, touch: true, ratio: 2 },
  { name: "brave-1667", width: 1667, height: 724, touch: true, ratio: 1 },
  { name: "safari-1550", width: 1550, height: 1000, touch: false, ratio: 1 },
];

// A subscription month mostly made of cached reads: the figure must read in the millions, not the tiny input+output part.
const subTokens = { input: 8, output: 1_329, cacheRead: 2_147_755, cacheWrite: 35_039 };
const DASH = {
  "/api/companies/c1/dashboard": {
    agents: [],
    stats: { agents: 0, running: 0, paused: 0, inProgress: 0, inReview: 0, open: 1, blocked: 0, decisionsWaiting: 0, monthCostMicros: 0, monthSubscriptionTokens: subTokens, monthSubscriptionRuns: 1, monthSubscriptionUnrecorded: 0 },
    runsByDay: [],
    ticketsByDay: [],
    recentTickets: [],
  },
  "/api/companies/c1/start-block": { items: [], noFunding: [] },
  "/api/companies/c1/import-checklist": () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 }),
};

const budget = {
  tokens: { month: { input: 1_200_000, output: 45_000, cacheRead: 7_000_000, cacheWrite: 300_000 }, total: { input: 3_400_000, output: 98_000, cacheRead: 20_000_000, cacheWrite: 900_000 } },
  monthMicros: 3_500_000,
  totalMicros: 4_500_000,
  ticketCostCapMicros: null,
  monthlyCapMicros: null,
  monthStart: "2026-11-01T00:00:00.000Z",
  plan: [],
  topTickets: [],
};

describe.skipIf(!can)("Dashboard and Development spend tokens count all four kinds (BOS-3428, real page)", () => {
  for (const p of PROFILES) {
    it(`${p.name}: the Dashboard card total is the four-kind total, not input+output`, async () => {
      const page = await browser!.newPage({ viewport: { width: p.width, height: p.height }, deviceScaleFactor: p.ratio, hasTouch: p.touch, isMobile: p.touch });
      try {
        await stubApi(page, { ...API, ...DASH });
        await page.goto(`${server!.resolvedUrls.local[0]}#dashboard`, { waitUntil: "networkidle" });
        // A run of ~2.18M tokens: the headline is the whole total, not the ~1.3k input+output part.
        const card = page.locator("a.card.stat", { hasText: "Subscription tokens this month" });
        await card.waitFor({ timeout: 15_000 });
        const text = await card.innerText();
        expect(text).toContain("2.2M");
        expect(text).toContain("cached read");
        expect(text).toContain("cached write");
        const box = await card.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.x).toBeGreaterThanOrEqual(0);
        expect(box!.x + box!.width).toBeLessThanOrEqual(p.width + 1);
        if (out) {
          mkdirSync(out, { recursive: true });
          await page.screenshot({ path: path.join(out, `dashboard-tokens-${p.name}.png`), fullPage: true });
        }
      } finally {
        await page.close();
      }
    }, 60_000);

    it(`${p.name}: the Development spend Tokens section total counts cache tokens and fits its column`, async () => {
      const page = await browser!.newPage({ viewport: { width: p.width, height: p.height }, deviceScaleFactor: p.ratio, hasTouch: p.touch, isMobile: p.touch });
      try {
        await stubApi(page, { ...API, "/api/projects/p1/spend": budget });
        await page.goto(`${server!.resolvedUrls.local[0]}#settings/c1/funding`, { waitUntil: "networkidle" });
        // BOS-4144 (design BOS-4131 4.5): the Tokens section is a fold now, so open it and read its body.
        const summary = page.locator("summary", { hasText: "Tokens" }).first();
        await summary.waitFor({ timeout: 15_000 });
        await summary.click();
        const fold = summary.locator("..");
        const text = await fold.innerText();
        // This month = 1.2M+45K+7M+300K = 8.55M; all time = 3.4M+98K+20M+900K = 24.4M. Both count caches.
        expect(text).toContain("8.5M tokens: 7.0M cached read · 1.2M input · 300.0k cached write · 45.0k output");
        expect(text).toContain("24.4M tokens: 20.0M cached read · 3.4M input · 900.0k cached write · 98.0k output");
        // The total line does not spill past the page width at any owner size.
        const dds = fold.locator("dd");
        for (let i = 0; i < (await dds.count()); i++) {
          const b = await dds.nth(i).boundingBox();
          if (!b) continue;
          expect(b.x).toBeGreaterThanOrEqual(0);
          expect(b.x + b.width).toBeLessThanOrEqual(p.width + 1);
        }
        if (out) {
          mkdirSync(out, { recursive: true });
          await page.screenshot({ path: path.join(out, `project-tokens-${p.name}.png`), fullPage: true });
        }
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
