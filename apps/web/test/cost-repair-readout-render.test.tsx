import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

// BOS-3415 review round 3: the cost-correction figures are on a screen (Settings → Projects → Edit settings → Cost
// correction). This mounts the real page in Chromium with made-up figures, opens the first card, and checks the table
// stays inside the card at the owner's foldable and a narrow phone width (it sits in an overflowX wrapper, so a narrow
// width is the case that matters), and that opening the card sends one readout request, not one per project. With
// BOSSMAN_SCRATCH set it saves before/after screenshots. Skipped, not failed, where no browser or Vite is installed.

const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const out = process.env.BOSSMAN_SCRATCH;
const shot = async (name: string) => (out ? path.join(out, `cost-repair-readout-${name}.png`) : null);

const project = (id: string, name: string) => ({ ...API["/api/companies/c1/projects"] as object[], id, companyId: "c1", name, repoUrl: null, landing: "merge", archivedAt: null });
// The check pickers on each open card ask for the repo's presets; an empty-but-valid shape keeps them from crashing.
const presets = { detected: [], standard: [], none: { id: "none", label: "Nothing", command: "", needs: [] }, tools: null, error: null };
const readout = {
  report: {
    dryRun: true,
    months: [
      { month: "2026-10", recordedMicros: 1_000_000_000, tokenPricedMicros: 1_500_000_000, correctedMicros: 1_532_800_000, rows: 10 },
      { month: "2026-11", recordedMicros: 16_000_000_000, tokenPricedMicros: 15_690_430_000, correctedMicros: 15_690_430_000, rows: 20 },
    ],
    runsChanged: 0,
    rowsChanged: 0,
  },
  audit: { duplicateRowCount: 3107, orphanRowCount: 0, mismatchedRowCount: 0 },
  figuresAt: "2026-12-03T10:00:00.000Z",
  held: null,
};

const PROFILES = [
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "phone-375", viewport: { width: 375, height: 812 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

const read = () => {
  const table = document.querySelector("#settings-p1 table") as HTMLElement | null;
  if (!table) return null;
  const card = (table.closest("#settings-p1") as HTMLElement).parentElement as HTMLElement;
  const cardBox = card.getBoundingClientRect();
  // The table sits in an overflowX wrapper (the design: a narrow card scrolls the table inside itself rather than
  // running off the page). What must stay inside the card is the wrapper; the table inside it may be wider.
  const wrap = table.parentElement as HTMLElement;
  const wrapBox = wrap.getBoundingClientRect();
  return {
    text: wrap.innerText,
    wrapLeft: wrapBox.left,
    wrapRight: wrapBox.right,
    cardLeft: cardBox.left,
    cardRight: cardBox.right,
    wrapOverflow: wrap.scrollWidth - wrap.clientWidth,
    docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
};

describe.skipIf(!can)("Settings → Projects → Cost correction (BOS-3415, real page)", () => {
  for (const p of PROFILES) {
    it(`${p.name}: opening the first card shows the figures and the table stays inside the card`, async () => {
      const page = await browser!.newPage({ viewport: p.viewport, deviceScaleFactor: p.deviceScaleFactor, hasTouch: p.hasTouch, isMobile: p.isMobile });
      try {
        const api = { ...API, "/api/companies/c1/projects": [project("p1", "Development"), project("p2", "Research")], "/api/projects/p1/cost-repair": readout, "/api/projects/p1/check-presets": presets, "/api/projects/p2/check-presets": presets };
        await stubApi(page, api);
        // Count the readout reads, so we can prove a card open sends one, not one per project. Registered after stubApi so
        // this route wins (Playwright uses the most recently added matching route).
        const reads: string[] = [];
        await page.route("**/api/projects/*/cost-repair", (route: any) => {
          reads.push(new URL(route.request().url()).pathname);
          return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(readout) }).catch(() => {});
        });
        await page.goto(`${server!.resolvedUrls.local[0]}#/projects`, { waitUntil: "domcontentloaded" });
        // Nothing is read until a card is opened: the panel is off while collapsed, and only the first card has it.
        await page.waitForSelector("#projects-h", { timeout: 20_000 }).catch(async (e: Error) => {
          throw new Error(`${e.message}; body: ${(await page.innerText("body")).slice(0, 400)}`);
        });
        expect(reads.length).toBe(0);
        const before = await shot(`${p.name}-before`);
        if (before) await page.screenshot({ path: before, fullPage: true });
        await page.locator('[aria-controls="settings-p1"]').click();
        await page.waitForSelector("#settings-p1 table", { timeout: 20_000 }).catch(async (e: Error) => {
          throw new Error(`${e.message}; body: ${(await page.innerText("body")).slice(0, 400)}`);
        });
        const got = (await page.evaluate(read))!;
        expect(got.text).toContain("$1532.80");
        expect(got.text).toContain("$15690.43");
        // One readout for the company-wide row, however many projects the company has.
        expect(reads.length).toBe(1);
        // The readout's box stays inside the card at either width, and it never pushes the page sideways: on a narrow
        // card the table scrolls inside its own wrapper instead.
        expect(got.wrapLeft).toBeGreaterThanOrEqual(got.cardLeft - 1);
        expect(got.wrapRight).toBeLessThanOrEqual(got.cardRight + 1);
        expect(got.docOverflow).toBeLessThanOrEqual(1);
        const after = await shot(`${p.name}-after`);
        if (after) await page.screenshot({ path: after, fullPage: true });
      } finally {
        await page.close();
      }
    }, 90_000);
  }
});
