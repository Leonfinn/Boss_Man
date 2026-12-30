import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { contentEdgeProblems } from "./content-edge";
import { API, launch, startVite, stubApi, type Page } from "./real-page";

// BOS-3632: the Roadmap column control on the real Features page for a feature being built (status In progress,
// pinned to Next). The real component and styles.css run in headless Chromium through Playwright (the real-page
// harness). The select shows Now, is disabled, and carries the reason "This feature's status is In progress, so it
// stays in Now. To use another column, change its status first."; the note sits inside its field's content edge and
// nothing scrolls sideways. With BOSSMAN_SCRATCH set it
// saves before and after screenshots at a desktop and a phone width: "before" puts the old control back (enabled,
// showing the stored Next pin, no note) on the same page.

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
const browser = await launch();
const server = await startVite();
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

const skip = !browser || !server;
const scratch = process.env.BOSSMAN_SCRATCH;

const feature = {
  id: "f1", companyId: "c1", areaId: null, parentId: null, title: "Dark mode", description: "A dark theme for night reading, so the app is easy on the eyes after dark.",
  status: "in_progress", effort: 3, driverScores: {}, milestoneId: null, objectiveId: null, horizon: "next", rank: null,
  portalVisible: false, keepOffPortal: false, publicSummary: null, publicTitle: null, showPublicly: false,
  createdAt: "2026-10-19T09:00:00Z", updatedAt: "2026-10-19T09:00:00Z", releasedAt: null, demand: 3, insightCount: 0, customerCount: 0,
  value: 2.4, demandPart: 0, priority: 2.4, lastMovedAt: null,
  tickets: { total: 1, done: 0, items: [{ id: "t1", title: "Made-up task", state: "in_progress", outcome: null, assignee: null }] },
};
const api = {
  ...API,
  "/api/features/f1": { feature, drivers: [], settings: { demandWeight: 1 }, maxDemand: 5, subfeatures: [], insights: [], tickets: feature.tickets.items },
  "/api/companies/c1/features": { settings: { demandWeight: 1, ceoTriage: false }, drivers: [], maxDemand: 5, features: [feature] },
  "/api/companies/c1/feedback-settings": { demandWeight: 1, ceoTriage: false, portalEnabled: true, portalToken: null, portalTitle: null, portalIntro: null, hasLogo: false, drivers: [], areas: [] },
  "/api/companies/c1/objectives": [],
};

async function open(width: number, height: number): Promise<Page> {
  const page = (await browser!.newPage({ viewport: { width, height }, deviceScaleFactor: 1, hasTouch: width < 700, isMobile: width < 700 })) as Page;
  await stubApi(page, api);
  await page.goto(`${server!.resolvedUrls.local[0]}#features/c1/f1`, { waitUntil: "domcontentloaded", timeout: 60_000 });
  await page.waitForSelector("#f-column", { timeout: 30_000 });
  return page;
}

const read = (page: Page) =>
  page.evaluate(() => {
    const sel = document.querySelector("#f-column") as HTMLSelectElement;
    const field = sel.closest(".field") as HTMLElement;
    const note = document.querySelector("#f-column-note") as HTMLElement | null;
    const sr = sel.getBoundingClientRect();
    const fr = field.getBoundingClientRect();
    const nr = note?.getBoundingClientRect();
    return {
      disabled: sel.disabled,
      value: sel.value,
      shown: sel.options[sel.selectedIndex]?.textContent ?? "",
      note: note?.textContent?.trim() ?? null,
      describedBy: sel.getAttribute("aria-describedby"),
      selectInside: sr.left >= fr.left - 1 && sr.right <= fr.right + 1,
      noteInside: nr ? nr.left >= fr.left - 1 && nr.right <= fr.right + 1 : null,
      noteBelow: nr ? nr.top >= sr.bottom - 1 : null,
      noteHeight: nr?.height ?? 0,
      selectHeight: sr.height,
      overflow: document.documentElement.scrollWidth - window.innerWidth,
    };
  });

const shot = async (page: Page, name: string) => {
  if (!scratch) return;
  mkdirSync(scratch, { recursive: true });
  await page.screenshot({ path: path.join(scratch, `bos-3632-${name}.png`), fullPage: true });
};

describe.skipIf(skip)("Features page Roadmap column for a feature being built (BOS-3632)", () => {
  for (const [label, width, height] of [["1550", 1550, 1000], ["390", 390, 844]] as const) {
    it(`${label}px: the column shows Now, is disabled, and explains why the status locks the column`, async () => {
      const page = await open(width, height);
      try {
        const r = await read(page);
        expect(r.disabled).toBe(true);
        expect(r.value).toBe("now");
        expect(r.shown).toBe("Now");
        expect(r.note).toBe("This feature's status is In progress, so it stays in Now. To use another column, change its status first.");
        expect(r.describedBy).toBe("f-column-note");
        expect(r.selectInside).toBe(true);
        expect(r.noteInside).toBe(true);
        expect(r.noteBelow).toBe(true);
        // Geometry: the real stylesheet sizes the control and the note inside the field's content edge (not just its border).
        expect(css).toContain(".field { display: flex; flex-direction: column");
        expect(r.selectHeight).toBeGreaterThanOrEqual(40);
        expect(r.noteHeight).toBeGreaterThan(10);
        // The longer sentence wraps onto more than one line in the phone field, staying inside its content edge.
        if (width < 700) expect(r.noteHeight).toBeGreaterThan(24);
        expect(await page.evaluate(contentEdgeProblems, { boxSelector: ".field" })).toEqual([]);
        expect(r.overflow).toBeLessThanOrEqual(1);
        await shot(page, `after-${label}`);
        // Before this ticket the control was enabled, showed the stored Next pin, and had no line under it.
        await page.evaluate(() => {
          const sel = document.querySelector("#f-column") as HTMLSelectElement;
          sel.disabled = false;
          sel.value = "next";
          sel.removeAttribute("aria-describedby");
          document.querySelector("#f-column-note")?.remove();
        });
        await shot(page, `before-${label}`);
      } finally {
        await page.close();
      }
    }, 60_000);
  }
});
