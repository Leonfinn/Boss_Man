// BOS-4489: the Cost correction panel's Refresh link looked dead because it refetched the same read-only figures with
// no feedback. This drives the real app (real components + styles.css via Vite) in headless Chromium at the owner's
// devices and a phone width, clicks Refresh, and checks the visible busy state ("Refreshing…", disabled) and both
// outcome notes ("Figures unchanged — checked …", "Figures updated.") stay inside the panel without overflowing.
// Skipped, not failed, where no browser or Vite is installed.
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { contentEdgeProblems } from "./content-edge";
import { API, launch, startVite, stubApi } from "./real-page";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
expect(css.length).toBeGreaterThan(0);

const browser = await launch();
const server = browser ? await startVite() : null;
const can = !!(browser && server);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const mk = (id: string, name: string) => ({ id, companyId: "c1", name, repoUrl: null, defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: null, gitApiBase: null, starred: false, ticketCostCapMicros: null, monthlyCapMicros: null, archivedAt: null });
const projects = [mk("p1", "Development"), mk("p2", "Marketing site")];
const presets = { detected: [], standard: [], none: { id: "none", label: "Nothing", command: null, plain: "No check.", needs: [] }, tools: null, error: null };
const readout = {
  report: { dryRun: true, months: [{ month: "2026-11", recordedMicros: 16_000_000_000, tokenPricedMicros: 15_690_430_000, correctedMicros: 15_690_430_000, rows: 20 }], runsChanged: 0, rowsChanged: 0 },
  audit: { duplicateRowCount: 3107, orphanRowCount: 0, mismatchedRowCount: 0 },
  figuresAt: "2026-12-03T10:00:00.000Z",
  held: null,
};
const updated = { ...readout, audit: { duplicateRowCount: 0, orphanRowCount: 0, mismatchedRowCount: 0 } };
const api = {
  ...API,
  "/api/companies/c1/projects": projects,
  ...Object.fromEntries(projects.map((p) => [`/api/projects/${p.id}/check-presets`, presets])),
};

const PANEL = 'section[aria-labelledby^="cost-repair-"]';
// The table scrolls inside its own overflowX wrapper on a phone (BOS-3719), so check the panel's text lines instead.
const PANEL_TEXT = `${PANEL} > p`;

const devices = [
  { name: "brave-foldable-1667x724", viewport: { width: 1667, height: 724 }, deviceScaleFactor: 3, hasTouch: true },
  { name: "safari-1550", viewport: { width: 1550, height: 1611 }, deviceScaleFactor: 2 },
  { name: "phone-390", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
  { name: "phone-380", viewport: { width: 380, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true },
];

describe.skipIf(!can)("Cost correction Refresh feedback in a real browser (BOS-4489)", () => {
  for (const d of devices) {
    it(`${d.name}: busy state and both outcome notes fit inside the panel`, async () => {
      const page = await browser!.newPage({ viewport: d.viewport, deviceScaleFactor: d.deviceScaleFactor, hasTouch: d.hasTouch, isMobile: d.isMobile });
      try {
        await stubApi(page, api);
        let calls = 0;
        let release: () => void = () => {};
        await page.route("**/api/projects/*/cost-repair", async (route: any) => {
          calls++;
          if (calls === 2) await new Promise<void>((resolve) => (release = resolve));
          const body = calls >= 3 ? updated : readout;
          await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
        });
        await page.goto(`${server!.resolvedUrls.local[0]}#projects`, { waitUntil: "domcontentloaded", timeout: 60_000 });
        await page.waitForSelector("text=Development", { timeout: 30_000 });
        const card = page.locator("text=Development").first().locator("xpath=ancestor::div[1]");
        await card.getByRole("button", { name: "Edit settings" }).click();
        await page.getByRole("heading", { name: "Cost correction" }).waitFor({ state: "visible", timeout: 15_000 });
        await page.getByText(/Old cost-row check:/).waitFor({ state: "visible", timeout: 15_000 });

        const geometry = (textSelector: string) =>
          page.evaluate(
            (arg: { panelSelector: string; textSelector: string }) => {
              const panelEl = document.querySelector(arg.panelSelector)!;
              const panel = panelEl.getBoundingClientRect();
              const button = panelEl.querySelector('button[class="linkish"]') as HTMLElement;
              const b = button.getBoundingClientRect();
              return {
                docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
                buttonInside: b.left >= panel.left - 1 && b.right <= panel.right + 1,
                buttonOverflow: button.scrollWidth - button.clientWidth,
                problems: (globalThis as unknown as { contentEdgeProblems: (a: { boxSelector: string }) => string[] }).contentEdgeProblems({ boxSelector: arg.textSelector }),
              };
            },
            { panelSelector: PANEL, textSelector },
          );
        // Expose contentEdgeProblems to the page via a second evaluate after loading its source.
        await page.evaluate(`window.contentEdgeProblems = ${contentEdgeProblems.toString()};`);
        // The helper above calls globalThis.contentEdgeProblems; wire it to the window function.
        await page.evaluate(`globalThis.contentEdgeProblems = window.contentEdgeProblems;`);

        // Busy state: the link reads "Refreshing…" and is disabled while the second read is in flight.
        await page.getByRole("button", { name: "Refresh" }).click();
        await page.getByRole("button", { name: "Refreshing…" }).waitFor({ state: "visible", timeout: 5_000 });
        expect(await page.getByRole("button", { name: "Refreshing…" }).isDisabled()).toBe(true);
        let g = await geometry(PANEL_TEXT);
        expect(g.docOverflow).toBeLessThanOrEqual(1);
        expect(g.buttonInside).toBe(true);
        expect(g.buttonOverflow).toBeLessThanOrEqual(1);
        expect(g.problems).toEqual([]);

        // Unchanged outcome note.
        release();
        const unchanged = page.getByText(/^Figures unchanged — checked /);
        await unchanged.waitFor({ state: "visible", timeout: 15_000 });
        expect(await page.getByRole("button", { name: "Refresh" }).isDisabled()).toBe(false);
        g = await geometry(PANEL_TEXT);
        expect(g.docOverflow).toBeLessThanOrEqual(1);
        expect(g.problems).toEqual([]);
        const noteBox = (await unchanged.boundingBox())!;
        expect(noteBox.x + noteBox.width).toBeLessThanOrEqual(d.viewport.width);

        // Updated outcome note (the refreshed figures differ).
        await page.getByRole("button", { name: "Refresh" }).click();
        await page.getByText("Figures updated.", { exact: true }).waitFor({ state: "visible", timeout: 15_000 });
        g = await geometry(PANEL_TEXT);
        expect(g.docOverflow).toBeLessThanOrEqual(1);
        expect(g.problems).toEqual([]);
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
