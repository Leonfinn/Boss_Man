// @vitest-environment node
// BOS-3744: Settings → Funding → Budgets. The owner saw each project's block run straight into the next with nothing
// between them, and the project name ("Development") smaller than its own "Pay-as-you-go spend" sub-heading.
// This renders the real page at the owner's recorded phone, foldable and laptop widths, with three projects seeded,
// and measures the rule above every project after the first and the heading sizes.
// Skipped, not failed, where no browser or Vite is installed (the runner and CI have both).
import { mkdirSync } from "node:fs";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { API, launch, startVite, stubApi } from "./real-page";

const foldable = (JSON.parse(readFileSync(new URL("./device-profiles/owner-brave-foldable.json", import.meta.url), "utf8")) as {
  readings: Array<{ width: number; height: number; pixelRatio: number; coarsePointer: boolean; units: { vh: number } }>;
}).readings[0]!;
const now = new Date().toISOString();

const project = (id: string, name: string) => ({ id, companyId: "c1", name, repoUrl: null, defaultBranch: "main", verifyCommand: null, deepVerifyCommand: null, landing: "merge", gitHost: null, gitApiBase: null, starred: false, ticketCostCapMicros: null, monthlyCapMicros: null, archivedAt: null });
const projects = [project("p1", "Development"), project("p2", "Website"), project("p3", "Marketing")];

const spend = {
  tokens: { month: { input: 1_200_000, output: 340_000 }, total: { input: 8_000_000, output: 2_100_000 } },
  monthMicros: 1_760_000,
  totalMicros: 54_590_000,
  ticketCostCapMicros: null,
  monthlyCapMicros: null,
  monthStart: now,
  plan: [{ provider: "anthropic", monthRuns: 4573, totalRuns: 9000, monthMicros: 2_095_010_000, totalMicros: 4_000_000_000 }],
  topTickets: [
    { id: "11111111-1111-4111-8111-111111111111", title: "Add the CSV export", micros: 12_350_000, planMicros: 4_000_000 },
    { id: "22222222-2222-4222-8222-222222222222", title: "Rename the old reports", micros: 1_000_000, planMicros: 0 },
  ],
};

const api: Record<string, unknown> = {
  ...API,
  "/api/funding-sources": [],
  "/api/budgets": [],
  "/api/companies/c1/projects": projects,
  "/api/projects/p1/spend": spend,
  "/api/projects/p2/spend": spend,
  "/api/projects/p3/spend": spend,
};

const out = process.env.BOSSMAN_SCRATCH ? join(process.env.BOSSMAN_SCRATCH, "project-spend-sections") : null;

const browser = await launch();
const vite = browser ? await startVite() : null;
afterAll(async () => {
  await browser?.close();
  await vite?.close();
});

const PROFILES = [
  { name: "phone-390", width: 390, height: 800, touch: true, ratio: 2 },
  { name: "brave-foldable-1667", width: foldable.width, height: foldable.units.vh, touch: foldable.coarsePointer, ratio: foldable.pixelRatio },
  { name: "laptop-1550", width: 1550, height: 1000, touch: false, ratio: 1 },
];

describe.skipIf(!browser || !vite)("Settings → Funding → Budgets per-project sections (BOS-3744)", () => {
  for (const p of PROFILES) {
    it(`${p.name}: a rule above every project after the first, and the project name above its sub-headings`, async () => {
      const page = await browser!.newPage({ viewport: { width: p.width, height: p.height }, deviceScaleFactor: p.ratio, hasTouch: p.touch, isMobile: p.touch });
      try {
        await stubApi(page, api);
        await page.goto(`${vite!.resolvedUrls.local[0]}#settings/c1/funding`, { waitUntil: "networkidle" });
        await page.waitForSelector("#budgets-h", { timeout: 15_000 });

        const blocks = page.locator("#budgets-h").locator("..").locator("..").locator(".project-spend-block");
        await blocks.first().waitFor();
        expect(await blocks.count()).toBe(3);

        // 1. A visible divider above every project after the first, and none on the first.
        const rule = async (i: number) =>
          blocks.nth(i).evaluate((el: Element) => {
            const s = getComputedStyle(el);
            return { width: parseFloat(s.borderTopWidth || "0"), color: s.borderTopColor, style: s.borderTopStyle };
          });
        const first = await rule(0);
        expect(first.width, "the first project has no divider above it").toBe(0);
        for (const i of [1, 2]) {
          const r = await rule(i);
          expect(r.style, `project ${i} divider style`).toBe("solid");
          expect(r.width, `project ${i} divider width`).toBeGreaterThanOrEqual(1);
          // Not a transparent line: the colours differ, so it reads against the panel.
          expect(r.color, `project ${i} divider colour`).not.toBe(first.color);
          // The rule is drawn inside the project's width, so it runs its whole section.
          const box = await blocks.nth(i).boundingBox();
          expect(box!.width).toBeGreaterThan(0);
        }

        // 2. The project name is a heading above "Pay-as-you-go spend", larger than it, and on its own line.
        const firstName = page.getByRole("heading", { name: "Development", exact: true });
        expect(await firstName.evaluate((el: Element) => Number(el.tagName.slice(1)))).toBe(3);
        const nameBox = await firstName.boundingBox();
        const payBox = await page.getByRole("heading", { name: "Pay-as-you-go spend" }).first().boundingBox();
        const nameSize = await firstName.evaluate((el: Element) => parseFloat(getComputedStyle(el).fontSize));
        const paySize = await page.getByRole("heading", { name: "Pay-as-you-go spend" }).first().evaluate((el: Element) => parseFloat(getComputedStyle(el).fontSize));
        expect(nameSize, `project name (${nameSize}px) is larger than Pay-as-you-go spend (${paySize}px)`).toBeGreaterThan(paySize);
        // The name sits above the first sub-heading and they do not share a line (the name is the block's top).
        expect(nameBox!.y + nameBox!.height, "project name sits above its sub-heading").toBeLessThanOrEqual(payBox!.y);

        // The other sub-headings are the same, smaller level, and belong under the name. BOS-4144 (design 4.5): "Costliest
        // tasks" and "Tokens" are named folds now, not h4 headings, so they are not in this list.
        for (const sub of ["On your subscriptions", "Cap"]) {
          const h = page.getByRole("heading", { name: sub, exact: true }).first();
          expect(await h.evaluate((el: Element) => Number(el.tagName.slice(1))), `${sub} heading level`).toBe(4);
          const size = await h.evaluate((el: Element) => parseFloat(getComputedStyle(el).fontSize));
          expect(size, `${sub} (${size}px) is smaller than the project name (${nameSize}px)`).toBeLessThan(nameSize);
        }

        if (out) {
          mkdirSync(out, { recursive: true });
          await page.screenshot({ path: join(out, `project-spend-sections-${p.name}.png`), fullPage: true });
        }
      } finally {
        await page.close();
      }
    }, 60_000);
  }

  it("gives the project page's Budget tab no second name heading, since its page header already shows the name", async () => {
    const page = await browser!.newPage({ viewport: { width: 1550, height: 1000 } });
    try {
      await stubApi(page, api);
      await page.goto(`${vite!.resolvedUrls.local[0]}#board/p1/budget`, { waitUntil: "networkidle" });
      await page.getByRole("heading", { name: "Pay-as-you-go spend" }).waitFor({ timeout: 15_000 });
      // One "Development" heading: the page header, not a repeat inside the block.
      expect(await page.getByRole("heading", { name: "Development", exact: true }).count()).toBe(1);
    } finally {
      await page.close();
    }
  }, 60_000);
});
