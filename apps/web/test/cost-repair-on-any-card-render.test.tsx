// BOS-4059: the Cost correction section only drew on whichever project card counted as the "first active" one
// (BOS-3719's `showCostRepair={p.id === active[0]?.id}`), so the owner opened the Development card and found no section
// while a different card silently held it. It now draws on every card, only while that card is open, so the panel is
// where the owner looks. This drives the real app (real components + styles.css via Vite) in headless Chromium: it opens
// the Projects page with three projects, expands a card that is NOT the first, and asserts the section is on screen and
// inside the page. Skipped, not failed, where no browser or Vite is installed.
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const out = process.env.BOSSMAN_SCRATCH;
const mk = (id: string, name: string, extra: object = {}) => ({ id, companyId: "c1", name, repoUrl: null, defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: null, gitApiBase: null, starred: false, ticketCostCapMicros: null, monthlyCapMicros: null, archivedAt: null, ...extra });
const projects = [mk("p1", "Development", { repoUrl: "https://example.com/acme/dev.git", starred: true }), mk("p2", "Marketing site"), mk("p3", "Internal tools")];
const presets = { detected: [], standard: [], none: { id: "none", label: "Nothing", command: null, plain: "No check.", needs: [] }, tools: null, error: null };
const readout = {
  report: { dryRun: true, months: [{ month: "2026-11", recordedMicros: 16_000_000_000, tokenPricedMicros: 15_690_430_000, correctedMicros: 15_690_430_000, rows: 20 }], runsChanged: 0, rowsChanged: 0 },
  audit: { duplicateRowCount: 3107, orphanRowCount: 0, mismatchedRowCount: 0 },
  figuresAt: "2026-12-03T10:00:00.000Z",
  held: null,
};
const api = {
  ...API,
  "/api/companies/c1/projects": projects,
  ...Object.fromEntries(projects.map((p) => [`/api/projects/${p.id}/check-presets`, presets])),
  ...Object.fromEntries(projects.map((p) => [`/api/projects/${p.id}/cost-repair`, readout])),
};

describe.skipIf(!can)("Cost correction is on every project card (BOS-4059)", () => {
  it("shows on the second card, which is not the first active one, once it is opened", async () => {
    const page = await browser!.newPage({ viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 });
    try {
      await stubApi(page, api);
      await page.goto(`${server!.resolvedUrls.local[0]}#projects`, { waitUntil: "domcontentloaded", timeout: 60_000 });
      await page.waitForSelector("text=Marketing site", { timeout: 30_000 });
      // No panel until a card is opened: the collapsed page stays short.
      expect(await page.getByRole("heading", { name: "Cost correction" }).count()).toBe(0);
      // Open the second card (Marketing site) through its own "Edit settings" button.
      const rows = page.locator("text=Marketing site");
      const row = rows.first();
      const card = row.locator("xpath=ancestor::div[1]");
      await card.getByRole("button", { name: "Edit settings" }).click();
      const heading = page.getByRole("heading", { name: "Cost correction" });
      await heading.waitFor({ state: "visible", timeout: 15_000 });
      expect(await page.getByText(/Old cost-row check: 3107 runs with more than one cost row/).count()).toBe(1);
      const box = await heading.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      // The section sits inside the page, not off its right edge.
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(1);
      if (out) await page.screenshot({ path: path.join(out, "cost-repair-second-card.png"), fullPage: true });
    } finally {
      await page.close();
    }
  }, 60_000);
});
